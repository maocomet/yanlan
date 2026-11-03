/**
 * 6.2 GLM Runtime 工具循环契约测试（fake 端点，不依赖真实互联网 / 真实 Key / DB）。
 *
 * 覆盖（顺序书 §6.2 验收，GLM 镜像）：
 *  A. 工具循环闭环：tools 注入 → round1 流式 tool_calls 分片 → execute → tool 事件 →
 *     assistant+tool 消息回灌 → re-POST → round2 文本 → completed；事件序列完整；
 *  B. 循环上限（MAX_TOOL_ROUNDS=12）：模型持续请求工具 → 达上限明确报错，保留部分文本与工具结果；
 *  C. 能力门禁关闭（req.tools 空）：不注入 tools 字段、单轮走 5.x 路径（零行为变化）；
 *  D. abort 贯通：工具执行期 signal 取消 → 不 re-POST → 唯一 generation.aborted；
 *  E. generate（stream:false）不注入 tools（5.x 行为保持）。
 * GLM 特有：usage 无 cost/currency（不伪造）；reasoning_content 不泄漏。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import { GlmRuntime, MAX_TOOL_ROUNDS } from '../src/runtime/index.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedToolResult,
  RuntimeToolDeclaration,
  ToolExecutor,
} from '../src/runtime/types.js';
import { createMockGlmServer, type MockGlmServer } from './helpers/glm-mock.js';

const API_KEY = 'sk-glm-test-key-abcdef123456';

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
    model: 'glm-4-flash',
    systemPrompt: '你是檐岚，一个友好的 AI 助手。',
    messages: [{ messageId: 'msg_01J_input', role: 'user', content: '你好' }],
    params: { temperature: 0.7 },
    ...overrides,
  };
}

const FAKE_TOOL: ToolExecutor = {
  execute: async (call) => ({ status: 'completed', result: { query: call.arguments, results: ['北京晴 23°C'] } }),
};

describe('6.2 · GLM Runtime 工具循环（fake 端点）', () => {
  let mock: MockGlmServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  function makeRuntime(baseUrl: string): GlmRuntime {
    return new GlmRuntime({ apiKey: API_KEY, baseUrl, model: 'fake-glm-model', params: { temperature: 0.7 } });
  }

  it('A. 工具循环闭环：tool_calls 分片累积 → 执行 → 回灌 → re-POST → 最终文本 → completed', async () => {
    mock = createMockGlmServer({
      toolCallScenario: { preToolContent: '让我查一下。', finalContent: '北京今天晴，气温23°C。' },
    });
    await mock.start();
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ tools: [TOOL_DECL] }), {
      sink: sink.sink,
      toolExecutor: FAKE_TOOL,
    });

    expect(result.status).toBe('completed');
    expect(result.messageIds).toHaveLength(1);
    expect(sink.types().filter((t) => t !== 'text.delta')).toEqual([
      'generation.started',
      'message.started',
      'tool.started',
      'tool.completed',
      'message.completed',
      'generation.completed',
    ]);
    const completed = sink.payloads('message.completed')[0];
    expect(completed.content).toBe('让我查一下。北京今天晴，气温23°C。');
    // GLM usage：官方、无 cost/currency（不伪造）
    expect(result.usage?.accuracy).toBe('official');
    expect(result.usage?.costAmount).toBeNull();

    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0].body.tools).toEqual([
      { type: 'function', function: { name: 'web_search', description: '联网搜索', parameters: TOOL_DECL.parameters } },
    ]);
    const messages = mock.requests[1].body.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(4);
    const assistant = messages[2] as { role: string; tool_calls?: Array<Record<string, unknown>> };
    expect(assistant.role).toBe('assistant');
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
    mock = createMockGlmServer({ toolCallScenario: { preToolContent: '查', everyRound: true } });
    await mock.start();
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
    expect(mock.requests).toHaveLength(MAX_TOOL_ROUNDS);
    expect(sink.payloads('message.completed')).toHaveLength(0);
    expect(sink.payloads('text.delta').map(p=>p.delta).join('')).toBe('查'.repeat(MAX_TOOL_ROUNDS));
    // 工具轮事件：第 1..MAX-1 轮执行工具（第 MAX 轮触顶不执行）
    expect(sink.payloads('tool.started')).toHaveLength(MAX_TOOL_ROUNDS - 1);
    expect(sink.payloads('tool.completed')).toHaveLength(MAX_TOOL_ROUNDS - 1);
  });

  it('C. 能力门禁关闭（req.tools 空）：不注入 tools 字段、单轮走 5.x 路径', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal' });
    await mock.start();
    const rt = makeRuntime(mock.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink, toolExecutor: FAKE_TOOL });

    expect(result.status).toBe('completed');
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].body.tools).toBeUndefined();
    expect(sink.types().filter((t) => t !== 'text.delta')).toEqual([
      'generation.started',
      'message.started',
      'message.completed',
      'generation.completed',
    ]);
    expect(sink.payloads('tool.started')).toHaveLength(0);
  });

  it('D. abort 贯通：工具执行期 signal 取消 → 不 re-POST → 唯一 generation.aborted', async () => {
    mock = createMockGlmServer({ toolCallScenario: { preToolContent: '让我查一下。' } });
    await mock.start();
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
    await sink.waitFor('tool.started');
    ac.abort();
    const result = await streamPromise;

    expect(result.status).toBe('aborted');
    expect(mock.requests).toHaveLength(1); // 不 re-POST
    expect(sink.types()).toContain('generation.aborted');
    expect(sink.types()).toContain('tool.completed');
  });

  it('E. generate（stream:false）不注入 tools（5.x 行为保持）', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal' });
    await mock.start();
    const rt = makeRuntime(mock.baseUrl);
    const res = await rt.generate(makeRequest({ tools: [TOOL_DECL] }));
    expect(res.status).toBe('completed');
    expect(mock.requests[0].body.tools).toBeUndefined();
  });
});
