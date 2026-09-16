/**
 * 5.9 GLM Runtime 契约测试（fake 端点，不依赖真实互联网 / 真实 Key / DB）。
 *
 * 覆盖（顺序书 §5.9 验收）：
 *  A. stream 事件序列：generation.started → message.started → text.delta* → message.completed → generation.completed
 *  B. generate（stream:false）→ NormalizedGenerateResult + 经 sink 完整事件序列
 *  C. system 角色传递（第三关 §6.8 ⑦）+ Authorization 携带 Key
 *  D. Usage 解析：prompt/completion/total 官方；cost/currency 缺失 → null（**不伪造成本**）；缺失 → unavailable
 *  E. 错误映射：401 → provider_unconfigured；429 → rate_limit；503 → provider_overloaded；5xx → provider_error
 *  F. 连接 / 首字节超时 → timeout（不盲重试）
 *  G. 收紧重试：显式 500 有限重试（2 次）；401 不重试
 *  H. abort：流中中止 → generation.aborted 唯一终态；signal 本地取消（5.5 契约）
 *  S. GLM 特有：finish_reason='sensitive'（内容安全拦截）→ provider_error 终态、部分 delta 保留、无 completed
 *  B1/B2/B3. mid-stream SSE error（防御性）→ 唯一 generation.error、不重试
 *  R. Retry-After：429 含 header → 遵守（封顶）；否则 exponential backoff
 *  P. params.cache 本地配置字段不发送；无 cache_control / session_id（GLM 无 OpenRouter 缓存参数）
 *  I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound
 *  J. Registry 集成：createSnapshotRuntimeRegistry 注册 glm 后可解析
 *  K. Secret 不泄漏：错误体不含 API Key
 *  K2. 连接失败（网络不可达）→ StreamResult error（timeout），不盲重试
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import {
  ChatRuntimeError,
  GlmRuntime,
  createGlmRuntimeFromSnapshot,
  glmStatusToEnvelopeCode,
  glmStatusToKind,
  normalizeGlmUsage,
  sanitizeGlmText,
  type AdapterEventSink,
  type NormalizedGenerateRequest,
} from '../src/runtime/index.js';
import { createSnapshotRuntimeRegistry } from '../src/server/app.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { createMockGlmServer, type MockGlmServer } from './helpers/glm-mock.js';

const API_KEY = 'sk-glm-test-key-abcdef123456';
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
    model: 'glm-4-plus',
    systemPrompt: '你是檐岚，一个友好的 AI 助手。',
    messages: [{ messageId: 'msg_01J_input', role: 'user', content: '你好', isTrigger: true }],
    params: { temperature: 0.7 },
    ...overrides,
  };
}

/** 事件捕获 sink（同 openrouter-runtime.test.ts 模式）。 */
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

describe('5.9 · GLM Runtime（fake 端点）', () => {
  let mock: MockGlmServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockGlmServer>[0] = {}): Promise<MockGlmServer> {
    mock = createMockGlmServer(opts);
    await mock.start();
    return mock;
  }

  function makeRuntime(
    baseUrl: string,
    overrides: Partial<ConstructorParameters<typeof GlmRuntime>[0]> = {},
  ): GlmRuntime {
    return new GlmRuntime({
      apiKey: API_KEY,
      baseUrl,
      model: 'fake-glm-model',
      params: { temperature: 0.7 },
      ...overrides,
    });
  }

  it('A. stream 事件序列：完整 9 业务事件 + usage 官方（无 cost）', async () => {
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
    expect(deltas).toBe('你好，我是 GLM。');
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);

    const completed = sink.payloads('generation.completed')[0] as unknown as {
      usage: {
        accuracy: string;
        inputTokens: number;
        totalTokens: number;
        costAmount: number | null;
        currency: string | null;
      };
    };
    expect(completed.usage.accuracy).toBe('official');
    expect(completed.usage.inputTokens).toBe(25);
    expect(completed.usage.totalTokens).toBe(32);
    // GLM 不返回 cost / currency → null（不伪造成本 / USD）
    expect(completed.usage.costAmount).toBeNull();
    expect(completed.usage.currency).toBeNull();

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
    expect(result.content).toBe('你好，我是 GLM。');
    expect(result.externalMessageId).toMatch(/^glmcmpl-/);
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

  it('C. system 角色传递：system prompt 进入 messages[0]，紧随其后用户消息；Authorization 携带 Key', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    await rt.generate(makeRequest());
    const sent = m.requests[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(sent[0]).toEqual({ role: 'system', content: '你是檐岚，一个友好的 AI 助手。' });
    expect(sent[1]).toEqual({ role: 'user', content: '你好' });
    // model 来自请求
    expect(m.requests[0]!.body.model).toBe('glm-4-plus');
    // Authorization 携带 Key
    expect(m.requests[0]!.authorization).toBe(`Bearer ${API_KEY}`);
    // GLM 原生流式（无 stream_options，GLM 对未知参数校验严格）
    expect(m.requests[0]!.body.stream_options).toBeUndefined();
  });

  it('D. Usage 解析：缺失 → unavailable 不伪造；官方 → official（cost/currency 不伪造成本）', () => {
    const absent = normalizeGlmUsage(undefined);
    expect(absent.accuracy).toBe('unavailable');
    expect(absent.inputTokens).toBeNull();
    expect(absent.totalTokens).toBeNull();
    expect(absent.costAmount).toBeNull();
    expect(absent.currency).toBeNull();

    // GLM 官方 shape：仅 token 计数（无 cost / currency）
    const present = normalizeGlmUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(present.accuracy).toBe('official');
    expect(present.inputTokens).toBe(10);
    expect(present.outputTokens).toBe(5);
    expect(present.reasoningTokens).toBeNull();
    expect(present.cacheReadTokens).toBeNull();
    expect(present.costAmount).toBeNull(); // GLM 不返成本
    expect(present.currency).toBeNull(); // 不伪造 USD
  });

  it('E. 错误映射：401 → provider_unconfigured；429 → rate_limit；503 → provider_overloaded；5xx → provider_error', async () => {
    expect(glmStatusToEnvelopeCode(401)).toBe('provider_unconfigured');
    expect(glmStatusToEnvelopeCode(403)).toBe('provider_error');
    expect(glmStatusToEnvelopeCode(429)).toBe('rate_limit');
    expect(glmStatusToEnvelopeCode(503)).toBe('provider_overloaded');
    expect(glmStatusToEnvelopeCode(500)).toBe('provider_error');
    expect(glmStatusToEnvelopeCode(504)).toBe('timeout');
    expect(glmStatusToKind(401)).toBe('runtime_unavailable');

    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const sink401 = new CaptureSink();
    const r401 = await rt401.stream(makeRequest(), { sink: sink401.sink });
    expect(r401.status).toBe('error');
    expect(r401.error!.code).toBe('provider_unconfigured');
    expect(sink401.types()).toHaveLength(0); // 流未建立，无事件

    const m429 = await startMock({ defaultScenario: 'error-429' });
    const rt429 = makeRuntime(m429.baseUrl);
    const r429 = await rt429.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r429.status).toBe('error');
    expect(r429.error!.code).toBe('rate_limit');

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
    const m = await startMock({ defaultScenario: 'normal', errorCount: 2 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const r = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(r.status).toBe('completed');
    expect(m.requests).toHaveLength(3); // 初始 + 2 次重试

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

  it('S. GLM 特有：finish_reason=sensitive（内容安全拦截）→ generation.error(provider_error)；部分 delta 保留；无 completed', async () => {
    const m = await startMock({ defaultScenario: 'sensitive', chunkDelayMs: 5 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    expect(sink.types()).not.toContain('message.completed');

    // 已产出的 delta 保留（首段内容 = 完整输出的真前缀）
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).not.toBe('');
    expect('你好，我是 GLM。'.startsWith(deltas)).toBe(true);
    expect(deltas).not.toBe('你好，我是 GLM。');
    expect(m.requests).toHaveLength(1); // 不自动重试
  });

  it('B1. mid-stream SSE error 429 → generation.error(rate_limit)；部分内容保留；不重试', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { code: 429, message: 'rate limited' }, chunkDelayMs: 5 });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('rate_limit');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).not.toBe('');
    expect(m.requests).toHaveLength(1);
  });

  it('B2. mid-stream SSE provider error（error_type 路径）→ generation.error(provider_error)，[DONE] 不完成', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { errorType: 'internal_error', message: 'boom' } });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(sink.types()).not.toContain('generation.completed');
    expect(result.error!.message).not.toContain(API_KEY);
    expect(m.requests).toHaveLength(1);
  });

  it('B3. mid-stream SSE provider error（HTTP 500 code 路径）→ generation.error(provider_error)', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { code: 500, message: 'internal' } });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(terminalTypes(sink.types())).toEqual(['generation.error']);
    expect(m.requests).toHaveLength(1);
  });

  it('R. Retry-After：429 含 header → 遵守（封顶）；否则 exponential backoff', async () => {
    // 429 带 Retry-After: 0 → 立即重试成功（2 次请求，验证 header 被遵守而非 exponential 基时）
    const m429 = await startMock({ defaultScenario: 'normal', errorCount429: 1, retryAfterSeconds: 0 });
    const rt429 = makeRuntime(m429.baseUrl, { retry: { maxRetries: 1, baseDelayMs: 5000, maxDelayMs: 5000 } });
    const sink429 = new CaptureSink();
    const r429 = await rt429.stream(makeRequest(), { sink: sink429.sink });
    expect(r429.status).toBe('completed');
    expect(m429.requests).toHaveLength(2); // 429(R-A:0) → 立即重试 → 成功
  });

  it('A1. Review A：429+code=1113（账户欠费）→ fail fast：1 次 outbound、无 retry、rate_limit、Secret 不泄漏', async () => {
    // 智谱官方：1113 + HTTP 429 = 账户欠费，确定性错误不得因 HTTP status 被误 retry。
    const m = await startMock({ defaultScenario: 'error-429' });
    const rt = makeRuntime(m.baseUrl, { retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 1000 } });
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('rate_limit');
    expect(result.error!.message).not.toContain(API_KEY); // Secret 不泄漏
    expect(m.requests).toHaveLength(1); // fail fast，outbound count=1，无 retry
    expect(sink.types()).toHaveLength(0); // 流未建立，无事件

    // generate() 同样 fail fast：1 次 outbound，抛 ChatRuntimeError kind=rate_limit
    const m2 = await startMock({ defaultScenario: 'error-429' });
    const rt2 = makeRuntime(m2.baseUrl, { retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 1000 } });
    try {
      await rt2.generate(makeRequest());
      expect.fail('should throw');
    } catch (err) {
      const e = err as ChatRuntimeError;
      expect(e.kind).toBe('rate_limit');
      expect(e.message).not.toContain(API_KEY);
    }
    expect(m2.requests).toHaveLength(1);
  });

  it('A2. Review A：transient 429（无确定性 business code）→ 仍按现有策略重试（指数退避）', async () => {
    // 真正 transient rate-limit：errorCount429 前 2 次返回 429（无 business code）→ 按退避重试后成功。
    const m = await startMock({ defaultScenario: 'normal', errorCount429: 2 });
    const rt = makeRuntime(m.baseUrl, { retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 } });
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(result.status).toBe('completed');
    expect(m.requests).toHaveLength(3); // 初始 + 2 次 transient 429 重试
  });

  it('A3. Review A：确定性 business code（500+1301 内容安全）→ 同样 fail fast，不因 HTTP status 被误 retry', async () => {
    const m = await startMock({ defaultScenario: 'error-500-1301' });
    const rt = makeRuntime(m.baseUrl, { retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 1000 } });
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.error!.code).toBe('provider_error');
    expect(result.error!.message).not.toContain(API_KEY);
    expect(m.requests).toHaveLength(1); // 确定性 5xx → fail fast，无 retry
  });

  it('P. params.cache 本地配置字段不发送；无 cache_control / session_id（GLM 无 OpenRouter 缓存参数）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl, { params: { temperature: 0.7, cache: { enabled: true, target_ttl: '1h' } } });
    await rt.generate(makeRequest());
    const body = m.requests[0]!.body;
    // `cache` 是本地配置字段（snapshot 冻结 / retry 复用），GLM 无 cache_control 参数 → 不发送
    expect('cache' in body).toBe(false);
    expect(body.cache_control).toBeUndefined();
    expect(body.session_id).toBeUndefined();
    expect(body.temperature).toBe(0.7); // 普通参数透传
  });

  it('I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound', async () => {
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('should never be called');
    };

    // key_ref 缺失
    await expect(
      createGlmRuntimeFromSnapshot(
        { runtime_type: 'glm', model: 'm', base_url: 'http://127.0.0.1:9', key_ref: null },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);

    // runtime_type 不匹配
    await expect(
      createGlmRuntimeFromSnapshot(
        { runtime_type: 'openrouter', model: 'm', key_ref: 'glm:sk_x' },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable' });

    // resolveApiKey 失败（如已撤销 / 非法 ref）→ fail-closed，零 outbound
    await expect(
      createGlmRuntimeFromSnapshot(
        { runtime_type: 'glm', model: 'm', key_ref: 'glm:sk_missing' },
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
    const rt = await createGlmRuntimeFromSnapshot(
      { runtime_type: 'glm', model: 'fake-glm-model', base_url: m.baseUrl, key_ref: 'glm:sk_ok' },
      { resolveApiKey: async () => API_KEY, endpointPolicy: trustedEndpoint(m.baseUrl) },
    );
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-glm-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');
  });

  it('J. Registry 集成：createSnapshotRuntimeRegistry 注册 glm 后可解析；未提供 resolver fail-closed', async () => {
    const secretStore = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
    const registry = createSnapshotRuntimeRegistry(secretStore, {
      resolveGlmApiKey: async () => API_KEY,
      providerEndpointPolicy: trustedEndpoint('http://127.0.0.1'),
    });
    expect(registry.has('glm')).toBe(true);
    expect(registry.registered()).toEqual(['external', 'glm']);

    const m = await startMock({ defaultScenario: 'normal' });
    const rt = await registry.get('glm', {
      runtime_type: 'glm',
      model: 'fake-glm-model',
      base_url: m.baseUrl,
      key_ref: 'glm:sk_ok',
    });
    expect(rt.runtimeType).toBe('glm');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-glm-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');

    // 不提供 resolver 的 registry → glm 未注册（fail-closed，provider_unconfigured）
    const bare = createSnapshotRuntimeRegistry(secretStore);
    expect(bare.has('glm')).toBe(false);
    await expect(bare.get('glm', { runtime_type: 'glm' })).rejects.toMatchObject({
      kind: 'runtime_unavailable',
      code: 'provider_unconfigured',
    });
  });

  it('K. Secret 不泄漏：错误体 / 错误消息不含 API Key（上游回显 Key 也被剥离）', async () => {
    const leakMsg = `upstream said your key ${API_KEY} is invalid`;
    expect(sanitizeGlmText(API_KEY, leakMsg)).not.toContain(API_KEY);
    expect(sanitizeGlmText(API_KEY, leakMsg)).toContain('[REDACTED]');

    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const r = await rt401.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.message).not.toContain(API_KEY);
  });

  it('K2. 连接失败（网络不可达）→ StreamResult error（timeout），不盲重试', async () => {
    const rt = makeRuntime('http://127.0.0.1:1/api/paas/v4', { connectTimeoutMs: 1000 });
    const r = await rt.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.code).toBe('timeout');
  });
});
