/**
 * 5.0 Chat Runtime 抽象 + RuntimeRegistry + ExternalRuntimeChatRuntime 专项测试。
 *
 * 覆盖（第五关顺序书 §5.0）：
 *  A. ChatRuntime 接口契约：runtimeType / status / usage / generate 归一化
 *  B. adapter-as-runtime 契约（复用 4.9 Mock）：普通文本流事件序列不回归
 *  C. adapter-as-runtime tool loop：tool.call → tool-results 闭环不回归
 *  D. stream 连接阶段失败 → StreamResult{status:'error'}（不抛）；generate 抛 ChatRuntimeError
 *  E. abort：流中中止 → generation.aborted 唯一终态；幂等
 *  F. RuntimeRegistry：注册/解析/未注册（openrouter / glm）明确错误
 *  G. createDefaultRuntimeRegistry：external 预注册可用；fake runtime 可注入
 *  H. error 映射：各稳定 code 归一化正确 + Secret 不泄漏
 *  I.  factory fail-closed：auth_token_ref 缺失 → provider_unconfigured，无网络请求
 *  I2. factory fail-closed：SecretStore 解析失败 → provider_unconfigured，无网络请求
 *  I3. factory 解析成功（secret 存在）→ 走 Mock；baseUrl 缺省仍 fail-closed
 *  I4. 显式 fake credential 注入仍可走 Mock（fake 仅限 test/mock 显式，不作生产默认）
 *
 * 测试纯本地（Mock HTTP server on 127.0.0.1:0），不依赖真实互联网 / 真实 Provider / DB。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEventPayloadMap, ChatEventType } from '../src/events/types.js';
import {
  createMockExternalRuntime,
  type MockExternalRuntimeServer,
} from '../src/external/index.js';
import {
  ChatRuntimeError,
  type ChatRuntimeErrorKind,
  ExternalRuntimeChatRuntime,
  FAKE_EXTERNAL_SERVICE_TOKEN,
  RuntimeRegistry,
  createDefaultRuntimeRegistry,
  createExternalRuntimeChatRuntimeFromConfig,
  mapHttpStatusToProviderCode,
  mapProviderError,
  type AdapterEventSink,
  type ChatRuntime,
  type NormalizedGenerateRequest,
  type NormalizedToolCall,
  type RuntimeStreamDeps,
} from '../src/runtime/index.js';
import { InMemorySecretStore, type SecretStore } from '../src/secret/index.js';

const TOKEN = 'mock-service-token-9a2f';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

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

describe('5.0 · Chat Runtime 抽象 + Registry + ExternalRuntimeChatRuntime', () => {
  let mock: MockExternalRuntimeServer | undefined;

  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });

  async function startMock(opts: Parameters<typeof createMockExternalRuntime>[0] = {}): Promise<void> {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, ...opts });
    await mock.start();
  }

  function makeRuntime(baseUrl: string, serviceToken = TOKEN): ExternalRuntimeChatRuntime {
    return new ExternalRuntimeChatRuntime({ baseUrl, serviceToken });
  }

  it('A. 接口契约：runtimeType / status / usage / generate 归一化', async () => {
    await startMock({ defaultScenario: 'normal' });
    const rt: ChatRuntime = makeRuntime(mock!.baseUrl);
    expect(rt.runtimeType).toBe('external');

    // status / usage（canonical camelCase）
    const status = await rt.status();
    expect(status.status).toBe('ok');
    expect(status.service).toBe('mock-external-runtime');

    const usage = await rt.usage();
    expect(usage.accuracy).toBe('official');
    expect(usage.inputTokens).toBeGreaterThan(0);

    // generate（stream:false）→ 归一化结果 + 完整事件序列
    const sink = new CaptureSink();
    const gen = await rt.generate(makeRequest(), { sink: sink.sink });
    expect(gen.status).toBe('completed');
    expect(gen.content).toBe('你好！我是檐岚。');
    expect(gen.externalMessageId).not.toBe(gen.messageId); // 本地 canonical id ≠ external id
    expect(sink.types()).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);
  });

  it('B. stream 事件序列：普通文本流（4.9 Mock 契约不回归）', async () => {
    await startMock({ defaultScenario: 'normal' });
    const rt: ChatRuntime = makeRuntime(mock!.baseUrl);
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
    // 全部为 9 业务事件
    const deltas = sink
      .payloads('text.delta')
      .map((p) => p.delta)
      .join('');
    expect(deltas).toBe('你好！我是檐岚。');
    expect(terminalTypes(sink.types())).toEqual(['generation.completed']);
  });

  it('C. tool loop：tool.call → tool-results 闭环不回归', async () => {
    await startMock({ defaultScenario: 'tool-loop' });
    const rt: ChatRuntime = makeRuntime(mock!.baseUrl);
    const sink = new CaptureSink();
    const executed: NormalizedToolCall[] = [];
    const result = await rt.stream(makeRequest(), {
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
    expect(executed[0]!.toolCallId).not.toBe('ext_t1'); // 本地 id 由 adapter 分配
    // Mock 收到 tool-results
    expect(mock!.toolResults).toHaveLength(1);
    expect(mock!.toolResults[0]).toMatchObject({ external_tool_call_id: 'ext_t1', status: 'completed' });
    const types = sink.types();
    expect(types).toContain('tool.started');
    expect(types).toContain('tool.completed');
    expect(types.indexOf('tool.completed')).toBeGreaterThan(types.indexOf('tool.started'));
    // 外部 id 不出现在 sink
    expect(JSON.stringify(sink.events)).not.toContain('ext_t1');
    expect(terminalTypes(types)).toEqual(['generation.completed']);
  });

  it('D. stream 连接阶段失败 → StreamResult{status:"error"}（契约不抛）；generate 抛 ChatRuntimeError', async () => {
    const rt: ChatRuntime = makeRuntime('http://127.0.0.1:1/v1');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });

    expect(result.status).toBe('error');
    expect(result.messageIds).toHaveLength(0);
    expect(result.error).not.toBeNull();
    expect(result.error!.code).toBe('external_runtime_error');
    expect(sink.types()).toHaveLength(0); // 流未建立，无事件

    // generate 连接失败 → ChatRuntimeError（kind 归一化，脱敏）
    await expect(rt.generate(makeRequest())).rejects.toBeInstanceOf(ChatRuntimeError);
    try {
      await rt.generate(makeRequest());
      expect.fail('should throw');
    } catch (err) {
      const e = err as ChatRuntimeError;
      expect(e.kind).toBe('external_runtime_error');
      expect(e.message).not.toContain(TOKEN);
    }
  });

  it('E. abort：流中中止 → generation.aborted 唯一终态；幂等', async () => {
    await startMock({ defaultScenario: 'multi-bubble' });
    const rt: ChatRuntime = makeRuntime(mock!.baseUrl);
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
    // 幂等：再次 abort 仍返回 aborted
    expect(await rt.abort(req.generationId)).toBe('aborted');
  });

  it('F. RuntimeRegistry：解析已注册 / 未注册（openrouter、glm）明确错误', async () => {
    const registry = new RuntimeRegistry();
    expect(registry.has('external')).toBe(false);

    const fake: ChatRuntime = {
      runtimeType: 'fake',
      stream: async () => ({ status: 'completed', messageIds: [] }),
      generate: async () => {
        throw new Error('not implemented');
      },
      abort: async () => 'completed',
      status: async () => ({ status: 'ok', service: 'fake' }),
      usage: async () => ({ accuracy: 'unavailable' }),
    };
    registry.register('fake', () => fake);
    expect(registry.has('fake')).toBe(true);
    expect(await registry.get('fake')).toBe(fake);
    expect(registry.registered()).toEqual(['fake']);

    // 未注册（openrouter / glm / deepseek 占位）→ 明确错误：provider_unconfigured 信封 + 未注册说明
    for (const t of ['openrouter', 'glm', 'deepseek']) {
      await expect(registry.get(t)).rejects.toBeInstanceOf(ChatRuntimeError);
      try {
        await registry.get(t);
        expect.fail('should throw');
      } catch (err) {
        const e = err as ChatRuntimeError;
        expect(e.kind).toBe('runtime_unavailable');
        expect(e.code).toBe('provider_unconfigured');
        expect(e.message).toContain(t);
        expect(e.message).toContain('not registered');
      }
    }
  });

  it('G. createDefaultRuntimeRegistry：external 预注册可用；fake 可注入', async () => {
    await startMock({ defaultScenario: 'normal' });
    const registry = createDefaultRuntimeRegistry({ baseUrl: mock!.baseUrl, serviceToken: TOKEN });
    expect(registry.registered()).toEqual(['external']);

    const rt = await registry.get('external');
    expect(rt.runtimeType).toBe('external');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(result.status).toBe('completed');

    // 测试注入 fake runtime（registry 支持）
    const fake: ChatRuntime = {
      runtimeType: 'fake',
      stream: async () => ({ status: 'completed', messageIds: ['m1'] }),
      generate: async () => {
        throw new Error('n/a');
      },
      abort: async () => 'completed',
      status: async () => ({ status: 'ok', service: 'fake' }),
      usage: async () => ({ accuracy: 'unavailable' }),
    };
    registry.register('fake', () => fake);
    expect(await registry.get('fake')).toBe(fake);
    expect(registry.registered()).toEqual(['external', 'fake']);
  });

  it('H. error 映射：各稳定 code 归一化正确 + Secret 不泄漏', async () => {
    // HTTP status → 稳定 code
    expect(mapHttpStatusToProviderCode(429)).toBe('rate_limit');
    expect(mapHttpStatusToProviderCode(503)).toBe('provider_overloaded');
    expect(mapHttpStatusToProviderCode(408)).toBe('timeout');
    expect(mapHttpStatusToProviderCode(504)).toBe('timeout');
    expect(mapHttpStatusToProviderCode(500)).toBe('provider_error');
    expect(mapHttpStatusToProviderCode(502)).toBe('provider_error');
    expect(mapHttpStatusToProviderCode(403)).toBe('provider_error');

    // ChatRuntimeError kind → 稳定 code
    const kindCases: Array<[ChatRuntimeErrorKind, string]> = [
      ['provider_error', 'provider_error'],
      ['provider_overloaded', 'provider_overloaded'],
      ['timeout', 'timeout'],
      ['stream_interrupted', 'stream_interrupted'],
      ['rate_limit', 'rate_limit'],
      ['external_runtime_error', 'external_runtime_error'],
    ];
    for (const [kind, code] of kindCases) {
      expect(mapProviderError(new ChatRuntimeError(kind, 'x')).code).toBe(code);
    }

    // AbortError → timeout
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(mapProviderError(abortErr).code).toBe('timeout');

    // external 形态（duck-type：带 kind）→ 稳定 code（不依赖 runtime → external import）
    expect(mapProviderError({ kind: 'runtime_timeout', message: 'upstream timeout' }).code).toBe('timeout');
    expect(mapProviderError({ kind: 'runtime_unavailable', message: 'unreachable' }).code).toBe('external_runtime_error');
    expect(mapProviderError({ kind: 'runtime_error', message: 'bad request' }).code).toBe('external_runtime_error');
    expect(mapProviderError({ kind: 'invalid_runtime_response', message: 'bad payload' }).code).toBe('external_runtime_error');

    // HTTP Response 形态
    expect(mapProviderError({ status: 429, message: 'too many requests' }).code).toBe('rate_limit');

    // 6.0：tool 级稳定码（RUNTIME_STABLE_CODES 加法）→ 对象信封可直接识别（tool_error / mcp_error / search_error）
    expect(mapProviderError({ code: 'tool_error', message: 'tool failed' }).code).toBe('tool_error');
    expect(mapProviderError({ code: 'mcp_error', message: 'mcp disconnected' }).code).toBe('mcp_error');
    expect(mapProviderError({ code: 'search_error', message: 'search failed' }).code).toBe('search_error');

    // 兜底
    expect(mapProviderError(new Error('boom')).code).toBe('provider_error');
    expect(mapProviderError('string error').code).toBe('provider_error');

    // Secret 不泄漏：默认 redact 剥离 Bearer / api_key / sk- 形态
    const env = mapProviderError(new Error('upstream rejected token "Bearer sk-secret-abcd"'));
    expect(env.message).not.toContain('sk-secret-abcd');
    const env2 = mapProviderError({ kind: 'runtime_error', message: 'auth failed api_key=sk-12345678' });
    expect(env2.message).not.toContain('sk-12345678');
    // 6.0：tool_error 信封同样脱敏
    const envTool = mapProviderError({ code: 'tool_error', message: 'auth failed api_key=sk-abcdef123' });
    expect(envTool.message).not.toContain('sk-abcdef123');
    // 自定义 redact（模拟 SecretStore.redact）
    const env3 = mapProviderError(new Error('token: super-secret-value'), {
      redact: (s) => s.replace(/super-secret-value/g, '[REDACTED]'),
    });
    expect(env3.message).not.toContain('super-secret-value');
  });

  it('I. factory fail-closed：auth_token_ref 缺失 → provider_unconfigured，且无网络请求', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('should never be called');
    };
    // auth_token_ref 缺失（null / 空串）→ 抛出，不构造 runtime，不发出任何请求
    for (const authTokenRef of [null, '']) {
      await expect(
        createExternalRuntimeChatRuntimeFromConfig(
          { name: 'bad', baseUrl: 'http://127.0.0.1:9/v1', authTokenRef },
          secretStore,
          { fetchImpl: spyFetch },
        ),
      ).rejects.toBeInstanceOf(ChatRuntimeError);
    }
    expect(fetchCalls).toBe(0);
    // 信封为 provider_unconfigured（HTTP 500 语义）
    try {
      await createExternalRuntimeChatRuntimeFromConfig(
        { name: 'bad', baseUrl: 'http://127.0.0.1:9/v1', authTokenRef: null },
        secretStore,
        { fetchImpl: spyFetch },
      );
      expect.fail('should throw');
    } catch (err) {
      const e = err as ChatRuntimeError;
      expect(e.kind).toBe('runtime_unavailable');
      expect(e.code).toBe('provider_unconfigured');
      expect(e.message).toContain('auth_token_ref');
    }
  });

  it('I2. factory fail-closed：SecretStore 解析失败 → provider_unconfigured，且无网络请求', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error('should never be called');
    };
    // secret 未 set → get 返回 undefined（解析失败）→ fail-closed
    await expect(
      createExternalRuntimeChatRuntimeFromConfig(
        { name: 'bad', baseUrl: 'http://127.0.0.1:9/v1', authTokenRef: 'external:missing_token' },
        secretStore,
        { fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);

    // SecretStore.get 抛错 → 同样 fail-closed（provider_unconfigured），无网络请求
    const throwingStore: SecretStore = {
      get: async () => {
        throw new Error('store unavailable');
      },
      encrypt: async (s) => s,
      decrypt: async (s) => s,
      redact: (s) => s,
    };
    await expect(
      createExternalRuntimeChatRuntimeFromConfig(
        { name: 'bad', baseUrl: 'http://127.0.0.1:9/v1', authTokenRef: 'external:token' },
        throwingStore,
        { fetchImpl: spyFetch },
      ),
    ).rejects.toMatchObject({ kind: 'runtime_unavailable', code: 'provider_unconfigured' });
    expect(fetchCalls).toBe(0);
  });

  it('I3. factory 解析成功（secret 存在）→ 正常构造并走 Mock；baseUrl 缺省仍 fail-closed', async () => {
    await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set('external:service_token', TOKEN);

    const rt = await createExternalRuntimeChatRuntimeFromConfig(
      { name: 'xiaoke-prod', baseUrl: mock!.baseUrl, authTokenRef: 'external:service_token' },
      secretStore,
    );
    expect(rt.runtimeType).toBe('external');
    const sink = new CaptureSink();
    const result = await rt.stream(makeRequest(), { sink: sink.sink });
    expect(result.status).toBe('completed');

    await expect(
      createExternalRuntimeChatRuntimeFromConfig({ name: 'bad', baseUrl: '' }, secretStore),
    ).rejects.toBeInstanceOf(ChatRuntimeError);
  });

  it('I4. 显式 fake credential（test/mock 注入）仍可正常走 Mock（无鉴权 Mock）', async () => {
    // Mock 不配置 serviceToken（无鉴权）→ 显式 fake token 注入可走通；fake 仅限 test/mock 显式注入
    const noAuthMock = createMockExternalRuntime({ defaultScenario: 'normal' });
    await noAuthMock.start();
    try {
      const rt = new ExternalRuntimeChatRuntime({
        baseUrl: noAuthMock.baseUrl,
        serviceToken: FAKE_EXTERNAL_SERVICE_TOKEN,
      });
      const sink = new CaptureSink();
      const result = await rt.stream(makeRequest(), { sink: sink.sink });
      expect(result.status).toBe('completed');
    } finally {
      await noAuthMock.stop();
    }
  });

  it('J. deps 类型：RuntimeStreamDeps 契约可被调用方使用', async () => {
    await startMock({ defaultScenario: 'normal' });
    const rt = makeRuntime(mock!.baseUrl);
    const sink = new CaptureSink();
    const deps: RuntimeStreamDeps = { sink: sink.sink };
    const result = await rt.stream(makeRequest(), deps);
    expect(result.status).toBe('completed');
  });
});
