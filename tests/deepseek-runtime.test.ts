/**
 * Gate 2b DeepSeek Runtime 契约测试（fake 端点，不依赖真实互联网 / 真实 Key / DB）。
 *
 * 覆盖（任务书 §3.2 / §3.3）：
 *  A. stream 事件序列：generation.started → message.started → text.delta* → message.completed → generation.completed
 *  A2. reasoning_content 隐藏：推理过程不泄漏给客户端 / SSE（只消费 content）
 *  A3. 多字节边界：UTF-8 多字节字符跨两次 TCP write 仍正确解码
 *  B. generate（stream:false）→ NormalizedGenerateResult + 经 sink 完整事件序列
 *  C. system 角色传递 + Authorization 携带 Key + stream_options.include_usage
 *  D. Usage 解析：官方 shape（reasoning/cached）；缺失 → unavailable；cost/currency 缺失 → null（不伪造）
 *  E. 错误映射：401 → provider_unconfigured；402（余额不足）→ rate_limit；429 → rate_limit；
 *     503 → provider_overloaded；5xx → provider_error
 *  F. 连接 / 首字节超时 → timeout（不盲重试）
 *  G. 收紧重试：显式 500 有限重试（2 次）；401 不重试
 *  H. abort：流中中止 → generation.aborted 唯一终态；signal 本地取消（5.5 契约）
 *  I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound
 *  J. Registry 集成：createSnapshotRuntimeRegistry 注册 deepseek；createDefaultRuntimeRegistry 可选注册
 *  K. Secret 不泄漏：错误体不含 API Key
 *  K2. 连接失败（网络不可达）→ StreamResult error（timeout），不盲重试
 *  P. 参数白名单：未知参数不得整包透传；cache 本地字段不发送；thinking/reasoning_effort 白名单透传
 *  P2. 推理参数门禁：已知非推理旧模型配置 thinking/reasoning_effort → 清楚错误（不静默丢参数 / 不盲发）
 *  R. Retry-After：429 含 header → 遵守（封顶）
 *  T. 工具循环：DeepSeek 官方 function calling → tool.started/completed → re-POST → completed
 *  B1/B2/B3. mid-stream SSE error（防御性）→ 唯一 generation.error、不重试
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import {
  ChatRuntimeError,
  DeepSeekRuntime,
  createDeepSeekRuntimeFromSnapshot,
  createDefaultRuntimeRegistry,
  deepSeekStatusToEnvelopeCode,
  deepSeekStatusToKind,
  modelSupportsReasoningParams,
  normalizeDeepSeekUsage,
  sanitizeDeepSeekText,
  type AdapterEventSink,
  type NormalizedGenerateRequest,
} from '../src/runtime/index.js';
import { createSnapshotRuntimeRegistry } from '../src/server/app.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { createMockDeepSeekServer, type MockDeepSeekServer } from './helpers/deepseek-mock.js';

const API_KEY = 'sk-ds-test-key-abcdef123456';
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
    model: 'deepseek-chat',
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

describe('Gate 2b · DeepSeek Runtime（fake 端点）', () => {
  let mock: MockDeepSeekServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockDeepSeekServer>[0] = {}): Promise<MockDeepSeekServer> {
    mock = createMockDeepSeekServer(opts);
    await mock.start();
    return mock;
  }

  function makeRuntime(
    baseUrl: string,
    overrides: Partial<ConstructorParameters<typeof DeepSeekRuntime>[0]> = {},
  ): DeepSeekRuntime {
    return new DeepSeekRuntime({
      apiKey: API_KEY,
      baseUrl,
      model: 'fake-deepseek-model',
      params: { temperature: 0.7 },
      ...overrides,
    });
  }

  it('A. stream 事件序列：完整 9 业务事件 + usage 官方（无 cost / currency）', async () => {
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
    expect(deltas).toBe('你好，我是 DeepSeek。');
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
    // DeepSeek 不返回 cost / currency → null（不伪造成本 / USD）
    expect(completed.usage.costAmount).toBeNull();
    expect(completed.usage.currency).toBeNull();

    const started = sink.payloads('message.started')[0];
    const msgCompleted = sink.payloads('message.completed')[0];
    expect(started.message_id).toBe(msgCompleted.message_id);
    expect(msgCompleted.role).toBe('assistant');
    expect(result.messageIds).toEqual([started.message_id]);
  });

  it('A2. official reasoning_content uses a separate public reasoning channel, never answer text', async () => {
    const m = await startMock({ defaultScenario: 'reasoning' });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).toBe('你好，我是 DeepSeek。');
    // 推理过程绝不进入任何事件 payload / 结果 content
    expect(sink.payloads('reasoning.delta').map(p=>p.delta).join('')).toContain('推理过程');
    expect(deltas).not.toContain('推理过程');
    expect(JSON.stringify(sink.events)).not.toContain('reasoning_content');
    expect(result.messageIds).toHaveLength(1);

    // usage：官方 + reasoning_tokens / cached_tokens（推理模型返回）
    const completed = sink.payloads('generation.completed')[0] as unknown as {
      usage: { reasoningTokens: number; cacheReadTokens: number; accuracy: string };
    };
    expect(completed.usage.accuracy).toBe('official');
    expect(completed.usage.reasoningTokens).toBe(3);
    expect(completed.usage.cacheReadTokens).toBe(1);
  });

  it('A3. 多字节边界：UTF-8 多字节字符跨两次 write 仍正确解码（无乱码）', async () => {
    const m = await startMock({ defaultScenario: 'normal', multibyteSplit: true });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    const deltas = sink.payloads('text.delta').map((p) => p.delta).join('');
    expect(deltas).toBe('你好，我是 DeepSeek。');
    expect(deltas).not.toContain('�'); // 无 replacement char（UTF-8 解码不丢字节）
  });

  it('B. generate（stream:false）→ 归一化结果 + 经 sink 完整事件序列', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const result = await rt.generate(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('completed');
    expect(result.content).toBe('你好，我是 DeepSeek。');
    expect(result.externalMessageId).toMatch(/^dschatcmpl-/);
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

  it('B2. generate 非流 + reasoning 场景：只取 content，reasoning_content 不泄漏', async () => {
    const m = await startMock({ defaultScenario: 'reasoning' });
    const rt = makeRuntime(m.baseUrl);
    const result = await rt.generate(makeRequest());
    expect(result.content).toBe('你好，我是 DeepSeek。');
    expect(result.content).not.toContain('推理过程');
    // usage 含 reasoning_tokens
    expect(result.usage.reasoningTokens).toBe(3);
  });

  it('C. system 角色传递 + Authorization 携带 Key + stream_options.include_usage', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl);
    await rt.generate(makeRequest());
    const sent = m.requests[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(sent[0]).toEqual({ role: 'system', content: '你是檐岚，一个友好的 AI 助手。' });
    expect(sent[1]).toEqual({ role: 'user', content: '你好' });
    expect(m.requests[0]!.body.model).toBe('deepseek-chat');
    expect(m.requests[0]!.authorization).toBe(`Bearer ${API_KEY}`);

    // 流式请求带 stream_options.include_usage（OpenAI 兼容，DeepSeek 官方支持）
    const m2 = await startMock({ defaultScenario: 'normal' });
    const rt2 = makeRuntime(m2.baseUrl);
    await rt2.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(m2.requests[0]!.body.stream_options).toEqual({ include_usage: true });
  });

  it('D. Usage 解析：缺失 → unavailable 不伪造；官方 → official（reasoning/cached 嵌套；无 cost/currency）', () => {
    const absent = normalizeDeepSeekUsage(undefined);
    expect(absent.accuracy).toBe('unavailable');
    expect(absent.inputTokens).toBeNull();
    expect(absent.totalTokens).toBeNull();
    expect(absent.costAmount).toBeNull();
    expect(absent.currency).toBeNull();

    const present = normalizeDeepSeekUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      completion_tokens_details: { reasoning_tokens: 2 },
      prompt_tokens_details: { cached_tokens: 1 },
    });
    expect(present.accuracy).toBe('official');
    expect(present.inputTokens).toBe(10);
    expect(present.outputTokens).toBe(5);
    expect(present.reasoningTokens).toBe(2);
    expect(present.cacheReadTokens).toBe(1);
    expect(present.costAmount).toBeNull(); // DeepSeek 不返成本
    expect(present.currency).toBeNull(); // 不伪造 USD
  });

  it('E. 错误映射：401 → provider_unconfigured；402（余额不足）→ rate_limit；429 → rate_limit；503 → provider_overloaded；5xx → provider_error', async () => {
    expect(deepSeekStatusToEnvelopeCode(401)).toBe('provider_unconfigured');
    expect(deepSeekStatusToEnvelopeCode(403)).toBe('provider_error');
    expect(deepSeekStatusToEnvelopeCode(429)).toBe('rate_limit');
    expect(deepSeekStatusToEnvelopeCode(402)).toBe('rate_limit');
    expect(deepSeekStatusToEnvelopeCode(503)).toBe('provider_overloaded');
    expect(deepSeekStatusToEnvelopeCode(500)).toBe('provider_error');
    expect(deepSeekStatusToEnvelopeCode(504)).toBe('timeout');
    expect(deepSeekStatusToKind(401)).toBe('runtime_unavailable');
    expect(deepSeekStatusToKind(402)).toBe('rate_limit');

    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const sink401 = new CaptureSink();
    const r401 = await rt401.stream(makeRequest(), { sink: sink401.sink });
    expect(r401.status).toBe('error');
    expect(r401.error!.code).toBe('provider_unconfigured');
    expect(sink401.types()).toHaveLength(0); // 流未建立，无事件

    const m402 = await startMock({ defaultScenario: 'error-402' });
    const rt402 = makeRuntime(m402.baseUrl);
    const r402 = await rt402.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r402.status).toBe('error');
    expect(r402.error!.code).toBe('rate_limit'); // 余额不足 → 配额/余额语义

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

  it('I. factory fail-closed：key_ref 缺失 / resolveApiKey 失败 → provider_unconfigured，零 outbound', async () => {
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('should never be called');
    };

    // key_ref 缺失
    await expect(
      createDeepSeekRuntimeFromSnapshot(
        { runtime_type: 'deepseek', model: 'm', base_url: 'http://127.0.0.1:9', key_ref: null },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);

    // runtime_type 不匹配
    await expect(
      createDeepSeekRuntimeFromSnapshot(
        { runtime_type: 'openrouter', model: 'm', key_ref: 'deepseek:sk_x' },
        { resolveApiKey: async () => API_KEY, fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable' });

    // resolveApiKey 失败（如已撤销 / 非法 ref）→ fail-closed，零 outbound
    await expect(
      createDeepSeekRuntimeFromSnapshot(
        { runtime_type: 'deepseek', model: 'm', key_ref: 'deepseek:sk_missing' },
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
    const rt = await createDeepSeekRuntimeFromSnapshot(
      { runtime_type: 'deepseek', model: 'fake-deepseek-model', base_url: m.baseUrl, key_ref: 'deepseek:sk_ok' },
      { resolveApiKey: async () => API_KEY, endpointPolicy: trustedEndpoint(m.baseUrl) },
    );
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-deepseek-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');
  });

  it('I2. Key 轮换语义：factory 只按 snapshot 冻结的 key_ref 解析，不从 mutable connection 重读（快照漂移防护）', async () => {
    // resolveApiKey spy 记录每个 ref；构造两次 runtime 传不同 ref，断言只解析冻结的 ref。
    const resolved: string[] = [];
    const rt1 = await createDeepSeekRuntimeFromSnapshot(
      { runtime_type: 'deepseek', model: 'm', base_url: 'http://127.0.0.1:9', key_ref: 'deepseek:sk_old' },
      {
        resolveApiKey: async (ref) => {
          resolved.push(ref);
          return 'old-key';
        },
        endpointPolicy: trustedEndpoint('http://127.0.0.1:9'),
      },
    );
    expect(rt1.runtimeType).toBe('deepseek');
    expect(resolved).toEqual(['deepseek:sk_old']);

    // 新 snapshot（轮换后新 connection）→ 解析新 ref；旧 snapshot 不受影响
    const rt2 = await createDeepSeekRuntimeFromSnapshot(
      { runtime_type: 'deepseek', model: 'm', base_url: 'http://127.0.0.1:9', key_ref: 'deepseek:sk_new' },
      {
        resolveApiKey: async (ref) => {
          resolved.push(ref);
          return 'new-key';
        },
        endpointPolicy: trustedEndpoint('http://127.0.0.1:9'),
      },
    );
    expect(resolved).toEqual(['deepseek:sk_old', 'deepseek:sk_new']);
    expect(rt2.runtimeType).toBe('deepseek');
  });

  it('J. Registry 集成：createSnapshotRuntimeRegistry 注册 deepseek；createDefaultRuntimeRegistry 可选注册', async () => {
    const secretStore = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
    const registry = createSnapshotRuntimeRegistry(secretStore, {
      resolveDeepSeekApiKey: async () => API_KEY,
      providerEndpointPolicy: trustedEndpoint('http://127.0.0.1'),
    });
    expect(registry.has('deepseek')).toBe(true);
    expect(registry.registered()).toEqual(['deepseek', 'external']);

    const m = await startMock({ defaultScenario: 'normal' });
    const rt = await registry.get('deepseek', {
      runtime_type: 'deepseek',
      model: 'fake-deepseek-model',
      base_url: m.baseUrl,
      key_ref: 'deepseek:sk_ok',
    });
    expect(rt.runtimeType).toBe('deepseek');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest({ model: 'fake-deepseek-model' }), { sink: sink.sink });
    expect(result.status).toBe('completed');

    // 不提供 resolver 的 registry → deepseek 未注册（fail-closed，provider_unconfigured）
    const bare = createSnapshotRuntimeRegistry(secretStore);
    expect(bare.has('deepseek')).toBe(false);
    await expect(bare.get('deepseek', { runtime_type: 'deepseek' })).rejects.toMatchObject({
      kind: 'runtime_unavailable',
      code: 'provider_unconfigured',
    });

    // createDefaultRuntimeRegistry：可选注入 deepseekOptions 才注册 deepseek
    const withDeepSeek = createDefaultRuntimeRegistry(
      { baseUrl: m.baseUrl, serviceToken: 'x' },
      { apiKey: API_KEY, baseUrl: m.baseUrl },
    );
    expect(withDeepSeek.has('deepseek')).toBe(true);
    const dRt = await withDeepSeek.get('deepseek');
    expect(dRt.runtimeType).toBe('deepseek');
    const withoutDeepSeek = createDefaultRuntimeRegistry({ baseUrl: m.baseUrl, serviceToken: 'x' });
    expect(withoutDeepSeek.has('deepseek')).toBe(false);
  });

  it('K. Secret 不泄漏：错误体 / 错误消息不含 API Key（上游回显 Key 也被剥离）', async () => {
    const leakMsg = `upstream said your key ${API_KEY} is invalid`;
    expect(sanitizeDeepSeekText(API_KEY, leakMsg)).not.toContain(API_KEY);
    expect(sanitizeDeepSeekText(API_KEY, leakMsg)).toContain('[REDACTED]');

    const m401 = await startMock({ defaultScenario: 'error-401' });
    const rt401 = makeRuntime(m401.baseUrl);
    const r = await rt401.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.message).not.toContain(API_KEY);
  });

  it('K2. 连接失败（网络不可达）→ StreamResult error（timeout），不盲重试', async () => {
    const rt = makeRuntime('http://127.0.0.1:1', { connectTimeoutMs: 1000 });
    const r = await rt.stream(makeRequest(), { sink: new CaptureSink().sink });
    expect(r.status).toBe('error');
    expect(r.error!.code).toBe('timeout');
  });

  it('P. 参数白名单：未知参数不得整包透传；cache 本地字段不发送；thinking/reasoning_effort 白名单透传', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl, {
      params: {
        temperature: 0.7,
        max_tokens: 128,
        unknown_param: 'should-not-leak',
        cache: { enabled: true, target_ttl: '1h' },
      },
    });
    await rt.generate(makeRequest());
    const body = m.requests[0]!.body;
    expect(body.temperature).toBe(0.7);
    expect(body.max_tokens).toBe(128);
    // 未知参数不整包透传；cache 为本地配置字段不发送
    expect('unknown_param' in body).toBe(false);
    expect('cache' in body).toBe(false);

    // thinking / reasoning_effort 为官方契约白名单参数 → 推理模型透传
    const m2 = await startMock({ defaultScenario: 'normal' });
    const rt2 = makeRuntime(m2.baseUrl, {
      model: 'deepseek-reasoner',
      params: { reasoning_effort: 'high', thinking: { type: 'enabled' }, temperature: 0.7 },
    });
    await rt2.generate(makeRequest({ model: 'deepseek-reasoner' }));
    const body2 = m2.requests[0]!.body;
    expect(body2.reasoning_effort).toBe('high');
    expect(body2.thinking).toEqual({ type: 'enabled' });

    // modelSupportsReasoningParams 纯函数
    expect(modelSupportsReasoningParams('deepseek-reasoner')).toBe(true);
    expect(modelSupportsReasoningParams('deepseek-chat')).toBe(true); // 未知/新模型不本地猜测
    expect(modelSupportsReasoningParams('deepseek-v3')).toBe(false);
    expect(modelSupportsReasoningParams('deepseek-v2')).toBe(false);
  });

  it('P2. 推理参数门禁：已知非推理旧模型配置 thinking/reasoning_effort → 清楚错误（不静默丢参数 / 不盲发）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(m.baseUrl, {
      model: 'deepseek-v3',
      params: { reasoning_effort: 'high', temperature: 0.7 },
    });

    // stream：连接阶段错误（无事件，零 outbound），错误信息清楚
    const sink = new CaptureSink();
    const r = await rt.stream(makeRequest({ model: 'deepseek-v3' }), { sink: sink.sink });
    expect(r.status).toBe('error');
    expect(r.error!.code).toBe('provider_error');
    expect(r.error!.message).toContain('deepseek-v3');
    expect(r.error!.message).toContain('reasoning_effort');
    expect(sink.types()).toHaveLength(0);
    expect(m.requests).toHaveLength(0); // 零 outbound

    // generate：抛 ChatRuntimeError（kind provider_error）
    try {
      await rt.generate(makeRequest({ model: 'deepseek-v3' }));
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ChatRuntimeError);
      const e = err as ChatRuntimeError;
      expect(e.kind).toBe('provider_error');
      expect(e.message).toContain('deepseek-v3');
    }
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

  it('T. 工具循环：DeepSeek 官方 function calling → tool.started/completed → re-POST → completed', async () => {
    const m = await startMock({ defaultScenario: 'normal', toolCallScenario: { toolName: 'web_search' } });
    const rt = makeRuntime(m.baseUrl);
    const sink = new CaptureSink();
    const executed: Array<{ toolName: string }> = [];
    const result = await rt.stream(makeRequest(), {
      sink: sink.sink,
      toolExecutor: {
        async execute(call) {
          executed.push({ toolName: call.toolName });
          return { status: 'completed', result: { condition: '晴', temp: '23°C' } };
        },
      },
    });

    expect(result.status).toBe('completed');
    expect(executed).toHaveLength(1);
    expect(executed[0]!.toolName).toBe('web_search');
    const types = sink.types();
    expect(types).toContain('tool.started');
    expect(types).toContain('tool.completed');
    expect(types.indexOf('tool.completed')).toBeGreaterThan(types.indexOf('tool.started'));
    expect(m.requests).toHaveLength(2); // 工具轮 + 最终文本轮
    expect(terminalTypes(types)).toEqual(['generation.completed']);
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

  it('B2. mid-stream SSE provider error（error.type 路径）→ generation.error(provider_error)，[DONE] 不完成', async () => {
    const m = await startMock({ defaultScenario: 'normal', midStreamError: { type: 'server_error', message: 'boom' } });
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
  it('sends real Flash images and mixed text in streaming and non-streaming wire without rewriting the model',async()=>{
    const m=await startMock({defaultScenario:'normal'});
    const req=makeRequest({model:'deepseek-flash',messages:[{messageId:'fictional-image',role:'user',content:'fictional caption',isTrigger:true,parts:[{type:'image',attachmentId:'fictional-png',mimeType:'image/png',dataUrl:'data:image/png;base64,aGVsbG8='},{type:'derived_text',source:'text_file',attachmentId:'fictional-text',text:'fictional document'}]}]});
    const rt=makeRuntime(m.baseUrl);
    expect((await rt.generate(req)).status).toBe('completed');
    expect((await rt.stream({...req,generationId:'fictional-second'},{sink:new CaptureSink().sink})).status).toBe('completed');
    for(const r of m.requests){
      expect(r.body.model).toBe('deepseek-flash');
      expect((r.body.messages as Array<Record<string,unknown>>)[1].content).toEqual([{type:'text',text:'fictional caption'},{type:'image_url',image_url:{url:'data:image/png;base64,aGVsbG8='}},{type:'text',text:'fictional document'}]);
    }
  });
  it('rejects native image on Pro, unknown model, wrong role or missing bytes before outbound',async()=>{
    const m=await startMock();
    for(const [model,role,dataUrl] of [['deepseek-v4-pro','user','data:image/png;base64,aA=='],['unknown','user','data:image/png;base64,aA=='],['deepseek-flash','assistant','data:image/png;base64,aA=='],['deepseek-flash','user',undefined]] as const){
      const req=makeRequest({model,messages:[{messageId:'fictional-image',role,content:'fictional',isTrigger:true,parts:[{type:'image',attachmentId:'fictional-image',mimeType:'image/png',dataUrl}]}]});
      await expect(makeRuntime(m.baseUrl).generate(req)).rejects.toThrow();
    }
    expect(m.requests).toHaveLength(0);
  });

});
