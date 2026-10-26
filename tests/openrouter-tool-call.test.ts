/**
 * 6.2 OpenRouter Runtime 工具循环契约测试（fake 端点，不依赖真实互联网 / 真实 Key / DB）。
 *
 * 覆盖（顺序书 §6.2 验收）：
 *  A. 工具循环闭环：tools 注入 → round1 流式 tool_calls 分片 → execute → tool 事件 →
 *     assistant+tool 消息回灌 → re-POST → round2 文本 → completed；事件序列完整；
 *  B. 循环上限（MAX_TOOL_ROUNDS=12）：模型持续请求工具 → 达上限明确报错，保留部分文本与工具结果；
 *  C. 能力门禁关闭（req.tools 空）：不注入 tools 字段、单轮走 5.x 路径（零行为变化）；
 *  D. abort 贯通：工具执行期 signal 取消 → 不 re-POST → 唯一 generation.aborted；
 *  E. generate（stream:false）不注入 tools（5.x 行为保持）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import { OpenRouterRuntime } from '../src/runtime/index.js';
import { MAX_TOOL_ROUNDS } from '../src/runtime/index.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedToolResult,
  RuntimeToolDeclaration,
  ToolExecutor,
} from '../src/runtime/types.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';

const API_KEY = 'sk-or-test-key-abcdef123456';

const TOOL_DECL: RuntimeToolDeclaration = {
  name: 'web_search',
  description: '联网搜索',
  parameters: { type: 'object', properties: { query: { type: 'string' } } },
};

class CaptureSink {
  events: Array<{ type: ChatEventType; payload: ChatEventPayloadMap[ChatEventType] }> = [];
  private waiters = new Map<ChatEventType, Array<() => void>>();
  sink: AdapterEventSink = async <T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> => {
    this.events.push({ type, payload: payload as ChatEventPayloadMap[ChatEventType] });
    const w = this.waiters.get(type);
    if (w !== undefined) {
      this.waiters.delete(type);
      for (const fn of w) fn();
    }
  };
  types(): ChatEventType[] {
    return this.events.map((e) => e.type);
  }
  payloads<T extends ChatEventType>(type: T): Array<ChatEventPayloadMap[T]> {
    return this.events.filter((e) => e.type === type).map((e) => e.payload as ChatEventPayloadMap[T]);
  }
  waitFor(type: ChatEventType, timeoutMs = 3000): Promise<void> {
    if (this.events.some((e) => e.type === type)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const arr = this.waiters.get(type) ?? [];
      arr.push(resolve);
      this.waiters.set(type, arr);
      setTimeout(() => reject(new Error(`timeout waiting for event ${type}`)), timeoutMs);
    });
  }
}

function makeRequest(overrides: Partial<NormalizedGenerateRequest> = {}): NormalizedGenerateRequest {
  return {
    requestId: `req_${Math.random().toString(36).slice(2, 10)}`,
    generationId: `gen_${Math.random().toString(36).slice(2, 10)}`,
    conversationId: 'conv_01J',
    agentId: 'agent_01J',
    model: 'meta-llama/llama-3.3-70b-instruct',
    systemPrompt: '你是檐岚，一个友好的 AI 助手。',
    messages: [{ messageId: 'msg_01J_input', role: 'user', content: '你好' }],
    params: { temperature: 0.7 },
    ...overrides,
  };
}

const FAKE_TOOL: ToolExecutor = {
  execute: async (call) => ({ status: 'completed', result: { query: call.arguments, results: ['北京晴 23°C'] } }),
};

describe('6.2 · OpenRouter Runtime 工具循环（fake 端点）', () => {
  let mock: MockOpenRouterServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  function makeRuntime(baseUrl: string): OpenRouterRuntime {
    return new OpenRouterRuntime({ apiKey: API_KEY, baseUrl, model: 'fake-model', params: { temperature: 0.7 } });
  }

  it('A. 工具循环闭环：tool_calls 分片累积 → 执行 → 回灌 → re-POST → 最终文本 → completed', async () => {
    mock = await startMock({
      toolCallScenario: { preToolContent: '让我查一下。', finalContent: '北京今天晴，气温23°C。' },
    });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ tools: [TOOL_DECL] }), {
      sink: sink.sink,
      toolExecutor: FAKE_TOOL,
    });

    expect(result.status).toBe('completed');
    expect(result.messageIds).toHaveLength(1);
    // 业务事件序列（过滤 text.delta 后）：generation.started → message.started → tool.started →
    // tool.completed → message.completed → generation.completed
    expect(sink.types().filter((t) => t !== 'text.delta')).toEqual([
      'generation.started',
      'message.started',
      'tool.started',
      'tool.completed',
      'message.completed',
      'generation.completed',
    ]);
    // 单消息累积：pre 文本 + 最终文本
    const completed = sink.payloads('message.completed')[0];
    expect(completed.content).toBe('让我查一下。北京今天晴，气温23°C。');
    // usage 取最后成功轮（OpenRouter 官方 cost）
    // This fixture omits the first tool round's usage: do not label a last-round subtotal as a complete official total.
    expect(result.usage?.accuracy).toBe('unavailable');
    expect(result.usage?.costAmount).toBeNull();

    // 两轮 POST：第一轮带 tools 声明；第二轮 messages 含 assistant tool_calls + tool 结果
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0].body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'web_search', description: '联网搜索', parameters: TOOL_DECL.parameters },
      },
    ]);
    const round2 = mock.requests[1].body;
    const messages = round2.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(4); // system + user + assistant(tool_calls) + tool(result)
    const assistant = messages[2] as { role: string; tool_calls?: Array<Record<string, unknown>> };
    expect(assistant.role).toBe('assistant');
    expect(assistant.tool_calls).toHaveLength(1);
    const tc = assistant.tool_calls![0] as { id: string; function: { name: string; arguments: string } };
    expect(tc.id).toBe('call_6_2_1');
    expect(tc.function.name).toBe('web_search');
    expect(JSON.parse(tc.function.arguments)).toEqual({ query: '北京今天天气' });
    const toolMsg = messages[3] as { role: string; tool_call_id: string; content: string };
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('call_6_2_1');
    expect(JSON.parse(toolMsg.content)).toMatchObject({ results: ['北京晴 23°C'] });
  });

  it('B. 循环上限：模型持续请求工具 → MAX_TOOL_ROUNDS 轮后停止、明确 tool_round_limit，保留部分文本和已完成工具', async () => {
    mock = await startMock({ toolCallScenario: { preToolContent: '查', everyRound: true } });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ tools: [TOOL_DECL] }), {
      sink: sink.sink,
      toolExecutor: FAKE_TOOL,
    });

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('tool_round_limit');
    expect(sink.payloads('generation.completed')).toHaveLength(0);
    expect(sink.payloads('generation.error')).toHaveLength(1);
    expect(mock.requests).toHaveLength(MAX_TOOL_ROUNDS); // 恰好12次模型响应，不再继续请求
    // 每轮 pre 文本累积
    expect(sink.payloads('message.completed')).toHaveLength(0);
    expect(sink.payloads('text.delta').map(p=>p.delta).join('')).toBe('查'.repeat(MAX_TOOL_ROUNDS));
    // 工具轮事件：第 1..MAX-1 轮执行工具（第 MAX 轮触顶不执行），故 tool 事件 = MAX-1
    expect(sink.payloads('tool.started')).toHaveLength(MAX_TOOL_ROUNDS - 1);
    expect(sink.payloads('tool.completed')).toHaveLength(MAX_TOOL_ROUNDS - 1);
  });

  it('C. 能力门禁关闭（req.tools 空）：不注入 tools 字段、单轮走 5.x 路径（零行为变化）', async () => {
    mock = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink, toolExecutor: FAKE_TOOL });

    expect(result.status).toBe('completed');
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].body.tools).toBeUndefined(); // wire 无 tools 字段
    expect(sink.types().filter((t) => t !== 'text.delta')).toEqual([
      'generation.started',
      'message.started',
      'message.completed',
      'generation.completed',
    ]);
    expect(sink.payloads('tool.started')).toHaveLength(0);
  });

  it('D. abort 贯通：工具执行期 signal 取消 → 不 re-POST → 唯一 generation.aborted', async () => {
    mock = await startMock({ toolCallScenario: { preToolContent: '让我查一下。' } });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const ac = new AbortController();
    const hangingExecutor: ToolExecutor = {
      execute: (call, ctx) =>
        new Promise<NormalizedToolResult>((resolve) => {
          const done = (): void => resolve({ status: 'failed', error: { code: 'tool_error', message: 'aborted' } });
          if (ctx?.signal?.aborted === true) return done();
          ctx?.signal?.addEventListener('abort', done, { once: true });
        }),
    };
    const streamPromise = rt.stream(makeRequest({ tools: [TOOL_DECL] }), {
      sink: sink.sink,
      toolExecutor: hangingExecutor,
      signal: ac.signal,
    });
    // 等 tool.started（工具已开始执行）后触发 abort
    await sink.waitFor('tool.started');
    ac.abort();
    const result = await streamPromise;

    expect(result.status).toBe('aborted');
    expect(mock.requests).toHaveLength(1); // 不 re-POST
    expect(sink.types().filter((t) => t !== 'text.delta')).toContain('generation.aborted');
    expect(sink.types()).toContain('tool.completed'); // 工具被取消 → failed + tool_error（行终态归 6.1 sink）
  });

  it('E. generate（stream:false）不注入 tools（5.x 行为保持）', async () => {
    mock = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(mock.baseUrl);
    const res = await rt.generate(makeRequest({ tools: [TOOL_DECL] }));
    expect(res.status).toBe('completed');
    expect(mock.requests[0].body.tools).toBeUndefined();
  });

  it('F. 6.5 B1 wire 去重：req.tools 含同名 declaration → wire tools 仅一个（不允许两个同名）', async () => {
    mock = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    // 同名 web_search 出现两次（防御场景；tool-set 已去重，此处验证 wire 双保险）
    const dupDecls: RuntimeToolDeclaration[] = [
      { name: 'web_search', description: 'A', parameters: { type: 'object' } },
      { name: 'web_search', description: 'B', parameters: { type: 'object' } },
    ];
    await rt.stream(makeRequest({ tools: dupDecls }), { sink: sink.sink, toolExecutor: FAKE_TOOL });
    const wire = mock.requests[0].body.tools as Array<Record<string, unknown>>;
    expect(wire).toHaveLength(1);
    expect(wire[0]).toEqual({ type: 'function', function: { name: 'web_search', description: 'A', parameters: { type: 'object' } } });
  });

  it('G. 6.5 MCP 归属元数据：tool.started 携带 tool_kind/mcp_server_id；wire tools 不泄漏内部字段', async () => {
    mock = await startMock({ toolCallScenario: { toolName: 'mem_read', finalContent: '读到了记忆。' } });
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const mcpDecl: RuntimeToolDeclaration = {
      name: 'mem_read',
      description: '读记忆',
      parameters: { type: 'object' },
      tool_kind: 'mcp',
      mcp_server_id: 'srv-9',
    };
    const result = await rt.stream(makeRequest({ tools: [mcpDecl] }), { sink: sink.sink, toolExecutor: FAKE_TOOL });
    expect(result.status).toBe('completed');

    const started = sink.payloads('tool.started')[0];
    expect(started.tool_kind).toBe('mcp');
    expect(started.mcp_server_id).toBe('srv-9');

    // wire tools 只含 name/description/parameters，不泄漏内部元数据（点 1）
    const wire = mock.requests[0].body.tools as Array<Record<string, unknown>>;
    expect(JSON.stringify(wire)).not.toContain('tool_kind');
    expect(JSON.stringify(wire)).not.toContain('mcp_server_id');
    expect(wire).toEqual([
      { type: 'function', function: { name: 'mem_read', description: '读记忆', parameters: { type: 'object' } } },
    ]);
  });

  async function startMock(
    opts: Parameters<typeof createMockOpenRouterServer>[0],
  ): Promise<MockOpenRouterServer> {
    mock = createMockOpenRouterServer(opts);
    await mock.start();
    return mock;
  }
});
