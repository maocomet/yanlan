/**
 * 6.3 SearchProviderConfig 管理 API（chat_backend_test）：
 * POST（api_key 仅写不返）/ GET list / GET :id / PATCH（name/default_max_results/status/enabled，无 api_key 更新）/
 * POST :id/test（方案 A：零真实搜索）→ status 落库 / AuditLog 无 Secret / 非 tavily 400。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { AuditLogRepository, SearchProviderConfigRepository } from '../src/repository/index.js';
import { createSecretStore, type SecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const FAKE_KEY = 'tvly-test-1234567890abcdef';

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

runIfDb('6.3 · SearchProviderConfig 管理 API（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  async function makeApp() {
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  async function createConfig(app: Awaited<ReturnType<typeof makeApp>>) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/search-provider-configs',
      headers: AUTH,
      payload: { provider: 'tavily', name: 'Tavily 主', api_key: FAKE_KEY, default_max_results: 5 },
    });
    expect(res.statusCode).toBe(201);
    return res.json().search_provider_config as { id: string };
  }

  it('POST create → 201；api_key 仅写不返；GET list / :id DTO 无任何 Key 形态', async () => {
    const app = await makeApp();
    const created = await createConfig(app);
    // 创建响应 DTO：key_ref 为引用，无 api_key / ciphertext / 明文
    expect(created).toMatchObject({
      provider: 'tavily',
      name: 'Tavily 主',
      default_max_results: 5,
      status: 'untested',
      enabled: 1,
    });
    expect(JSON.stringify({ created })).not.toContain(FAKE_KEY);
    expect((created as { api_key?: string }).api_key).toBeUndefined();

    const list = await app.inject({ method: 'GET', url: '/api/v1/search-provider-configs', headers: AUTH });
    expect(list.statusCode).toBe(200);
    expect(list.json().search_provider_configs).toHaveLength(1);
    expect(JSON.stringify(list.json())).not.toContain(FAKE_KEY);

    const get = await app.inject({ method: 'GET', url: `/api/v1/search-provider-configs/${created.id}`, headers: AUTH });
    expect(get.json().search_provider_config.default_max_results).toBe(5);
    expect(JSON.stringify(get.json())).not.toContain(FAKE_KEY);
  });

  it('PATCH：name / default_max_results / status / enabled；不提供 api_key 更新；404', async () => {
    const app = await makeApp();
    const { id } = await createConfig(app);
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/search-provider-configs/${id}`,
      headers: AUTH,
      payload: { default_max_results: 10, enabled: false, status: 'ok' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().search_provider_config).toMatchObject({ default_max_results: 10, enabled: 0, status: 'ok' });

    const nf = await app.inject({
      method: 'PATCH',
      url: '/api/v1/search-provider-configs/nonexistent',
      headers: AUTH,
      payload: { name: 'x' },
    });
    expect(nf.statusCode).toBe(404);
  });

  it('POST :id/test（方案 A，零真实搜索）：→ status ok + DB 落 ok；AuditLog 无 Secret', async () => {
    const app = await makeApp();
    const { id } = await createConfig(app);
    const res = await app.inject({ method: 'POST', url: `/api/v1/search-provider-configs/${id}/test`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json().test.status).toBe('ok');
    const row = await new SearchProviderConfigRepository(t.db).findById(id);
    expect(row?.status).toBe('ok');
    const audits = await new AuditLogRepository(t.db).listByTarget('search_provider_config', id);
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(FAKE_KEY);
  });

  it('provider 非 tavily / 非法 default_max_results → 400', async () => {
    const app = await makeApp();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/search-provider-configs',
      headers: AUTH,
      payload: { provider: 'openrouter', name: 'x', api_key: 'k' },
    });
    expect(bad.statusCode).toBe(400);
    const badMax = await app.inject({
      method: 'POST',
      url: '/api/v1/search-provider-configs',
      headers: AUTH,
      payload: { provider: 'tavily', name: 'x', api_key: 'k', default_max_results: 0 },
    });
    expect(badMax.statusCode).toBe(400);
  });
});
