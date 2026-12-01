/**
 * 4.9 External Runtime Protocol + Mock + Adapter 专项契约测试。
 *
 * 覆盖（施工提示词 §十九 A~J + 安全/跨进程）：
 *  A. 普通文本流顺序
 *  B. 多 bubble（Message != Generation）
 *  C. local/external ID ownership 与 mapping
 *  D. 完整 tool loop（tool.started / tool.completed 映射正确）
 *  E. abort（无 generation.completed，唯一终态）
 *  F. runtime error 规范化（无 Secret / stack 泄漏）
 *  G. status 五态（pending / running / completed / aborted / error）
 *  H. usage official / unavailable（unavailable 不伪造成 0）
 *  I. quota supported / unsupported（unsupported 不判 Runtime 失败）
 *  J. malformed runtime payload → invalid_runtime_response，不 crash server
 *
 * 测试纯本地（Mock HTTP server on 127.0.0.1:0），不依赖真实互联网 / 真实 Provider / DB。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType, GenerationCompletedPayload, GenerationErrorPayload, MessageCompletedPayload, TextDeltaPayload, ToolStartedPayload } from '../src/events/types.js';
import {
  CHAT_EVENT_TYPES,
} from '../src/events/types.js';
import {
  ExternalRuntimeAdapter,
  ExternalRuntimeError,
  type MockExternalRuntimeServer,
  type MockRuntimeOptions,
  createMockExternalRuntime,
} from '../src/external/index.js';
import type { AdapterEventSink, NormalizedGenerateRequest, NormalizedToolCall, NormalizedUsage, RuntimeRunStatus } from '../src/external/index.js';

const TOKEN = 'mock-service-token-9a2f';

const TERMINALS: readonly string[] = ['generation.completed', 'generation.aborted', 'generation.error'];

function terminalTypes(types: ChatEventType[]): ChatEventType[] {
  return types.filter((t) => (TERMINALS as readonly string[]).includes(t));
}

function makeRequest(overrides: Partial<NormalizedGenerateRequest> = {}): NormalizedGenerateRequest {
  return {
    requestId: `req_${Math.random().toString(36).slice(2, 10)}`,
    generationId: `gen_${Math.random().toString(36).slice(2, 10)}`,
    conversationId: 'conv_01J',
    agentId: 'agent_01J',
    model: 'xiaoke-v1',
    systemPrompt: '你是檐岚，一个友好的 AI 助手。',
    messages: [{ messageId: 'msg_01J_input', role: 'user', content: '我今天买了一只猫', isTrigger: true }],
    params: { temperature: 0.7 },
    ...overrides,
  };
}

/** 事件捕获 sink：记录全部规范化 ChatEvent，支持 waitFor。 */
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

describe('4.9 · External Runtime Protocol + Mock + Adapter（本地 HTTP 跨进程）', () => {
  let mock: MockExternalRuntimeServer | undefined;
  let adapter: ExternalRuntimeAdapter | undefined;

  async function startMock(opts: Omit<MockRuntimeOptions, 'serviceToken'> = {}): Promise<void> {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, ...opts });
    await mock.start();
    adapter = new ExternalRuntimeAdapter({ baseUrl: mock.baseUrl, serviceToken: TOKEN });
  }

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
    adapter = undefined;
  });

  it.each([
    { baseUrl: 'http+unix://fixture', mode: 'resume', selected: ['new-user', 'reading-summary'] },
    { baseUrl: 'http+unix://fixture', mode: 'fork', selected: ['new-user', 'reading-summary'] },
    { baseUrl: 'http+unix://fixture', mode: 'new', selected: ['old-user', 'new-user', 'reading-summary'] },
    { baseUrl: 'https://fixture.invalid', mode: 'resume', selected: ['old-user', 'new-user', 'reading-summary'] },
  ])('forwards the context required by the worker or remote adapter ($baseUrl $mode)', async ({ baseUrl, mode, selected }) => {
    const bodies: Array<{ messages: Array<{ message_id: string }> }> = [];
    const runtime = new ExternalRuntimeAdapter({
      baseUrl, serviceToken: TOKEN,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ external_message_id: 'fixture', content: 'fixture', status: 'completed' });
      },
    });
    const request = makeRequest({
      params: { adapter: 'claude-code', cc_session: { mode } },
      messages: [
        { messageId: 'old-user', role: 'user', content: 'old history', isTrigger: false },
        { messageId: 'new-user', role: 'user', content: 'current user', isTrigger: true },
        { messageId: 'reading-summary', role: 'assistant', content: 'pending reading summary', isTrigger: true },
      ],
    });
    await runtime.generate(request);
    expect(bodies[0]?.messages.map(message => message.message_id)).toEqual(selected);
    expect(request.messages).toHaveLength(3);
  });

  it('A. 普通文本流：事件顺序与规范化，全为 9 业务 ChatEvent，终态唯一', async () => {
    await startMock({ defaultScenario: 'normal' });
    const sink = new CaptureSink();
    const result = await adapter!.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(result.messageIds).toHaveLength(1);
    const types = sink.types();
    expect(types).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    // 全部为 9 业务事件（无 External 原始事件名 started / done / tool.call）
    for (const t of types) expect(CHAT_EVENT_TYPES).toContain(t);
    const deltas = sink
      .payloads('text.delta')
      .map((p) => (p as TextDeltaPayload).delta)
      .join('');
    expect(deltas).toBe('你好！我是檐岚。');
    const mc = sink.payloads('message.completed')[0] as MessageCompletedPayload;
    expect(mc.content).toBe('你好！我是檐岚。');
    expect(mc.message_id).toBe(result.messageIds[0]);
    expect(terminalTypes(types)).toEqual(['generation.completed']);
  });

  it('B. 多 bubble：一次 Generation 多个 assistant Message（Message != Generation）', async () => {
    await startMock({ defaultScenario: 'multi-bubble' });
    const sink = new CaptureSink();
    const result = await adapter!.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(sink.payloads('message.started')).toHaveLength(2);
    expect(sink.payloads('message.completed')).toHaveLength(2);
    const gc = sink.payloads('generation.completed')[0] as GenerationCompletedPayload;
    expect(gc.message_ids).toHaveLength(2);
    const [a, b] = gc.message_ids;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    expect(a).not.toContain('ext_'); // 本地 canonical id，非 external id
    // 各 bubble delta 归属正确（未拼成单 bubble）
    const deltasByMsg = new Map<string, string>();
    for (const p of sink.payloads('text.delta')) {
      const td = p as TextDeltaPayload;
      deltasByMsg.set(td.message_id, (deltasByMsg.get(td.message_id) ?? '') + td.delta);
    }
    expect(deltasByMsg.get(a!)).toBe('第一条消息：你好。');
    expect(deltasByMsg.get(b!)).toBe('第二条消息：再见。');
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);
  });

  it('C. ID 所有权：输入本地 id 直达 wire；输出事件只见本地 id，外部 id 永不泄漏给 sink', async () => {
    await startMock({ defaultScenario: 'normal' });
    const sink = new CaptureSink();
    const req = makeRequest({
      messages: [{ messageId: 'loc_input_1', role: 'user', content: '你好', isTrigger: true }],
    });
    const result = await adapter!.stream(req, { sink: sink.sink });

    // wire 请求：Backend 本地 canonical message_id 原样到达 Runtime（External 只是消费者）
    expect(mock!.lastGenerateRequest!.messages[0]!.message_id).toBe('loc_input_1');
    // sink 输出绝不出现外部 id / 外部事件名
    const json = JSON.stringify(sink.events);
    expect(json).not.toContain('ext_1');
    expect(json).not.toContain('external_message_id');
    expect(json).not.toContain('tool.call');
    const mc = sink.payloads('message.completed')[0] as MessageCompletedPayload;
    expect(mc.message_id).not.toBe('ext_1');
    expect(mc.message_id).toBe(result.messageIds[0]);
  });

  it('C2. stream:false generate：只回 external_message_id，Adapter 分配本地 id 并映射为完整事件', async () => {
    await startMock({ defaultScenario: 'normal' });
    const sink = new CaptureSink();
    const result = await adapter!.generate(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(result.externalMessageId).toBe('ext_1');
    expect(result.messageId).not.toBe(result.externalMessageId);
    expect(result.content).toBe('你好！我是檐岚。');
    expect(result.usage.accuracy).toBe('official');
    expect(sink.types()).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
  });

  it('D. tool loop：tool.call → Adapter 桥接 Mock Tool Executor → result 回传 → Mock 继续生成', async () => {
    await startMock({ defaultScenario: 'tool-loop' });
    const sink = new CaptureSink();
    const executed: NormalizedToolCall[] = [];
    const result = await adapter!.stream(makeRequest(), {
      sink: sink.sink,
      toolExecutor: {
        async execute(call) {
          executed.push(call);
          return { status: 'completed', result: { condition: '晴', temp: '23°C' } };
        },
      },
    });

    expect(result.status).toBe('completed');
    expect(executed).toHaveLength(1);
    expect(executed[0]!.toolName).toBe('web_search');
    expect(executed[0]!.arguments).toEqual({ query: '北京今天天气' });
    expect(executed[0]!.toolCallId).not.toBe('ext_t1'); // 本地 id 由 Adapter 分配
    expect(executed[0]!.externalToolCallId).toBe('ext_t1');

    const types = sink.types();
    expect(types).toContain('tool.started');
    expect(types).toContain('tool.completed');
    const ti = types.indexOf('tool.started');
    const tc = types.indexOf('tool.completed');
    expect(ti).toBeGreaterThanOrEqual(0);
    expect(tc).toBeGreaterThan(ti);
    // tool 之后 Mock 继续生成
    expect(types.slice(tc + 1)).toEqual(expect.arrayContaining(['text.delta', 'message.completed', 'generation.completed']));
    // Mock 收到 tool-results
    expect(mock!.toolResults).toHaveLength(1);
    expect(mock!.toolResults[0]).toMatchObject({ external_tool_call_id: 'ext_t1', status: 'completed' });
    // tool.started 用本地 tool_call_id；external id 不出现在 sink
    const toolStart = sink.payloads('tool.started')[0] as ToolStartedPayload;
    expect(toolStart.tool_call_id).toBe(executed[0]!.toolCallId);
    expect(JSON.stringify(sink.events)).not.toContain('ext_t1');
    expect(terminalTypes(types)).toEqual(['generation.completed']);
  });

  it('E. abort：流中中止 → generation.aborted 唯一终态，无 generation.completed；Mock 幂等', async () => {
    await startMock({ defaultScenario: 'multi-bubble' });
    const sink = new CaptureSink();
    const req = makeRequest();
    const p = adapter!.stream(req, { sink: sink.sink });

    await sink.waitFor('message.started');
    const status = await adapter!.abort(req.generationId);
    expect(status).toBe('aborted');
    const result = await p;
    expect(result.status).toBe('aborted');

    const types = sink.types();
    expect(types).toContain('generation.aborted');
    expect(types).not.toContain('generation.completed');
    expect(terminalTypes(types)).toEqual(['generation.aborted']);
    // Mock 幂等：再次 abort 返回 aborted
    const again = await adapter!.abort(req.generationId);
    expect(again).toBe('aborted');
  });

  it('F. runtime error 规范化：generation.error 终态；不泄漏 Secret / stack', async () => {
    await startMock({ defaultScenario: 'error' });
    const sink = new CaptureSink();
    const result = await adapter!.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    const ge = sink.payloads('generation.error')[0] as GenerationErrorPayload;
    expect(ge.status).toBe('failed');
    expect(ge.error.code).toBe('provider_error'); // 已知官方码透传
    // Mock 错误消息内嵌 service token，Adapter 必须剥离
    expect(ge.error.message).not.toContain(TOKEN);
    expect(JSON.stringify(sink.events)).not.toContain(TOKEN);
    // 无 stack 泄漏
    expect(ge.error.message).not.toMatch(/\.(ts|js):\d+/);
    expect(result.error).not.toBeNull();
    expect(result.error!.message).not.toContain(TOKEN);
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
  });

  it('F1. keeps allowlisted Worker diagnostics internal while preserving the public error contract', async () => {
    const controls: unknown[] = [];
    const fetchImpl = vi.fn(async () => new Response([
      'event: started',
      `data: ${JSON.stringify({ generation_id: 'g', provider: 'claude-code', cc_session_id: 'session-safe' })}`,
      '',
      'event: error',
      `data: ${JSON.stringify({
        generation_id: 'g', status: 'failed',
        error: { code: 'external_runtime_error', message: 'Claude Code worker failed' },
        diagnostic: { failure_code: 'authentication', exit_code: 1, signal: 'SIGTERM', result_subtype: 'error_during_execution' },
      })}`,
      '', '',
    ].join('\n'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const local = new ExternalRuntimeAdapter({
      baseUrl: 'http://worker.invalid', serviceToken: TOKEN, fetchImpl: fetchImpl as typeof fetch,
      onControl: (event) => { controls.push(event); },
    });
    const sink = new CaptureSink();
    const result = await local.stream(makeRequest({ generationId: 'g' }), { sink: sink.sink });
    expect(result).toMatchObject({ status: 'error', error: { code: 'external_runtime_error' } });
    expect(controls).toEqual([
      { type: 'session.captured', generationId: 'g', sessionId: 'session-safe' },
      { type: 'terminal', generationId: 'g', status: 'failed', errorCode: 'external_runtime_error', internalErrorCode: 'authentication' },
    ]);
    const publicJson = JSON.stringify(sink.events);
    expect(publicJson).not.toContain('authentication');
    expect(publicJson).not.toContain('SIGTERM');
    expect(publicJson).not.toContain('error_during_execution');
  });

  it('F2. runtime_unavailable：Runtime 不可达 → kind=runtime_unavailable，无 Secret', async () => {
    const dead = new ExternalRuntimeAdapter({ baseUrl: 'http://127.0.0.1:1/v1', serviceToken: TOKEN, requestTimeoutMs: 500 });
    try {
      await dead.status();
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ExternalRuntimeError);
      const e = err as ExternalRuntimeError;
      expect(e.kind).toBe('runtime_unavailable');
      expect(e.message).not.toContain(TOKEN);
    }
  });

  it('F3. runtime_timeout：fault=timeout + 短超时 → kind=runtime_timeout', async () => {
    await startMock({ defaultScenario: 'normal' });
    const short = new ExternalRuntimeAdapter({ baseUrl: mock!.baseUrl, serviceToken: TOKEN, requestTimeoutMs: 150 });
    await expect(short.generate(makeRequest({ params: { mock_fault: 'timeout' } }))).rejects.toMatchObject({
      kind: 'runtime_timeout',
    });
  });

  it('F4. 服务间认证：错误 token → 401 → kind=runtime_error，code=external_runtime_error，无 Secret 泄漏', async () => {
    await startMock({ serviceToken: TOKEN });
    const bad = new ExternalRuntimeAdapter({ baseUrl: mock!.baseUrl, serviceToken: 'wrong-token-abc' });
    try {
      await bad.status();
      expect.fail('should throw');
    } catch (err) {
      const e = err as ExternalRuntimeError;
      expect(e.kind).toBe('runtime_error');
      expect(e.code).toBe('external_runtime_error'); // 非已知 provider code → 兜底
      expect(e.message).not.toContain('wrong-token-abc');
      expect(e.message).not.toContain(TOKEN);
    }
  });

  it('G. status 五态：pending → running → completed / aborted / error 全部可达', async () => {
    const seen: Array<{ g: string; s: RuntimeRunStatus }> = [];
    const makeWatcher = (): ExternalRuntimeAdapter =>
      new ExternalRuntimeAdapter({ baseUrl: mock!.baseUrl, serviceToken: TOKEN, onRunStatusChange: (g, s) => seen.push({ g, s }) });

    // ① completed
    await startMock({ defaultScenario: 'normal' });
    const w1 = makeWatcher();
    const sink = new CaptureSink();
    const req = makeRequest();
    const p = w1.stream(req, { sink: sink.sink });
    expect(seen.map((x) => x.s)).toContain('pending'); // stream() 同步置 pending
    await sink.waitFor('generation.started');
    expect(seen.map((x) => x.s)).toContain('running');
    await p;
    expect(seen.map((x) => x.s)).toContain('completed');
    expect(await w1.runStatus(req.generationId)).toBe('completed');
    expect((await w1.status()).status).toBe('ok');

    // ② aborted
    await mock!.stop();
    await startMock({ defaultScenario: 'multi-bubble' });
    const w2 = makeWatcher();
    const sink2 = new CaptureSink();
    const req2 = makeRequest();
    const p2 = w2.stream(req2, { sink: sink2.sink });
    await sink2.waitFor('message.started');
    await w2.abort(req2.generationId);
    expect((await p2).status).toBe('aborted');
    expect(await w2.runStatus(req2.generationId)).toBe('aborted');

    // ③ error
    await mock!.stop();
    await startMock({ defaultScenario: 'error' });
    const w3 = makeWatcher();
    const sink3 = new CaptureSink();
    const req3 = makeRequest();
    expect((await w3.stream(req3, { sink: sink3.sink })).status).toBe('error');
    expect(await w3.runStatus(req3.generationId)).toBe('error');

    // 五态全部出现
    const all = new Set(seen.map((x) => x.s));
    for (const s of ['pending', 'running', 'completed', 'aborted', 'error'] as const) {
      expect(all.has(s)).toBe(true);
    }
  });

  it('H. usage：official 与 unavailable（unavailable 不伪造成 0）', async () => {
    await startMock({ defaultScenario: 'normal' });
    const sink = new CaptureSink();
    await adapter!.stream(makeRequest(), { sink: sink.sink });
    const gc = sink.payloads('generation.completed')[0] as GenerationCompletedPayload;
    const u = gc.usage as NormalizedUsage;
    expect(u.accuracy).toBe('official');
    expect(u.inputTokens).toBeGreaterThan(0);
    expect(u.totalTokens).toBeGreaterThan(0);

    await mock!.stop();
    await startMock({ defaultScenario: 'unavailable-usage' });
    const sink2 = new CaptureSink();
    await adapter!.stream(makeRequest(), { sink: sink2.sink });
    const gc2 = sink2.payloads('generation.completed')[0] as GenerationCompletedPayload;
    const u2 = gc2.usage as NormalizedUsage;
    expect(u2.accuracy).toBe('unavailable');
    expect(u2.inputTokens).toBeNull();
    expect(u2.outputTokens).toBeNull();
    expect(u2.totalTokens).toBeNull();
    expect(u2.inputTokens).not.toBe(0);

    // GET /v1/usage
    await mock!.stop();
    await startMock({ defaultScenario: 'normal', usageAccuracy: 'official' });
    const u3 = await adapter!.usage();
    expect(u3.accuracy).toBe('official');
    expect(u3.inputTokens).toBeGreaterThan(0);
    await mock!.stop();
    await startMock({ defaultScenario: 'normal', usageAccuracy: 'unavailable' });
    const u4 = await adapter!.usage();
    expect(u4.accuracy).toBe('unavailable');
    expect(u4.inputTokens).toBeNull();
  });

  it('I. quota：supported / unsupported（unsupported 不判 Runtime 失败）', async () => {
    await startMock({ defaultScenario: 'normal', quota: 'supported' });
    const q = await adapter!.quota();
    expect(q.supported).toBe(true);
    expect(q.available).toBe(true);
    expect(q.remaining).toBe(5000);

    await mock!.stop();
    await startMock({ defaultScenario: 'normal', quota: 'unsupported' });
    const q2 = await adapter!.quota();
    expect(q2.supported).toBe(false);
    // unsupported 不影响核心 generate
    const sink = new CaptureSink();
    const r = await adapter!.stream(makeRequest(), { sink: sink.sink });
    expect(r.status).toBe('completed');
  });

  it('J. malformed runtime payload → invalid_runtime_response；Mock server 不 crash', async () => {
    await startMock({ defaultScenario: 'malformed' });
    // stream:false 非 JSON 响应 → generate 抛 invalid_runtime_response
    await expect(adapter!.generate(makeRequest())).rejects.toMatchObject({ kind: 'invalid_runtime_response' });
    // server 仍健康
    expect((await adapter!.status()).status).toBe('ok');
    // stream:true SSE 内非法 JSON → generation.error（不 crash adapter / server）
    const sink = new CaptureSink();
    const r = await adapter!.stream(makeRequest(), { sink: sink.sink });
    expect(r.status).toBe('error');
    const ge = sink.payloads('generation.error')[0] as GenerationErrorPayload;
    expect(ge.error.code).toBe('external_runtime_error');
    expect(ge.error.message).not.toMatch(/\.(ts|js):\d+/);
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect((await adapter!.status()).status).toBe('ok');
  });

  it('跨进程契约：真实 HTTP；X-Request-Id / X-Service-Id 透传到达 Mock', async () => {
    await startMock({ defaultScenario: 'normal' });
    const sink = new CaptureSink();
    await adapter!.stream(makeRequest({ requestId: 'req_passthrough_a' }), { sink: sink.sink });
    expect(mock!.lastRequestId).toBe('req_passthrough_a');
    expect(mock!.lastGenerateRequest!.generation_id).toBeDefined();

    const sid = new ExternalRuntimeAdapter({ baseUrl: mock!.baseUrl, serviceToken: TOKEN, serviceId: 'yanlan-backend-01' });
    const sink2 = new CaptureSink();
    await sid.stream(makeRequest({ requestId: 'req_passthrough_b' }), { sink: sink2.sink });
    expect(mock!.lastRequestId).toBe('req_passthrough_b');
    expect(mock!.lastServiceId).toBe('yanlan-backend-01');
  });

  it('Mock 校验完整 Model Context：缺 system_prompt / 因果顺序错 → 400 → kind=runtime_error', async () => {
    await startMock({ defaultScenario: 'normal' });
    // 缺 system_prompt
    await expect(adapter!.generate(makeRequest({ systemPrompt: '' }))).rejects.toMatchObject({
      kind: 'runtime_error',
      code: 'external_runtime_error',
    });
    // 因果顺序：首条非 system 是 assistant
    await expect(
      adapter!.generate(makeRequest({ messages: [{ messageId: 'm1', role: 'assistant', content: '不该开头' }] })),
    ).rejects.toMatchObject({ kind: 'runtime_error' });
  });
});
