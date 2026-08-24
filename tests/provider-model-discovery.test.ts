import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderConnectionRepository,
  ProviderModelRepository,
} from '../src/repository/index.js';
import { createSecretStore, ProviderConnectionSecretService, type SecretStore } from '../src/secret/index.js';
import {
  ModelDiscoveryError,
  modelsEndpoint,
  parseDeepSeekModels,
  parseGlmModels,
  parseOpenRouterModels,
  ProviderModelDiscoveryService,
  toProviderModelDto,
  type DiscoveryLogger,
} from '../src/provider-model/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

/** 测试用 32 字节主密钥（占位，非真实 Secret）。 */
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
/** 测试用假 OpenRouter Key（占位明文，断言只验证"不透出"）。 */
const FAKE_KEY = 'sk-disco-test-1234567890abcdef';

/** 构造 fake fetch：返回给定 HTTP 状态 + 响应体；`body` 缺省按 status 给空对象。 */
function jsonFetch(status: number, body: unknown = {}, header?: Record<string, string>): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...header },
    })) as typeof fetch;
}

/** 网络中断（连接失败）。 */
function networkErrorFetch(): typeof fetch {
  return (async () => {
    throw new Error('fetch failed: ECONNREFUSED');
  }) as typeof fetch;
}

/** 尊重 AbortSignal：abort 前永不 resolve（超时测试用）。 */
function hangingFetch(): typeof fetch {
  return (async (_input, init) => {
    const signal = init?.signal as AbortSignal | undefined;
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const e = new Error('The operation was aborted') as Error & { name: string };
        e.name = 'AbortError';
        reject(e);
      });
    });
  }) as typeof fetch;
}

/** OpenRouter 官方形状的样例响应。 */
function openRouterPayload(): unknown {
  return {
    data: [
      {
        id: 'openai/gpt-4o',
        name: 'OpenAI: GPT-4o',
        context_length: 128000,
        architecture: {
          modality: 'multimodal->text',
          tokenizer: 'GPT-4o',
          instruct_type: null,
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
        },
        pricing: { prompt: '0.005', completion: '0.015', image: '0', request: '0' },
        supported_parameters: ['temperature', 'max_tokens', 'tools', 'tool_choice', 'structured_outputs'],
      },
      {
        id: 'anthropic/claude-3.5-sonnet',
        name: 'Anthropic: Claude 3.5 Sonnet',
        context_length: 200000,
        architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'] },
        pricing: { prompt: '0.003', completion: '0.015' },
        supported_parameters: ['temperature', 'tools'],
      },
    ],
  };
}

// ── 非 DB：解析器 + URL 拼接（始终执行） ──────────────────────────────────────
describe('Provider 模型发现 · 解析器与端点拼接（纯函数，无需 DB）', () => {
  describe('modelsEndpoint（URL API 拼接，避免 /v1/v1/models）', () => {
    it('OpenRouter 默认 base_url → /api/v1/models；自定义 base 剥尾斜杠', () => {
      expect(modelsEndpoint(null, 'openrouter')).toBe('https://openrouter.ai/api/v1/models');
      expect(modelsEndpoint('https://openrouter.ai/api/v1', 'openrouter')).toBe(
        'https://openrouter.ai/api/v1/models',
      );
      expect(modelsEndpoint('https://openrouter.ai/api/v1/', 'openrouter')).toBe(
        'https://openrouter.ai/api/v1/models',
      );
    });

    it('DeepSeek 官方 base_url → /models（不重复 /v1）', () => {
      expect(modelsEndpoint(null, 'deepseek')).toBe('https://api.deepseek.com/models');
      expect(modelsEndpoint('https://api.deepseek.com', 'deepseek')).toBe('https://api.deepseek.com/models');
      expect(modelsEndpoint('https://api.deepseek.com/', 'deepseek')).toBe('https://api.deepseek.com/models');
    });

    it('GLM 默认 base_url → /api/paas/v4/models', () => {
      expect(modelsEndpoint(null, 'glm')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    });

    it('非法 base_url / 未知 provider → unsupported_provider', () => {
      expect(() => modelsEndpoint('not-a-url', 'openrouter')).toThrowError(ModelDiscoveryError);
      expect(() => modelsEndpoint('ftp://x/models', 'openrouter')).toThrowError(ModelDiscoveryError);
      expect(() => modelsEndpoint(null, 'hacker')).toThrowError(ModelDiscoveryError);
      expect(() => modelsEndpoint(null, 'hacker')).toThrowError(expect.objectContaining({ kind: 'unsupported_provider' }));
    });
  });

  describe('OpenRouter 解析', () => {
    it('200 正常：id/name/context/modalities/parameters/pricing/tools', () => {
      const models = parseOpenRouterModels(openRouterPayload());
      expect(models).toHaveLength(2);
      const gpt = models.find((m) => m.id === 'openai/gpt-4o')!;
      expect(gpt.displayName).toBe('OpenAI: GPT-4o');
      expect(gpt.contextLength).toBe(128000);
      expect(gpt.inputModalities).toEqual(['text', 'image']);
      expect(gpt.outputModalities).toEqual(['text']);
      expect(gpt.supportedParameters).toContain('tools');
      expect(gpt.supportsTools).toBe(true);
      expect(gpt.pricing).toMatchObject({ prompt: '0.005' });
      expect(gpt.available).toBe(true);
    });

    it('字段缺失（无 name/context/architecture/pricing）→ 不猜测：null / [] / 默认', () => {
      const models = parseOpenRouterModels({ data: [{ id: 'vendor/bare' }] });
      expect(models).toHaveLength(1);
      expect(models[0]!.displayName).toBeNull();
      expect(models[0]!.contextLength).toBeNull();
      expect(models[0]!.inputModalities).toEqual([]);
      expect(models[0]!.supportedParameters).toEqual([]);
      expect(models[0]!.pricing).toBeNull();
      expect(models[0]!.supportsTools).toBe(false);
    });

    it('重复 model_id 去重（首次出现保留）', () => {
      const payload = {
        data: [
          { id: 'a/x', name: 'first' },
          { id: 'a/x', name: 'second' },
          { id: 'b/y', name: 'third' },
        ],
      };
      const models = parseOpenRouterModels(payload);
      expect(models).toHaveLength(2);
      expect(models.find((m) => m.id === 'a/x')!.displayName).toBe('first');
    });

    it('缺少 data 数组 / 非对象 → malformed', () => {
      expect(() => parseOpenRouterModels({})).toThrowError(expect.objectContaining({ kind: 'malformed' }));
      expect(() => parseOpenRouterModels({ models: [] })).toThrowError(expect.objectContaining({ kind: 'malformed' }));
      expect(() => parseOpenRouterModels('nope')).toThrowError(expect.objectContaining({ kind: 'malformed' }));
    });

    it('模型项缺 id → 跳过该项，不整单失败', () => {
      const models = parseOpenRouterModels({ data: [{ name: 'no-id' }, { id: 'ok/1' }] });
      expect(models).toHaveLength(1);
      expect(models[0]!.id).toBe('ok/1');
    });
  });

  describe('DeepSeek 解析（保留真实 ID，不伪造能力）', () => {
    it('官方 /models：id 原样保留，其余字段不猜测', () => {
      const models = parseDeepSeekModels({
        object: 'list',
        data: [
          { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' },
          { id: 'deepseek-reasoner', object: 'model', owned_by: 'deepseek' },
        ],
      });
      expect(models).toHaveLength(2);
      const chat = models.find((m) => m.id === 'deepseek-chat')!;
      expect(chat.displayName).toBeNull();
      expect(chat.contextLength).toBeNull();
      expect(chat.inputModalities).toEqual([]);
      expect(chat.supportedParameters).toEqual([]);
      expect(chat.supportsTools).toBe(false);
      expect(chat.rawMetadata).toMatchObject({ owned_by: 'deepseek' });
    });

    it('重复 id 去重', () => {
      const models = parseDeepSeekModels({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-chat' }] });
      expect(models).toHaveLength(1);
    });
  });

  describe('GLM 解析（best-effort）', () => {
    it('官方 /models：id 解析，能力不猜测', () => {
      const models = parseGlmModels({
        model: 'glm-4',
        data: [
          { id: 'glm-4-plus', object: 'model', owned_by: 'zhipu' },
          { id: 'glm-4-flash', object: 'model', owned_by: 'zhipu' },
        ],
      });
      expect(models).toHaveLength(2);
      expect(models[0]!.id).toBe('glm-4-plus');
      expect(models[0]!.inputModalities).toEqual([]);
    });
  });

  describe('DTO（对外 snake_case，不返 Key / raw_metadata）', () => {
    it('toProviderModelDto 映射 API 契约字段', () => {
      const model = parseOpenRouterModels(openRouterPayload())[0]!;
      const dto = toProviderModelDto(model, '2026-08-21T00:00:00.000Z');
      expect(dto).toMatchObject({
        id: 'openai/gpt-4o',
        display_name: 'OpenAI: GPT-4o',
        context_length: 128000,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        supports_streaming: true,
        supports_tools: true,
        available: true,
        fetched_at: '2026-08-21T00:00:00.000Z',
      });
      expect(JSON.stringify(dto)).not.toContain('raw_metadata');
      expect(JSON.stringify(dto)).not.toContain(FAKE_KEY);
    });
  });
});

// ── DB：Repository + Service（chat_backend_test） ─────────────────────────────
runIfDb('Gate 1a · ProviderModelRepository + ProviderModelDiscoveryService（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;
  let connRepo: ProviderConnectionRepository;
  let modelRepo: ProviderModelRepository;
  let connId: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
    connRepo = new ProviderConnectionRepository(t.db);
    modelRepo = new ProviderModelRepository(t.db);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  function makeSecretService(fetchImpl?: typeof fetch): ProviderConnectionSecretService {
    return new ProviderConnectionSecretService(connRepo, secretStore, { fetchImpl, timeoutMs: 2000 });
  }

  async function createOpenRouterConnection(fetchImpl?: typeof fetch): Promise<string> {
    const svc = makeSecretService(fetchImpl);
    const row = await svc.create({ provider: 'openrouter', name: 'disco', apiKey: FAKE_KEY });
    return row.id;
  }

  function makeService(
    fetchImpl?: typeof fetch,
    opts: { ttlSeconds?: number; maxResponseBytes?: number; timeoutMs?: number; log?: DiscoveryLogger } = {},
  ) {
    const svc = makeSecretService(fetchImpl);
    return new ProviderModelDiscoveryService({
      repo: modelRepo,
      providerConnectionService: svc,
      fetchImpl,
      ttlSeconds: opts.ttlSeconds ?? 3600,
      maxResponseBytes: opts.maxResponseBytes,
      timeoutMs: opts.timeoutMs,
      log: opts.log,
    });
  }

  describe('ProviderModelRepository', () => {
    it('upsert + list：批量写入后按 connection 列出（model_id 升序）', async () => {
      connId = await createOpenRouterConnection();
      const now = new Date();
      const n = await modelRepo.upsertMany(connId, [
        { modelId: 'b/model-2', displayName: 'B', contextLength: 1000 },
        { modelId: 'a/model-1', displayName: 'A' },
      ], now);
      expect(n).toBe(2);
      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows.map((r) => r.modelId)).toEqual(['a/model-1', 'b/model-2']);
      expect(rows[0]!.available).toBe(1);
      expect(rows[0]!.lastSeenAt?.toISOString()).toBe(now.toISOString());
      expect(rows[0]!.inputModalities).toEqual([]);
    });

    it('批量 upsert 幂等：同 model_id 重复写入更新而非新增', async () => {
      connId = await createOpenRouterConnection();
      const now = new Date();
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m', displayName: 'old' }], now);
      const now2 = new Date(now.getTime() + 1000);
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m', displayName: 'new', contextLength: 999 }], now2);
      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.displayName).toBe('new');
      expect(rows[0]!.contextLength).toBe(999);
      expect(rows[0]!.fetchedAt.toISOString()).toBe(now2.toISOString());
    });

    it('模型消失 → markMissingUnavailable 软标记 available=0（不硬删行）', async () => {
      connId = await createOpenRouterConnection();
      const now = new Date();
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m1' }, { modelId: 'b/m2' }], now);
      // 第二次刷新只返回 m1 → m2 消失
      const now2 = new Date(now.getTime() + 1000);
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m1' }], now2);
      await modelRepo.markMissingUnavailable(connId, ['a/m1'], now2);

      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows).toHaveLength(2); // 行仍在（不硬删）
      expect(rows.find((r) => r.modelId === 'a/m1')!.available).toBe(1);
      expect(rows.find((r) => r.modelId === 'b/m2')!.available).toBe(0);
      expect(rows.find((r) => r.modelId === 'b/m2')!.lastSeenAt?.toISOString()).toBe(now2.toISOString());
    });

    it('空列表（本次未返回任何模型）→ 全部软标记 unavailable', async () => {
      connId = await createOpenRouterConnection();
      const now = new Date();
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m1' }], now);
      await modelRepo.markMissingUnavailable(connId, [], new Date());
      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.available).toBe(0);
    });

    it('重出模型：upsert 恢复 available=1（从 0 回 1）', async () => {
      connId = await createOpenRouterConnection();
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m1' }], new Date());
      await modelRepo.markMissingUnavailable(connId, [], new Date());
      expect((await modelRepo.listByConnectionId(connId))[0]!.available).toBe(0);
      await modelRepo.upsertMany(connId, [{ modelId: 'a/m1' }], new Date());
      expect((await modelRepo.listByConnectionId(connId))[0]!.available).toBe(1);
    });

    it('listAvailableByConnectionId 只返回可用模型', async () => {
      connId = await createOpenRouterConnection();
      await modelRepo.upsertMany(connId, [{ modelId: 'a/ok' }, { modelId: 'b/gone' }], new Date());
      await modelRepo.markMissingUnavailable(connId, ['a/ok'], new Date());
      const avail = await modelRepo.listAvailableByConnectionId(connId);
      expect(avail.map((r) => r.modelId)).toEqual(['a/ok']);
    });
  });

  describe('ProviderModelDiscoveryService · 刷新与缓存', () => {
    it('200 正常：解析 → upsert → 返回模型；日志只含 connection_id/provider/status/duration', async () => {
      connId = await createOpenRouterConnection();
      const logSpy = { info: vi.fn(), warn: vi.fn() };
      const svc = makeService(jsonFetch(200, openRouterPayload()), { log: logSpy });
      const result = await svc.refresh(connId);
      expect(result.stale).toBe(false);
      expect(result.models).toHaveLength(2);
      expect(result.fetchedAt).toBeInstanceOf(Date);
      // 落库
      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.modelId === 'openai/gpt-4o')!.inputModalities).toEqual(['text', 'image']);
      // 日志字段白名单
      const logObj = logSpy.info.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(logObj).toMatchObject({ connectionId: connId, provider: 'openrouter', httpStatus: 200 });
      expect(logObj.durationMs).toBeTypeOf('number');
      expect(JSON.stringify(logSpy.info.mock.calls)).not.toContain(FAKE_KEY);
    });

    it('空列表 → 空 models（不清空已缓存之外的东西，无缓存时即空）', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, { data: [] }));
      const result = await svc.refresh(connId);
      expect(result.stale).toBe(false);
      expect(result.models).toEqual([]);
    });

    it('畸形 JSON → 无缓存抛 malformed；有缓存保留 last-good 返回 stale=true', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, openRouterPayload()));
      await svc.refresh(connId);

      const bad = makeService(jsonFetch(200, { not: 'json' }));
      const result = await bad.refresh(connId);
      expect(result.stale).toBe(true);
      expect(result.refreshError?.kind).toBe('malformed');
      expect(result.models).toHaveLength(2); // last-good 保留
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    });

    it('无缓存 + 上游 500 → 抛 provider（无 last-good 可回退）', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(500, { error: 'boom' }));
      await expect(svc.refresh(connId)).rejects.toMatchObject({ kind: 'provider' });
    });

    it('401 → refreshError.kind=auth（凭据错误）；有缓存仍返回 stale=true', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, openRouterPayload()));
      await svc.refresh(connId);
      const bad = makeService(jsonFetch(401, { error: { message: 'Invalid API key' } }));
      const result = await bad.refresh(connId);
      expect(result.stale).toBe(true);
      expect(result.refreshError?.kind).toBe('auth');
      expect(result.models).toHaveLength(2);
    });

    it('403 → auth；429 → rate_limit；500 → provider', async () => {
      for (const [status, kind] of [[403, 'auth'], [429, 'rate_limit'], [500, 'provider']] as const) {
        connId = await createOpenRouterConnection();
        const svc = makeService(jsonFetch(status, { error: 'x' }));
        await expect(svc.refresh(connId)).rejects.toMatchObject({ kind });
      }
    });

    it('超时（AbortController）→ timeout', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(hangingFetch(), { timeoutMs: 40 });
      await expect(svc.refresh(connId)).rejects.toMatchObject({ kind: 'timeout' });
    });

    it('连接中断（网络错误）→ network', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(networkErrorFetch());
      await expect(svc.refresh(connId)).rejects.toMatchObject({ kind: 'network' });
    });

    it('响应体超过大小限制 → too_large', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, { data: [{ id: 'big/' + 'x'.repeat(4000) }] }), {
        maxResponseBytes: 128,
      });
      await expect(svc.refresh(connId)).rejects.toMatchObject({ kind: 'too_large' });
    });

    it('字段缺失的模型项照常入库（display/context 为 null）', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, { data: [{ id: 'vendor/bare' }] }));
      const result = await svc.refresh(connId);
      expect(result.models[0]).toMatchObject({ id: 'vendor/bare', displayName: null, contextLength: null });
    });

    it('模型消失：第二次刷新后 available=0，行不硬删', async () => {
      connId = await createOpenRouterConnection();
      let calls = 0;
      const statefulFetch = (async () => {
        calls += 1;
        return calls === 1
          ? jsonFetch(200, { data: [{ id: 'a/m1' }, { id: 'b/m2' }] })()
          : jsonFetch(200, { data: [{ id: 'a/m1' }] })();
      }) as typeof fetch;
      const svc = makeService(statefulFetch);
      await svc.refresh(connId);
      await svc.refresh(connId);
      const rows = await modelRepo.listByConnectionId(connId);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.modelId === 'b/m2')!.available).toBe(0);
    });

    it('两次并发刷新只调用一次上游（single-flight）', async () => {
      connId = await createOpenRouterConnection();
      let callCount = 0;
      const countingFetch = (async () => {
        callCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return jsonFetch(200, openRouterPayload())();
      }) as typeof fetch;
      const svc = makeService(countingFetch);
      const [r1, r2] = await Promise.all([svc.refresh(connId), svc.refresh(connId)]);
      expect(callCount).toBe(1);
      expect(r1.stale).toBe(false);
      expect(r2.stale).toBe(false);
      expect(r1.models).toHaveLength(2);
    });

    it('getModels：TTL 内读缓存不发上游；过期后刷新', async () => {
      connId = await createOpenRouterConnection();
      let callCount = 0;
      const countingFetch = (async () => {
        callCount += 1;
        return jsonFetch(200, openRouterPayload())();
      }) as typeof fetch;
      const svc = makeService(countingFetch, { ttlSeconds: 3600 });
      await svc.refresh(connId);
      const cached = await svc.getModels(connId);
      expect(cached.stale).toBe(false);
      expect(cached.models).toHaveLength(2);
      expect(callCount).toBe(1); // 未触发上游

      // TTL 过期（ttlSeconds=0 → 立即过期）→ getModels 触发刷新
      const svcTtl0 = makeService(countingFetch, { ttlSeconds: 0 });
      const after = await svcTtl0.getModels(connId);
      expect(after.stale).toBe(false);
      expect(callCount).toBe(2);
    });

    it('getModels：无缓存 → 直接刷新', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(200, openRouterPayload()));
      const result = await svc.getModels(connId);
      expect(result.stale).toBe(false);
      expect(result.models).toHaveLength(2);
    });

    it('连接不存在 → AppError not_found；已禁用 → provider_unconfigured', async () => {
      const svc = makeService(jsonFetch(200, openRouterPayload()));
      await expect(svc.refresh('no-such-conn')).rejects.toMatchObject({ code: 'not_found' });

      const created = await makeSecretService().create({
        provider: 'openrouter',
        name: 'disabled',
        apiKey: FAKE_KEY,
      });
      await makeSecretService().update(created.id, { enabled: false });
      await expect(svc.refresh(created.id)).rejects.toMatchObject({ code: 'provider_unconfigured' });
    });

    it('Secret 边界：日志 / 结果 / 错误均不含 Key；出站请求才带 Authorization', async () => {
      connId = await createOpenRouterConnection();
      let authHeader: string | undefined;
      const capturingFetch = (async (_input, init) => {
        authHeader = (init?.headers as Record<string, string> | undefined)?.authorization;
        return jsonFetch(200, openRouterPayload())();
      }) as typeof fetch;
      const logSpy = { info: vi.fn(), warn: vi.fn() };
      const svc = makeService(capturingFetch, { log: logSpy });

      await svc.refresh(connId);
      const result = await svc.getModels(connId);

      // 出站请求确实携带 Bearer（Secret 只存在于 outbound）
      expect(authHeader).toBe(`Bearer ${FAKE_KEY}`);
      // 但日志 / 结果 / DTO 均不透出
      expect(JSON.stringify(logSpy.info.mock.calls)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logSpy.warn.mock.calls)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(result.models.map((m) => toProviderModelDto(m)))).not.toContain(FAKE_KEY);
      const rows = await modelRepo.listByConnectionId(connId);
      expect(JSON.stringify(rows)).not.toContain(FAKE_KEY);
    });

    it('失败错误对象不含 Key', async () => {
      connId = await createOpenRouterConnection();
      const svc = makeService(jsonFetch(401, { error: { message: 'Invalid API key' } }));
      try {
        await svc.refresh(connId);
        expect.unreachable('应当抛出');
      } catch (err) {
        expect(JSON.stringify(err)).not.toContain(FAKE_KEY);
        expect(JSON.stringify(err)).not.toContain('Bearer');
      }
    });
  });
});
