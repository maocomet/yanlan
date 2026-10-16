/**
 * 5.8 OpenRouter Runtime 契约测试（fake 端点，不依赖真实互联网 / 真实 Key / DB）。
 *
 * 覆盖（顺序书 §5.8 验收）：
 *  A. stream 事件序列：generation.started → message.started → text.delta* → message.completed → generation.completed
 *  B. generate（stream:false）→ NormalizedGenerateResult + 经 sink 完整事件序列
 *  C. system 角色传递（第三关 §6.8 ⑦）
 *  D. Usage 解析：prompt/completion/total + reasoning/cache + cost；缺失 → unavailable（不伪造）
 *  E. 错误映射：401 → provider_unconfigured；429 → rate_limit；503 → provider_overloaded；5xx → provider_error
 *  F. 连接 / 首字节超时 → timeout（不盲重试）
 *  G. 收紧重试：显式 500 有限重试（2 次）；401 不重试；连接失败不重试
 *  H. abort：流中中止 → generation.aborted 唯一终态；signal 本地取消（5.5 契约）
 *  I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound
 *  J. Registry 集成：createSnapshotRuntimeRegistry 注册 openrouter 后可解析
 *  K. Secret 不泄漏：错误体不含 API Key
 *  L. /models 解析（可选最小集）
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import {
  buildCacheControl,
  ChatRuntimeError,
  OpenRouterRuntime,
  createOpenRouterRuntimeFromSnapshot,
  deriveSessionId,
  normalizeOpenRouterUsage,
  openRouterStatusToEnvelopeCode,
  openRouterStatusToKind,
  parseCacheConfig,
  parseRetryAfterSeconds,
  retryAfterDelayMs,
  type AdapterEventSink,
  type NormalizedGenerateRequest,
} from '../src/runtime/index.js';
import { createSnapshotRuntimeRegistry } from '../src/server/app.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import {
  createMockOpenRouterServer,
  type MockOpenRouterServer,
} from './helpers/openrouter-mock.js';

const API_KEY = 'sk-or-test-key-abcdef123456';
const trustedEndpoint = (fallback: string) => ({ normalize: (_provider: string, baseUrl: string | null | undefined) => baseUrl ?? fallback });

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
    model: 'meta-llama/llama-3.3-70b-instruct',
    systemPrompt: '你是檐岚，一个友好的 AI 助手。',
    messages: [{ messageId: 'msg_01J_input', role: 'user', content: '你好', isTrigger: true }],
    params: { temperature: 0.7 },
    ...overrides,
  };
}

/** 事件捕获 sink（同 runtime.test.ts 模式）。 */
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

describe('5.8 · OpenRouter Runtime（fake 端点）', () => {
  let mock: MockOpenRouterServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockOpenRouterServer>[0] = {}): Promise<MockOpenRouterServer> {
    mock = createMockOpenRouterServer(opts);
    await mock.start();
    return mock;
  }

  function makeRuntime(
    baseUrl: string,
    overrides: Partial<ConstructorParameters<typeof OpenRouterRuntime>[0]> = {},
  ): OpenRouterRuntime {
    return new OpenRouterRuntime({
      apiKey: API_KEY,
      baseUrl,
      model: 'fake-model',
      params: { temperature: 0.7 },
      ...overrides,
    });
  }

  it('A. stream 事件序列：完整 9 业务事件 + usage 官方 + cost', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(result.messageIds).toHaveLength(1);
    expect(sink.types()).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).toBe('你好，我是 OpenRouter。');
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);

    // usage：官方 + cost
    const completed = sink.payloads('generation.completed')[0] as unknown as {
      usage: {
        accuracy: string;
        inputTokens: number;
        totalTokens: number;
        costAmount: number;
        currency: string;
        reasoningTokens: number;
      };
    };
    expect(completed.usage.accuracy).toBe('official');
    expect(completed.usage.inputTokens).toBe(25);
    expect(completed.usage.totalTokens).toBe(32);
    expect(completed.usage.reasoningTokens).toBe(0);
    expect(completed.usage.cacheReadTokens).toBe(0);
    expect(completed.usage.costAmount).toBe(0.000123);
    // Review A：OpenRouter 不返回 currency → 不伪造 USD
    expect(completed.usage.currency).toBeNull();

    // message.started / completed 的 message_id 一致（单气泡）
    const started = sink.payloads('message.started')[0];
    const msgCompleted = sink.payloads('message.completed')[0];
    expect(started.message_id).toBe(msgCompleted.message_id);
    expect(msgCompleted.role).toBe('assistant');
    expect(result.messageIds).toEqual([started.message_id]);
  });

  it('B. generate（stream:false）→ 归一化结果 + 经 sink 完整事件序列', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.generate(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(result.content).toBe('你好，我是 OpenRouter。');
    expect(result.externalMessageId).toMatch(/^chatcmpl-/);
    expect(result.messageId).not.toBe(result.externalMessageId);
    expect(sink.types()).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);
  });

  it('C. system 角色传递：system prompt 进入 messages[0]，紧随其后用户消息', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    await rt.generate(makeRequest());
    const sent = m.requests[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(sent[0]).toEqual({ role: 'system', content: '你是檐岚，一个友好的 AI 助手。' });
    expect(sent[1]).toEqual({ role: 'user', content: '你好' });
    // model 来自请求
    expect(m.requests[0]!.body.model).toBe('meta-llama/llama-3.3-70b-instruct');
    // Authorization 携带 Key
    expect(m.requests[0]!.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('D. Usage 解析（官方 shape）：缺失 → unavailable 不伪造；官方 → official（reasoning/cached/cost 从嵌套字段）', () => {
    const absent = normalizeOpenRouterUsage(undefined);
    expect(absent.accuracy).toBe('unavailable');
    expect(absent.inputTokens).toBeNull();
    expect(absent.totalTokens).toBeNull();
    expect(absent.costAmount).toBeNull();
    expect(absent.currency).toBeNull();

    // 官方 shape：reasoning 在 completion_tokens_details、cached 在 prompt_tokens_details、cost 在 usage.cost
    const present = normalizeOpenRouterUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      completion_tokens_details: { reasoning_tokens: 2 },
      prompt_tokens_details: { cached_tokens: 1 },
      cost: 0.001,
    });
    expect(present.accuracy).toBe('official');
    expect(present.inputTokens).toBe(10);
    expect(present.outputTokens).toBe(5);
    expect(present.reasoningTokens).toBe(2);
    expect(present.cacheReadTokens).toBe(1);
    expect(present.costAmount).toBe(0.001);
    expect(present.currency).toBeNull(); // 不伪造 USD
  });

  it('E. 错误映射：401 → provider_unconfigured；429 → rate_limit；503 → provider_overloaded；5xx → provider_error', async () => {
    // 状态映射函数
    expect(openRouterStatusToEnvelopeCode(401)).toBe('provider_unconfigured');
    expect(openRouterStatusToEnvelopeCode(403)).toBe('provider_error');
    expect(openRouterStatusToEnvelopeCode(429)).toBe('rate_limit');
    expect(openRouterStatusToEnvelopeCode(503)).toBe('provider_overloaded');
    expect(openRouterStatusToEnvelopeCode(500)).toBe('provider_error');
    expect(openRouterStatusToEnvelopeCode(504)).toBe('timeout');
    expect(openRouterStatusToKind(401)).toBe('runtime_unavailable');

    // 401：连接阶段 → StreamResult{status:'error', code: provider_unconfigured}
    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const sink401 = new CaptureSink();
    const r401 = await rt401.stream(makeRequest(), { sink: sink401.sink });
    expect(r401.status).toBe('error');
    expect(r401.error!.code).toBe('provider_unconfigured');
    expect(sink401.types()).toHaveLength(0); // 流未建立，无事件

    // 429：连接阶段 → rate_limit
    const m429 = await startMock({ defaultScenario: 'error-429' });
    const rt429 = makeRuntime(m429.baseUrl);
    const r429 = await rt429.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r429.status).toBe('error');
    expect(r429.error!.code).toBe('rate_limit');

    // 500：连接阶段 → provider_error
    const m500 = await startMock({ defaultScenario: 'error-500' });
    const rt500 = makeRuntime(m500.baseUrl);
    const r500 = await rt500.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r500.status).toBe('error');
    expect(r500.error!.code).toBe('provider_error');

    // generate() 401 → ChatRuntimeError kind runtime_unavailable（信封 provider_unconfigured）
    const m401b = await startMock({ defaultScenario: 'error-401' });
    const rt401b = makeRuntime(m401b.baseUrl);
    try {
      await rt401b.generate(makeRequest());
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ChatRuntimeError);
      const e = err as ChatRuntimeError;
      expect(e.kind).toBe('runtime_unavailable');
      expect(e.code).toBe('provider_unconfigured');
    }
  });

  it('F. 连接 / 首字节超时 → StreamResult error（code timeout），不盲重试', async () => {
    const m = await startMock({ defaultScenario: 'normal', connectDelayMs: 2000 });
    const rt = makeRuntime(m.baseUrl, { connectTimeoutMs: 100 });
    const sink = new CaptureSink();
    const r = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(r.status).toBe('error');
    expect(r.error!.code).toBe('timeout');
    expect(m.requests).toHaveLength(1); // 超时不重试
    expect(sink.types()).toHaveLength(0);
  });

  it('G. 收紧重试：显式 500 有限重试后成功；401 不重试', async () => {
    // 500 ×2 → 第 3 次成功（errorCount=2）
    const m = await startMock({ defaultScenario: 'normal', errorCount: 2 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const r = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(r.status).toBe('completed');
    expect(m.requests).toHaveLength(3); // 初始 + 2 次重试

    // 401 → 不重试（1 次请求）
    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    await rt401.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(m401.requests).toHaveLength(1);
  });

  it('H. abort：流中中止 → generation.aborted 唯一终态；幂等', async () => {
    const m = await startMock({ defaultScenario: 'normal', chunkDelayMs: 60 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const req = makeRequest();
    const p = rt.stream(req, { sink: sink.sink });

    await sink.waitFor('message.started');
    const status = await rt.abort(req.generationId);
    expect(status).toBe('aborted');
    const result = await p;
    expect(result.status).toBe('aborted');
    expect(sink.types()).toContain('generation.aborted');
    expect(terminalTypes(sink.types())).toEqual(['generation.aborted']);
  });

  it('H2. signal 本地取消：deps.signal 触发 → 不产生 generation.completed（5.5 契约）', async () => {
    const m = await startMock({ defaultScenario: 'normal', chunkDelayMs: 60 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const controller = new AbortController();
    const req = makeRequest();
    const p = rt.stream(req, { sink: sink.sink, signal: controller.signal });

    await sink.waitFor('message.started');
    controller.abort();
    const result = await p;
    expect(result.status).toBe('aborted');
    expect(terminalTypes(sink.types())).toEqual(['generation.aborted']);
  });

  it('B1. mid-stream SSE error 429 → generation.error(rate_limit)；部分内容保留；无 generation.completed；不重试', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { code: 429, message: 'rate limited' }, chunkDelayMs: 5 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    // 唯一终态 generation.error（rate_limit），无 generation.completed
    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('rate_limit');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    expect(sink.types()).not.toContain('message.completed');

    // 已产出的 delta 保留（首段内容 = 完整输出的真前缀，非全量）
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).not.toBe('');
    expect('你好，我是 OpenRouter。'.startsWith(deltas)).toBe(true);
    expect(deltas).not.toBe('你好，我是 OpenRouter。');
    // 不自动重试（无第二次 outbound）
    expect(m.requests).toHaveLength(1);
  });

  it('B2. mid-stream SSE provider error（error_type 路径）→ generation.error(provider_error)，[DONE] 不完成', async () => {
    // mock 在错误事件后仍发送 [DONE]——运行时不得把 Generation 错误完成
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { errorType: 'internal_error', message: 'boom' } });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    // 错误消息脱敏（不含 Key）
    expect(result.error!.message).not.toContain(API_KEY);
    expect(m.requests).toHaveLength(1); // 无第二次 outbound
  });

  it('B3. mid-stream SSE provider error（HTTP 500 code 路径）→ generation.error(provider_error)', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { code: 500, message: 'internal' } });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    expect(m.requests).toHaveLength(1);
  });

  it('C. Retry-After：429 含 header → 遵守（封顶）；否则 exponential backoff；5xx 有限 backoff', async () => {
    // parseRetryAfterSeconds / retryAfterDelayMs 纯函数
    expect(parseRetryAfterSeconds('1')).toBe(1);
    expect(parseRetryAfterSeconds('3600')).toBe(3600);
    expect(parseRetryAfterSeconds(null)).toBeUndefined();
    expect(parseRetryAfterSeconds('abc')).toBeUndefined();
    expect(parseRetryAfterSeconds('')).toBeUndefined();
    expect(parseRetryAfterSeconds('Mon, 01 Jan 2026 00:00:00 GMT')).toBeDefined();
    expect(retryAfterDelayMs('1', 200)).toBe(200); // 封顶
    expect(retryAfterDelayMs('1', 5000)).toBe(1000); // 未超上限
    expect(retryAfterDelayMs(null, 5000)).toBeUndefined(); // 无 header → 走 exponential

    // 429 带 Retry-After: 0 → 立即重试成功（2 次请求，验证 header 被遵守而非 exponential 基时）
    const m429 = await startMock({ defaultScenario: 'normal', errorCount429: 1, retryAfterSeconds: 0 });
    const rt429 = makeRuntime(m429.baseUrl, { retry: { maxRetries: 1, baseDelayMs: 5000, maxDelayMs: 5000 } });
    const sink429 = new CaptureSink();
    const r429 = await rt429.stream(makeRequest(), { sink: sink429.sink });
    expect(r429.status).toBe('completed');
    expect(m429.requests).toHaveLength(2); // 429(R-A:0) → 立即重试 → 成功
  });

  it('Cache-E1. cache disabled（缺省 params）→ 请求与现有完全一致（无 cache_control / session_id）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl, { params: { temperature: 0.7 } });
    await rt.generate(makeRequest());
    const body = m.requests[0]!.body;
    expect(body.cache_control).toBeUndefined();
    expect(body.session_id).toBeUndefined();
    // 配置字段 `cache` 不泄漏进请求体
    expect('cache' in body).toBe(false);
    expect(parseCacheConfig({ temperature: 0.7 })).toBeUndefined();
    expect(parseCacheConfig({ cache: { enabled: false } })).toBeUndefined();
    // 启用但无 mode → 保守缺省 implicit（mode 落位）
    expect(parseCacheConfig({ cache: { enabled: true, target_ttl: '1h' } })).toEqual({
      enabled: true,
      target_ttl: '1h',
      mode: 'implicit',
    });
  });

  it('Cache-E2. cache mode 能力门禁：explicit→官方 ttl；prompt-cache→无 ttl；implicit 缺省→无 cache_control；unsupported→无任何参数', async () => {
    // explicit：仅当该模型官方支持显式 1h TTL 时由调用方声明 → 官方 cache_control + ttl + session_id
    const mE = await startMock({ defaultScenario: 'normal' });
    const rtE = makeRuntime(mE.baseUrl, {
      params: { cache: { enabled: true, target_ttl: '1h', mode: 'explicit' } },
      sessionId: 'sess-test',
    });
    await rtE.generate(makeRequest());
    const bodyE = mE.requests[0]!.body;
    expect(bodyE.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' }); // 官方显式 TTL 参数
    expect(bodyE.session_id).toBe('sess-test');
    expect('cache' in bodyE).toBe(false);

    // prompt-cache：支持 prompt caching 但无显式 1h → 官方提示无伪造 ttl + session_id
    const mP = await startMock({ defaultScenario: 'normal' });
    const rtP = makeRuntime(mP.baseUrl, {
      params: { cache: { enabled: true, target_ttl: '1h', mode: 'prompt-cache' } },
      sessionId: 'sess-test',
    });
    await rtP.generate(makeRequest());
    expect(mP.requests[0]!.body.cache_control).toEqual({ type: 'ephemeral' }); // 无 ttl
    expect(mP.requests[0]!.body.session_id).toBe('sess-test');

    // implicit（缺省）：不发送 cache_control（隐式缓存自动生效），仅 sticky routing session_id
    const mI = await startMock({ defaultScenario: 'normal' });
    const rtI = makeRuntime(mI.baseUrl, {
      params: { cache: { enabled: true, target_ttl: '1h' } },
      sessionId: 'sess-test',
    });
    await rtI.generate(makeRequest());
    expect(mI.requests[0]!.body.cache_control).toBeUndefined(); // 不伪造 ttl / 不发 cache_control
    expect(mI.requests[0]!.body.session_id).toBe('sess-test');

    // unsupported：无任何缓存参数（无 cache_control、无 session_id）
    const mU = await startMock({ defaultScenario: 'normal' });
    const rtU = makeRuntime(mU.baseUrl, {
      params: { cache: { enabled: true, target_ttl: '1h', mode: 'unsupported' } },
      sessionId: 'sess-test',
    });
    await rtU.generate(makeRequest());
    expect(mU.requests[0]!.body.cache_control).toBeUndefined();
    expect(mU.requests[0]!.body.session_id).toBeUndefined();

    // 纯函数
    expect(buildCacheControl({ enabled: true, mode: 'explicit', target_ttl: '1h' })).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(buildCacheControl({ enabled: true, mode: 'prompt-cache' })).toEqual({ type: 'ephemeral' });
    expect(buildCacheControl({ enabled: true })).toBeUndefined(); // implicit 缺省
    expect(buildCacheControl({ enabled: true, mode: 'unsupported' })).toBeUndefined();
  });

  it('Cache-E5/6. session routing key：同会话同 key、跨会话不同、不暴露内部 conversation_id', async () => {
    // 纯函数：同会话稳定、跨会话不同、非内部 id 明文、<256 字符
    const kA = deriveSessionId('conv_01J');
    expect(deriveSessionId('conv_01J')).toBe(kA);
    expect(deriveSessionId('conv_02J')).not.toBe(kA);
    expect(kA).not.toContain('conv_01J');
    expect(kA.length).toBeLessThanOrEqual(64);

    // runtime：factory 从冻结 snapshot.conversation_id 派生 session_id
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = await createOpenRouterRuntimeFromSnapshot(
      {
        runtime_type: 'openrouter',
        model: 'fake-model',
        base_url: m.baseUrl,
        key_ref: 'openrouter:sk_ok',
        params: { cache: { enabled: true, target_ttl: '1h' } },
        conversation_id: 'conv_01J',
      },
      { resolveApiKey: async () => API_KEY, endpointPolicy: trustedEndpoint(m.baseUrl) },
    );
    await rt.stream(makeRequest({ conversationId: 'conv_01J', model: 'fake-model' }), { sink: new CaptureSink().sink });
    expect(m.requests[0]!.body.session_id).toBe(deriveSessionId('conv_01J'));

    const m2 = await startMock({ defaultScenario: 'normal' });
    const rt2 = await createOpenRouterRuntimeFromSnapshot(
      {
        runtime_type: 'openrouter',
        model: 'fake-model',
        base_url: m2.baseUrl,
        key_ref: 'openrouter:sk_ok',
        params: { cache: { enabled: true } },
        conversation_id: 'conv_02J',
      },
      { resolveApiKey: async () => API_KEY, endpointPolicy: trustedEndpoint(m2.baseUrl) },
    );
    await rt2.stream(makeRequest({ conversationId: 'conv_02J', model: 'fake-model' }), { sink: new CaptureSink().sink });
    expect(m2.requests[0]!.body.session_id).not.toBe(m.requests[0]!.body.session_id);
  });

  it('Cache-E7/8. cached_tokens：官方值解析 / 缺失 → null', () => {
    const withCached = normalizeOpenRouterUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    });
    expect(withCached.cacheReadTokens).toBe(4);
    expect(withCached.accuracy).toBe('official');
    const withoutCached = normalizeOpenRouterUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(withoutCached.cacheReadTokens).toBeNull();
  });

  it('Cache-E9. Response Cache 未启用：同会话 cache 启用两次均真实出站（绝不返回旧 assistant 响应）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl, {
      params: { cache: { enabled: true, target_ttl: '1h', mode: 'explicit' } },
      sessionId: 'sess-x',
    });
    const r1 = await rt.generate(makeRequest());
    const r2 = await rt.generate(makeRequest());
    expect(m.requests).toHaveLength(2); // 两次均真实 outbound，无 Response Cache 复用
    expect(r1.content).toBe('你好，我是 OpenRouter。');
    expect(r2.content).toBe('你好，我是 OpenRouter。');
    // 请求体仅含 Prompt Cache 官方参数，无 Response Cache 字段
    const body = m.requests[0]!.body;
    expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' }); // 仅 Prompt Cache 官方提示
    for (const key of ['response_cache', 'cache']) {
      expect(key in body).toBe(false);
    }
  });

  it('I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound', async () => {
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('should never be called');
    };

    // key_ref 缺失
    await expect(
      createOpenRouterRuntimeFromSnapshot(
        { runtime_type: 'openrouter', model: 'm', base_url: 'http://127.0.0.1:9', key_ref: null },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);

    // runtime_type 不匹配
    await expect(
      createOpenRouterRuntimeFromSnapshot(
        { runtime_type: 'glm', model: 'm', key_ref: 'openrouter:sk_x' },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable' });

    // resolveApiKey 失败（如已撤销 / 非法 ref）→ fail-closed，零 outbound
    await expect(
      createOpenRouterRuntimeFromSnapshot(
        { runtime_type: 'openrouter', model: 'm', key_ref: 'openrouter:sk_missing' },
        {
          resolveApiKey: async () => {
            throw new Error('revoked');
          },
          fetchImpl: spyFetch,
        },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);

    // 成功路径 → 可正常构造并走 fake
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = await createOpenRouterRuntimeFromSnapshot(
      { runtime_type: 'openrouter', model: 'fake-model', base_url: m.baseUrl, key_ref: 'openrouter:sk_ok' },
      { resolveApiKey: async () => API_KEY, endpointPolicy: trustedEndpoint(m.baseUrl) },
    );
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');
  });

  it('J. Registry 集成：createSnapshotRuntimeRegistry 注册 openrouter 后可解析', async () => {
    const secretStore = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
    const registry = createSnapshotRuntimeRegistry(secretStore, {
      resolveOpenRouterApiKey: async () => API_KEY,
      providerEndpointPolicy: trustedEndpoint('http://127.0.0.1'),
    });
    expect(registry.has('openrouter')).toBe(true);
    expect(registry.registered()).toEqual(['external', 'openai-compatible', 'openrouter']);

    const m = await startMock({ defaultScenario: 'normal' });
    const rt = await registry.get('openrouter', {
      runtime_type: 'openrouter',
      model: 'fake-model',
      base_url: m.baseUrl,
      key_ref: 'openrouter:sk_ok',
    });
    expect(rt.runtimeType).toBe('openrouter');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');

    // 不提供 resolver 的 registry → openrouter 未注册（fail-closed，provider_unconfigured）
    const bare = createSnapshotRuntimeRegistry(secretStore);
    expect(bare.has('openrouter')).toBe(false);
    await expect(bare.get('openrouter', { runtime_type: 'openrouter' })).rejects.toMatchObject({
      kind: 'runtime_unavailable',
      code: 'provider_unconfigured',
    });
  });

  it('K. Secret 不泄漏：错误体 / 错误消息不含 API Key（上游回显 Key 也被剥离）', async () => {
    // 上游把 Key 回显进错误消息 → sanitize 剥离（不泄漏进 StreamResult.error / ChatRuntimeError.message）
    const leakMsg = `upstream said your key ${API_KEY} is invalid`;
    const { sanitizeOpenRouterText } = await import('../src/runtime/openrouter/index.js');
    expect(sanitizeOpenRouterText(API_KEY, leakMsg)).not.toContain(API_KEY);
    expect(sanitizeOpenRouterText(API_KEY, leakMsg)).toContain('[REDACTED]');

    // 真实错误路径：错误信封 message 不包含 Key
    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const r = await rt401.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.message).not.toContain(API_KEY);
  });

  it('K2. 连接失败（网络不可达）→ StreamResult error（timeout），不盲重试', async () => {
    // 端口 1 不可达 → 连接拒绝
    const rt = makeRuntime('http://127.0.0.1:1/api/v1', { connectTimeoutMs: 1000 });
    const r = await rt.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.code).toBe('timeout');
  });
});
