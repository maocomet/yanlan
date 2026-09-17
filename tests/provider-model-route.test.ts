/**
 * Gate 1b · Provider 模型发现 API（chat_backend_test，HTTP 路由层）：
 * - `GET /api/v1/provider-connections/:id/models`：读缓存（fresh 不触发上游）、无缓存触发刷新、
 *   404（不存在）/ 禁用（provider_unconfigured fail-closed）、空列表、畸形 JSON、字段缺失、
 *   分页（limit/cursor + 5000 上限）、limit 校验、401（无认证）、响应无 Key；
 * - `POST /api/v1/provider-connections/:id/models:refresh`：成功 + 审计、并发刷新 single-flight
 *   （两次只调一次上游）、刷新失败保留 last-good 缓存返回 stale=true、无缓存失败错误映射
 *   （401/403→502 provider_error、429→429、timeout→504、5xx→502、网络→502、过大→502）；
 * - 任何日志 / 响应 / 审计 / 异常均不含 API Key 明文（spy logger + JSON 断言）。
 *
 * 性能：单个共享 Fastify app + 可切换 fake fetch（避免每用例 buildApp 拉长 SSH 隧道负载窗口）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../src/config/types.js';
import {
  AuditLogRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
} from '../src/repository/index.js';
import {
  createSecretStore,
  ProviderConnectionSecretService,
  type SecretStore,
} from '../src/secret/index.js';
import {
  ProviderModelDiscoveryService,
  type DiscoveryLogger,
} from '../src/provider-model/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
/** 测试用 32 字节主密钥（占位，非真实 Secret）。 */
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
/** 测试用假 API Key（占位明文，断言只验证"不透出"）。 */
const FAKE_KEY = 'sk-route-test-1234567890abcdef';

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

/** fake fetch：返回给定 HTTP 状态 + JSON body；delayMs 模拟上游耗时（并发测试用）。 */
function jsonFetch(status: number, body: unknown = {}, delayMs = 0): typeof fetch {
  return (async () => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

/** fake fetch：返回给定 HTTP 状态 + 原始文本（畸形 JSON 用）。 */
function textFetch(status: number, text: string): typeof fetch {
  return (async () => new Response(text, { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
}

/** 连接中断（网络错误）。 */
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

runIfDb('Gate 1b · Provider 模型发现 API（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;
  let app: FastifyInstance;
  /** 每用例可切换的 fake fetch（discovery 出站代理读取它；计数验证 single-flight / 读缓存不触发）。 */
  let currentFetch: typeof fetch;
  let upstreamCalls: { n: number };
  let logMessages: Array<Record<string, unknown> & { msg: string }>;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
    upstreamCalls = { n: 0 };
    logMessages = [];
    currentFetch = jsonFetch(200, { data: [] });
    const logger: DiscoveryLogger = {
      info: (obj, msg) => logMessages.push({ ...obj, msg }),
      warn: (obj, msg) => logMessages.push({ ...obj, msg }),
    };
    const svc = new ProviderConnectionSecretService(new ProviderConnectionRepository(t.db), secretStore, {});
    const discovery = new ProviderModelDiscoveryService({
      repo: new ProviderModelRepository(t.db),
      providerConnectionService: svc,
      // 代理：每次出站计数一次，再转发到当前用例的 fake fetch。
      fetchImpl: (async (...args: Parameters<typeof fetch>) => {
        upstreamCalls.n += 1;
        return currentFetch(...(args as [RequestInfo | URL, RequestInit?]));
      }) as typeof fetch,
      timeoutMs: 150,
      maxResponseBytes: 500,
      ttlSeconds: 21600,
      log: logger,
    });
    app = await buildApp({
      config: testConfig(),
      db: t.db,
      secretStore,
      providerConnectionService: svc,
      modelDiscoveryService: discovery,
      logger: false,
    });
  });
  beforeEach(async () => {
    // 只清本组路由用到的表（比全库 truncate 轻，降低 SSH 隧道负载窗口）。
    await t.pool.query('TRUNCATE TABLE provider_connection, provider_model, audit_log RESTART IDENTITY CASCADE');
    upstreamCalls.n = 0;
    logMessages.length = 0;
    currentFetch = jsonFetch(200, { data: [] });
  });
  afterAll(async () => {
    if (app !== undefined) await app.close();
    await t?.pool.end();
  });

  /** 创建 connection（经 Secret 服务加密落库），返回 id。 */
  async function seedConnection(provider: 'openrouter' | 'glm' | 'deepseek' = 'openrouter', enabled = true): Promise<{ id: string }> {
    const row = await new ProviderConnectionSecretService(
      new ProviderConnectionRepository(t.db),
      secretStore,
      {},
    ).create({ provider, name: provider, apiKey: FAKE_KEY, enabled });
    return { id: row.id };
  }

  /** 直接落库一批 provider_model（模拟既有缓存，跳过发现）。 */
  async function seedModels(connId: string, ids: string[], fetchedAt = new Date()): Promise<void> {
    await new ProviderModelRepository(t.db).upsertMany(
      connId,
      ids.map((id) => ({ modelId: id, displayName: `Model ${id}` })),
      fetchedAt,
    );
  }

  describe('GET /api/v1/provider-connections/:id/models', () => {
    it('fresh 缓存 → 200 models + fetched_at + stale=false；不触发上游；无 Key', async () => {
      const { id } = await seedConnection('openrouter');
      await seedModels(id, ['openai/gpt-4o', 'openai/gpt-4o-mini'], new Date());

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        models: Array<{ id: string; display_name: string | null; available: boolean }>;
        fetched_at: string;
        stale: boolean;
        next_cursor: null;
      };
      expect(body.stale).toBe(false);
      expect(body.next_cursor).toBeNull();
      expect(body.fetched_at).toBeTruthy();
      expect(body.models.map((m) => m.id)).toEqual(['openai/gpt-4o', 'openai/gpt-4o-mini']);
      expect(body.models[0]).toMatchObject({ display_name: 'Model openai/gpt-4o', available: true });
      expect(upstreamCalls.n).toBe(0);
      expect(JSON.stringify(body)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logMessages)).not.toContain(FAKE_KEY);
    });

    it('无缓存 → 触发一次上游刷新 → 200 models', async () => {
      currentFetch = jsonFetch(200, { data: [{ id: 'deepseek-chat' }] });
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      expect(upstreamCalls.n).toBe(1);
      expect((res.json() as { models: Array<{ id: string }> }).models[0].id).toBe('deepseek-chat');
    });

    it('connection 不存在 → 404；禁用 → 500 provider_unconfigured（fail-closed）', async () => {
      const nf = await app.inject({ method: 'GET', url: '/api/v1/provider-connections/nope/models', headers: AUTH });
      expect(nf.statusCode).toBe(404);
      expect((nf.json() as { error: { code: string } }).error.code).toBe('not_found');

      const { id } = await seedConnection('openrouter', false);
      const disabled = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(disabled.statusCode).toBe(500);
      expect((disabled.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
    });

    it('历史非法 endpoint → discovery 在 Secret 解密和 outbound 前 fail-closed', async () => {
      const { id } = await seedConnection('openrouter');
      await new ProviderConnectionRepository(t.db).update(id, { baseUrl: 'http://127.0.0.1:9999/private' });
      const decrypt = vi.spyOn(secretStore, 'decrypt');

      const get = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(get.statusCode).toBe(500);
      expect((get.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
      expect(decrypt).not.toHaveBeenCalled();
      expect(upstreamCalls.n).toBe(0);

      const refresh = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${id}/models:refresh`,
        headers: AUTH,
      });
      expect(refresh.statusCode).toBe(500);
      expect((refresh.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
      expect(decrypt).not.toHaveBeenCalled();
      expect(upstreamCalls.n).toBe(0);
      decrypt.mockRestore();
    });

    it('401 无认证；limit 非法 → 400', async () => {
      const { id } = await seedConnection('openrouter');

      const noAuth = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models` });
      expect(noAuth.statusCode).toBe(401);

      const badLimit = await app.inject({
        method: 'GET',
        url: `/api/v1/provider-connections/${id}/models?limit=abc`,
        headers: AUTH,
      });
      expect(badLimit.statusCode).toBe(400);
      const zeroLimit = await app.inject({
        method: 'GET',
        url: `/api/v1/provider-connections/${id}/models?limit=0`,
        headers: AUTH,
      });
      expect(zeroLimit.statusCode).toBe(400);
    });

    it('空列表 → 200 models:[]（上游返回空 data）', async () => {
      currentFetch = jsonFetch(200, { data: [] });
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { models: unknown[]; stale: boolean; fetched_at: string | null };
      expect(body.models).toEqual([]);
      expect(body.stale).toBe(false);
    });

    it('字段缺失 → display_name / context_length 为 null（不猜测）；响应无 Key', async () => {
      currentFetch = jsonFetch(200, { data: [{ id: 'minimal-model' }] });
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      const model = (res.json() as { models: Array<Record<string, unknown>> }).models[0];
      expect(model).toMatchObject({ id: 'minimal-model', display_name: null, context_length: null });
      expect(JSON.stringify(res.json())).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logMessages)).not.toContain(FAKE_KEY);
    });

    it('分页：limit=2 → 2 + next_cursor；cursor 翻页 → 剩余 + null；默认 limit 全量', async () => {
      const { id } = await seedConnection('openrouter');
      await seedModels(id, ['m-a', 'm-b', 'm-c'], new Date());

      const p1 = await app.inject({
        method: 'GET',
        url: `/api/v1/provider-connections/${id}/models?limit=2`,
        headers: AUTH,
      });
      expect(p1.statusCode).toBe(200);
      const b1 = p1.json() as { models: Array<{ id: string }>; next_cursor: string | null };
      expect(b1.models.map((m) => m.id)).toEqual(['m-a', 'm-b']);
      expect(b1.next_cursor).toBe('m-b');

      const p2 = await app.inject({
        method: 'GET',
        url: `/api/v1/provider-connections/${id}/models?limit=2&cursor=${encodeURIComponent(b1.next_cursor!)}`,
        headers: AUTH,
      });
      const b2 = p2.json() as { models: Array<{ id: string }>; next_cursor: string | null };
      expect(b2.models.map((m) => m.id)).toEqual(['m-c']);
      expect(b2.next_cursor).toBeNull();

      const all = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect((all.json() as { models: Array<{ id: string }> }).models).toHaveLength(3);
    });

    it('畸形 JSON（无缓存）→ 502 provider_error', async () => {
      currentFetch = textFetch(200, '{ not valid json !!!');
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(502);
      expect((res.json() as { error: { code: string } }).error.code).toBe('provider_error');
    });

    it('401（无缓存）→ 502 provider_error + user_message 凭据提示；响应无 Key', async () => {
      currentFetch = jsonFetch(401, {});
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}/models`, headers: AUTH });
      expect(res.statusCode).toBe(502);
      const err = (res.json() as { error: { code: string; message: string } }).error;
      expect(err.code).toBe('provider_error');
      expect(JSON.stringify(res.json())).toContain('认证失败');
      expect(JSON.stringify(res.json())).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logMessages)).not.toContain(FAKE_KEY);
    });
  });

  describe('POST /api/v1/provider-connections/:id/models:refresh', () => {
    it('成功 → 200 models + refreshed_at + stale=false；审计落库；无 Key', async () => {
      currentFetch = jsonFetch(200, { data: [{ id: 'openai/gpt-4o' }, { id: 'openai/gpt-4o-mini' }] });
      const { id } = await seedConnection('openrouter');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${id}/models:refresh`,
        headers: AUTH,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { models: Array<{ id: string }>; refreshed_at: string; stale: boolean };
      expect(body.models.map((m) => m.id)).toEqual(['openai/gpt-4o', 'openai/gpt-4o-mini']);
      expect(body.refreshed_at).toBeTruthy();
      expect(body.stale).toBe(false);
      expect(JSON.stringify(body)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logMessages)).not.toContain(FAKE_KEY);

      const audit = new AuditLogRepository(t.db);
      const rows = await audit.listByTarget('provider_connection', id);
      expect(rows.some((r) => r.action === 'provider_connection.models_refresh')).toBe(true);
      const joined = JSON.stringify(rows);
      expect(joined).not.toContain(FAKE_KEY);
      expect(joined).not.toContain('ciphertext');
    });

    it('两次并发刷新 → 只调用一次上游（single-flight）', async () => {
      currentFetch = jsonFetch(200, { data: [{ id: 'm1' }] }, 120);
      const { id } = await seedConnection('openrouter');

      const [r1, r2] = await Promise.all([
        app.inject({ method: 'POST', url: `/api/v1/provider-connections/${id}/models:refresh`, headers: AUTH }),
        app.inject({ method: 'POST', url: `/api/v1/provider-connections/${id}/models:refresh`, headers: AUTH }),
      ]);
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(upstreamCalls.n).toBe(1);
    });

    it('刷新失败（有 last-good 缓存）→ 200 stale=true + 缓存 models + refresh_error.kind', async () => {
      currentFetch = jsonFetch(500, {});
      const { id } = await seedConnection('openrouter');
      await seedModels(id, ['cached-model-a', 'cached-model-b'], new Date(Date.now() - 60_000));

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${id}/models:refresh`,
        headers: AUTH,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        models: Array<{ id: string }>;
        stale: boolean;
        refresh_error: { kind: string; message: string };
      };
      expect(body.stale).toBe(true);
      expect(body.models.map((m) => m.id)).toEqual(['cached-model-a', 'cached-model-b']);
      expect(body.refresh_error.kind).toBe('provider');
      expect(JSON.stringify(body)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(logMessages)).not.toContain(FAKE_KEY);
    });

    it('刷新失败（无缓存）错误映射：401→502、403→502、429→429、5xx→502、超时→504、网络→502、过大→502', async () => {
      const cases: Array<{ name: string; fetchImpl: typeof fetch; status: number; code: string }> = [
        { name: '401 auth', fetchImpl: jsonFetch(401, {}), status: 502, code: 'provider_error' },
        { name: '403 auth', fetchImpl: jsonFetch(403, {}), status: 502, code: 'provider_error' },
        { name: '429 rate_limit', fetchImpl: jsonFetch(429, {}), status: 429, code: 'rate_limit' },
        { name: '500 provider', fetchImpl: jsonFetch(500, {}), status: 502, code: 'provider_error' },
        { name: 'timeout', fetchImpl: hangingFetch(), status: 504, code: 'timeout' },
        { name: 'network', fetchImpl: networkErrorFetch(), status: 502, code: 'provider_error' },
        {
          name: 'too_large',
          fetchImpl: jsonFetch(200, { data: [{ id: 'x'.repeat(10_000) }] }),
          status: 502,
          code: 'provider_error',
        },
      ];

      for (const c of cases) {
        currentFetch = c.fetchImpl;
        const { id } = await seedConnection('openrouter');
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/provider-connections/${id}/models:refresh`,
          headers: AUTH,
        });
        expect(res.statusCode, `${c.name}: 期望 HTTP ${c.status}`).toBe(c.status);
        expect((res.json() as { error: { code: string } }).error.code, `${c.name}: 期望 code ${c.code}`).toBe(c.code);
        expect(JSON.stringify(res.json())).not.toContain(FAKE_KEY);
        // 每个 connection 用完即清，避免跨用例干扰
        await t.pool.query('TRUNCATE TABLE provider_connection, provider_model, audit_log RESTART IDENTITY CASCADE');
        upstreamCalls.n = 0;
        logMessages.length = 0;
      }
    });

    it('畸形 JSON（无缓存）→ 502 provider_error（JSON 解析失败，不误标凭据）', async () => {
      currentFetch = textFetch(200, 'this is not json at all');
      const { id } = await seedConnection('openrouter');
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${id}/models:refresh`,
        headers: AUTH,
      });
      expect(res.statusCode).toBe(502);
      expect((res.json() as { error: { code: string } }).error.code).toBe('provider_error');
    });

    it('connection 不存在 → 404；禁用 → 500（无审计写入）', async () => {
      const nf = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections/nope/models:refresh',
        headers: AUTH,
      });
      expect(nf.statusCode).toBe(404);

      const { id } = await seedConnection('openrouter', false);
      const disabled = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${id}/models:refresh`,
        headers: AUTH,
      });
      expect(disabled.statusCode).toBe(500);
      expect((disabled.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');

      const audit = new AuditLogRepository(t.db);
      expect(await audit.listByTarget('provider_connection', id)).toHaveLength(0);
    });
  });
});
