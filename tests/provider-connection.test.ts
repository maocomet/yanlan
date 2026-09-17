import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { AuditLogRepository, ProviderConnectionRepository } from '../src/repository/index.js';
import {
  createSecretStore,
  PROVIDER_CONNECTION_PROVIDERS,
  ProviderConnectionSecretService,
  SECRET_VERSION_PREFIX,
  testProviderConnection,
  type SecretStore,
} from '../src/secret/index.js';
import { toRuntimeSnapshot, type RuntimeSnapshot } from '../src/chat/types.js';
import { RUNTIME_TYPES } from '../src/runtime/registry.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
/** 测试用 32 字节主密钥（占位，非真实 Secret）。 */
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
/** 测试用假 OpenRouter Key（占位明文，断言只验证"不透出"，不依赖真实密钥）。 */
const FAKE_KEY = 'sk-or-test-1234567890abcdef';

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

/** 注入 fake fetch：status 数字 → 返回对应 HTTP 响应；函数 → 抛错（模拟网络故障）。 */
function fakeFetch(statusOrThrow: number | (() => never)): typeof fetch {
  return (async () => {
    if (typeof statusOrThrow === 'function') throw statusOrThrow();
    return {
      ok: statusOrThrow >= 200 && statusOrThrow < 300,
      status: statusOrThrow,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

/** 返回真实 Response（带 JSON body）——DeepSeek `/models` 真实结构 mock，作 Gate 2b Discovery 解析参考。 */
function jsonFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
}

/** DeepSeek 官方 `GET /models` 响应结构（api-docs.deepseek.com/api/list-models）：`data[]` 仅 id/object/owned_by。 */
function deepSeekModelsPayload(): unknown {
  return {
    object: 'list',
    data: [
      { id: 'deepseek-chat', object: 'model', owned_by: 'deepseek' },
      { id: 'deepseek-reasoner', object: 'model', owned_by: 'deepseek' },
    ],
  };
}

/** 尊重 AbortSignal：abort 前永不 resolve（连接测试超时场景）。 */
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
  }) as unknown as typeof fetch;
}

runIfDb('5.7 · ProviderConnection Secret persistence adapter + API（chat_backend_test）', () => {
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

  function makeService(fetchImpl?: typeof fetch): ProviderConnectionSecretService {
    return new ProviderConnectionSecretService(
      new ProviderConnectionRepository(t.db),
      secretStore,
      { fetchImpl, timeoutMs: 2000 },
    );
  }

  async function makeApp(fetchImpl?: typeof fetch) {
    return buildApp({
      config: testConfig(),
      db: t.db,
      secretStore,
      providerConnectionService: makeService(fetchImpl),
      logger: false,
    });
  }

  describe('通用 provider_connection Secret persistence adapter（服务层）', () => {
    it('create → encrypt→decrypt 往返：getDecryptedApiKey 还原原始 Key', async () => {
      const svc = makeService();
      const row = await svc.create({ provider: 'openrouter', name: 'OR', apiKey: FAKE_KEY });
      expect(await svc.getDecryptedApiKey(row)).toBe(FAKE_KEY);
    });

    it('create/update 只持久化官方 canonical URL；DeepSeek /v1 legacy alias 仅在内存归一', async () => {
      const svc = makeService();
      const deepseek = await svc.create({
        provider: 'deepseek',
        name: 'DS',
        apiKey: FAKE_KEY,
        baseUrl: 'https://api.deepseek.com/v1/',
      });
      expect(deepseek.baseUrl).toBe('https://api.deepseek.com');
      expect((await new ProviderConnectionRepository(t.db).findById(deepseek.id))!.baseUrl)
        .toBe('https://api.deepseek.com');

      const updated = await svc.update(deepseek.id, { baseUrl: 'https://api.deepseek.com/' });
      expect(updated!.baseUrl).toBe('https://api.deepseek.com');
      await expect(svc.update(deepseek.id, { baseUrl: 'https://127.0.0.1' }))
        .rejects.toMatchObject({ code: 'validation_error' });
      expect((await new ProviderConnectionRepository(t.db).findById(deepseek.id))!.baseUrl)
        .toBe('https://api.deepseek.com');
    });

    it('历史非法 endpoint 在解密与 outbound 前 fail-closed', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      const dirty = await repo.create({
        provider: 'openrouter',
        name: 'dirty',
        baseUrl: 'http://127.0.0.1',
        apiKeyCiphertext: Buffer.from('not-decrypted'),
        keyRef: 'openrouter:sk_dirty_endpoint',
        status: 'untested',
        enabled: 1,
      });
      const decrypt = vi.spyOn(secretStore, 'decrypt');
      const outbound = vi.fn(async () => new Response('{}', { status: 200 }));
      const svc = makeService(outbound as typeof fetch);

      await expect(svc.testConnection(dirty.id)).rejects.toMatchObject({ code: 'provider_unconfigured' });
      expect(decrypt).not.toHaveBeenCalled();
      expect(outbound).not.toHaveBeenCalled();
      decrypt.mockRestore();
    });

    it('密文落库不透明文：api_key_ciphertext 为 BYTEA(Buffer)，key_ref 唯一指向本行', async () => {
      const svc = makeService();
      const row = await svc.create({ provider: 'openrouter', name: 'OR', apiKey: FAKE_KEY });
      expect(row.apiKeyCiphertext).toBeInstanceOf(Buffer);
      expect(row.apiKeyCiphertext.toString('utf8')).not.toContain(FAKE_KEY);
      expect(row.keyRef).toMatch(new RegExp(`^openrouter:${SECRET_VERSION_PREFIX}${row.id}$`));
      // 重新读取仍为密文
      const loaded = await svc.findById(row.id);
      expect(loaded!.apiKeyCiphertext.toString('utf8')).not.toContain(FAKE_KEY);
    });

    it('连接测试用同一 adapter：openrouter + fake ok → status=ok', async () => {
      const svc = makeService(fakeFetch(200));
      const row = await svc.create({ provider: 'openrouter', name: 'OR', apiKey: FAKE_KEY });
      const { result } = await svc.testConnection(row.id);
      expect(result.status).toBe('ok');
      expect((await svc.findById(row.id))!.status).toBe('ok');
    });

    it('create：空 api_key / 空 name / 非法 provider / 非法 base_url → validation_error', async () => {
      const svc = makeService();
      await expect(svc.create({ provider: 'openrouter', name: 'x', apiKey: '  ' })).rejects.toMatchObject({
        code: 'validation_error',
      });
      await expect(svc.create({ provider: 'openrouter', name: '  ', apiKey: 'k' })).rejects.toMatchObject({
        code: 'validation_error',
      });
      await expect(svc.create({ provider: 'hacker' as never, name: 'x', apiKey: 'k' })).rejects.toMatchObject({
        code: 'validation_error',
      });
      await expect(
        svc.create({ provider: 'openrouter', name: 'x', apiKey: 'k', baseUrl: 'not-a-url' }),
      ).rejects.toMatchObject({ code: 'validation_error' });
    });

    it('连接测试失败路径：401 → error（认证失败）；网络异常 → error；5xx → error', async () => {
      for (const [fetchImpl, expectDetail] of [
        [fakeFetch(401), '认证失败'],
        [fakeFetch(500), 'Provider 服务错误'],
        [fakeFetch(() => {
          throw new Error('network down');
        }), '连接失败'],
      ] as const) {
        const svc = makeService(fetchImpl);
        const row = await svc.create({ provider: 'openrouter', name: 'OR', apiKey: FAKE_KEY });
        const { result } = await svc.testConnection(row.id);
        expect(result.status).toBe('error');
        expect(result.detail).toContain(expectDetail);
        expect((await svc.findById(row.id))!.status).toBe('error');
      }
    });

    it('连接测试失败映射不泄漏 Key（detail 不含明文）', async () => {
      const svc = makeService(fakeFetch(401));
      const row = await svc.create({ provider: 'openrouter', name: 'OR', apiKey: FAKE_KEY });
      const { result } = await svc.testConnection(row.id);
      expect(result.detail).not.toContain(FAKE_KEY);
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    });

    it('GLM 连接测试（5.9 接入，capability probe）：fake 200 ok / 401 error（不泄漏 Key）/ 404 indeterminate（不覆盖 DB 状态）', async () => {
      const svc = makeService(fakeFetch(200));
      const row = await svc.create({ provider: 'glm', name: 'GLM', apiKey: FAKE_KEY });
      const { result } = await svc.testConnection(row.id);
      expect(result.status).toBe('ok');
      expect((await svc.findById(row.id))!.status).toBe('ok');

      const bad = makeService(fakeFetch(401));
      const rowBad = await bad.create({ provider: 'glm', name: 'GLM', apiKey: FAKE_KEY });
      const rBad = await bad.testConnection(rowBad.id);
      expect(rBad.result.status).toBe('error');
      expect(rBad.result.detail).toContain('认证失败');
      expect(rBad.result.detail).not.toContain(FAKE_KEY);

      // 404（/models 未确认）→ indeterminate：不覆盖 DB 状态（保留 untested，不得把有效凭据标成 error）
      const probe = makeService(fakeFetch(404));
      const rowProbe = await probe.create({ provider: 'glm', name: 'GLM', apiKey: FAKE_KEY });
      const rProbe = await probe.testConnection(rowProbe.id);
      expect(rProbe.result.status).toBe('error');
      expect(rProbe.result.indeterminate).toBe(true);
      expect(rProbe.result.detail).toContain('不作为凭据判定');
      expect((await probe.findById(rowProbe.id))!.status).toBe('untested');
    });

    it('解密失败（密文损坏）→ status=error，不外泄异常', async () => {
      const svc = makeService(fakeFetch(200));
      const row = await new ProviderConnectionRepository(t.db).create({
        provider: 'openrouter',
        name: 'corrupt',
        apiKeyCiphertext: Buffer.from('not-a-valid-envelope'),
        keyRef: 'openrouter:sk_corrupt',
        status: 'untested',
        enabled: 1,
      });
      const { result } = await svc.testConnection(row.id);
      expect(result.status).toBe('error');
    });

    it('testProviderConnection 独立可用：GLM 分支 → fake 200 ok / fake 401 error / fake 404 indeterminate', async () => {
      const ok = await testProviderConnection({ provider: 'glm', baseUrl: null }, 'k', { fetchImpl: fakeFetch(200) });
      expect(ok.status).toBe('ok');
      const bad = await testProviderConnection({ provider: 'glm', baseUrl: null }, 'k', { fetchImpl: fakeFetch(401) });
      expect(bad.status).toBe('error');
      expect(bad.detail).not.toContain('k');
      const probe = await testProviderConnection({ provider: 'glm', baseUrl: null }, 'k', { fetchImpl: fakeFetch(404) });
      expect(probe.status).toBe('error');
      expect(probe.indeterminate).toBe(true);
      expect(probe.detail).not.toContain('k');
    });
  });

  describe('ProviderConnection HTTP API', () => {
    it('POST /provider-connections → 201；响应无 api_key / ciphertext，含 key_ref', async () => {
      const app = await makeApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'OR 主连接', api_key: FAKE_KEY },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json() as { provider_connection: Record<string, unknown> };
      const pc = body.provider_connection;
      expect(pc.id).toBeTruthy();
      expect(pc.provider).toBe('openrouter');
      expect(pc.key_ref).toMatch(new RegExp(`^openrouter:${SECRET_VERSION_PREFIX}`));
      expect(pc.status).toBe('untested');
      expect(JSON.stringify(body)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(body)).not.toContain('api_key_ciphertext');
      await app.close();
    });

    it('POST 空 api_key → 400；provider 非法 → 400', async () => {
      const app = await makeApp();
      const r1 = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'x', api_key: '   ' },
      });
      expect(r1.statusCode).toBe(400);
      const r2 = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'hacker', name: 'x', api_key: 'k' },
      });
      expect(r2.statusCode).toBe(400);
      await app.close();
    });

    it('GET list / GET :id → DTO 无 Key；404 合理', async () => {
      const app = await makeApp();
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'OR', api_key: FAKE_KEY },
      });
      const id = (created.json() as { provider_connection: { id: string } }).provider_connection.id;

      const list = await app.inject({ method: 'GET', url: '/api/v1/provider-connections', headers: AUTH });
      expect(list.statusCode).toBe(200);
      const listBody = JSON.stringify(list.json());
      expect(listBody).not.toContain(FAKE_KEY);
      expect(listBody).not.toContain('ciphertext');

      const one = await app.inject({ method: 'GET', url: `/api/v1/provider-connections/${id}`, headers: AUTH });
      expect(one.statusCode).toBe(200);
      expect(JSON.stringify(one.json())).not.toContain(FAKE_KEY);

      const nf = await app.inject({ method: 'GET', url: '/api/v1/provider-connections/no-such', headers: AUTH });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });

    it('历史非法 endpoint 的管理读取脱敏且可修复；严格出站在解密和网络前拒绝', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      const svc = makeService();
      const legal = await svc.create({ provider: 'openrouter', name: 'legal', apiKey: FAKE_KEY });
      const dirty = await svc.create({ provider: 'deepseek', name: 'dirty', apiKey: FAKE_KEY });
      const rawIllegalUrl = 'http://127.0.0.1:9999/private';
      await repo.update(dirty.id, { baseUrl: rawIllegalUrl });

      const decrypt = vi.spyOn(secretStore, 'decrypt');
      const outbound = vi.fn(async () => new Response('{}', { status: 200 }));
      const app = await makeApp(outbound as typeof fetch);

      const list = await app.inject({ method: 'GET', url: '/api/v1/provider-connections', headers: AUTH });
      expect(list.statusCode).toBe(200);
      const listed = (list.json() as {
        provider_connections: Array<{ id: string; base_url: string | null; endpoint_valid: boolean }>;
      }).provider_connections;
      expect(listed.find((row) => row.id === legal.id)).toMatchObject({
        base_url: 'https://openrouter.ai/api/v1',
        endpoint_valid: true,
      });
      expect(listed.find((row) => row.id === dirty.id)).toMatchObject({ base_url: null, endpoint_valid: false });
      expect(JSON.stringify(list.json())).not.toContain(rawIllegalUrl);

      const detail = await app.inject({
        method: 'GET',
        url: `/api/v1/provider-connections/${dirty.id}`,
        headers: AUTH,
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({ provider_connection: { base_url: null, endpoint_valid: false } });
      expect(JSON.stringify(detail.json())).not.toContain(rawIllegalUrl);

      const blockedTest = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${dirty.id}/test`,
        headers: AUTH,
      });
      expect(blockedTest.statusCode).toBe(500);
      expect((blockedTest.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
      expect(decrypt).not.toHaveBeenCalled();
      expect(outbound).not.toHaveBeenCalled();

      const nameOnly = await app.inject({
        method: 'PATCH',
        url: `/api/v1/provider-connections/${dirty.id}`,
        headers: AUTH,
        payload: { name: 'still dirty' },
      });
      expect(nameOnly.statusCode).toBe(400);

      const repaired = await app.inject({
        method: 'PATCH',
        url: `/api/v1/provider-connections/${dirty.id}`,
        headers: AUTH,
        payload: { base_url: 'https://api.deepseek.com/v1/', name: 'repaired', enabled: true },
      });
      expect(repaired.statusCode).toBe(200);
      expect(repaired.json()).toMatchObject({
        provider_connection: {
          name: 'repaired',
          base_url: 'https://api.deepseek.com',
          endpoint_valid: true,
          enabled: 1,
        },
      });
      expect((await repo.findById(dirty.id))!.baseUrl).toBe('https://api.deepseek.com');

      const repairedTest = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${dirty.id}/test`,
        headers: AUTH,
      });
      expect(repairedTest.statusCode).toBe(200);
      expect(decrypt).toHaveBeenCalledTimes(1);
      expect(outbound).toHaveBeenCalledTimes(1);

      const auditRows = await new AuditLogRepository(t.db).listByTarget('provider_connection', dirty.id);
      expect(auditRows.some((row) => row.action === 'provider_connection.update')).toBe(true);
      expect(JSON.stringify(auditRows)).not.toContain(rawIllegalUrl);
      decrypt.mockRestore();
      await app.close();
    });

    it('历史非法 endpoint 可安全禁用，但不得仅改字段或无修复地重新启用', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      const svc = makeService();
      const dirty = await svc.create({ provider: 'glm', name: 'dirty', apiKey: FAKE_KEY });
      const rawIllegalUrl = 'https://example.invalid/provider';
      await repo.update(dirty.id, { baseUrl: rawIllegalUrl });
      const app = await makeApp();

      const disabled = await app.inject({
        method: 'PATCH',
        url: `/api/v1/provider-connections/${dirty.id}`,
        headers: AUTH,
        payload: { enabled: false, name: 'disabled dirty' },
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json()).toMatchObject({
        provider_connection: { name: 'disabled dirty', enabled: 0, base_url: null, endpoint_valid: false },
      });

      const reenable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/provider-connections/${dirty.id}`,
        headers: AUTH,
        payload: { enabled: true },
      });
      expect(reenable.statusCode).toBe(400);
      expect(JSON.stringify(reenable.json())).not.toContain(rawIllegalUrl);

      const auditRows = await new AuditLogRepository(t.db).listByTarget('provider_connection', dirty.id);
      expect(JSON.stringify(auditRows)).not.toContain(rawIllegalUrl);
      await app.close();
    });

    it('PATCH 软下 enabled=0 / status；404 合理', async () => {
      const app = await makeApp();
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'OR', api_key: FAKE_KEY },
      });
      const id = (created.json() as { provider_connection: { id: string } }).provider_connection.id;

      const patch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/provider-connections/${id}`,
        headers: AUTH,
        payload: { enabled: 0 },
      });
      expect(patch.statusCode).toBe(200);
      expect((patch.json() as { provider_connection: { enabled: number } }).provider_connection.enabled).toBe(0);

      const nf = await app.inject({
        method: 'PATCH',
        url: '/api/v1/provider-connections/no-such',
        headers: AUTH,
        payload: { enabled: 1 },
      });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });

    it('POST :id/test（fake ok）→ status=ok，连接 status 落库为 ok', async () => {
      const app = await makeApp(fakeFetch(200));
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'OR', api_key: FAKE_KEY },
      });
      const id = (created.json() as { provider_connection: { id: string } }).provider_connection.id;

      const test = await app.inject({ method: 'POST', url: `/api/v1/provider-connections/${id}/test`, headers: AUTH });
      expect(test.statusCode).toBe(200);
      const body = test.json() as { test: { status: string }; provider_connection: { status: string } };
      expect(body.test.status).toBe('ok');
      expect(body.provider_connection.status).toBe('ok');
      await app.close();
    });

    it('AuditLog：create/test 写审计，before/after 无 Secret 明文', async () => {
      const app = await makeApp(fakeFetch(200));
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'openrouter', name: 'OR', api_key: FAKE_KEY },
      });
      const id = (created.json() as { provider_connection: { id: string } }).provider_connection.id;
      await app.inject({ method: 'POST', url: `/api/v1/provider-connections/${id}/test`, headers: AUTH });

      const audit = new AuditLogRepository(t.db);
      const rows = await audit.listByTarget('provider_connection', id);
      const joined = JSON.stringify(rows);
      expect(joined).not.toContain(FAKE_KEY);
      expect(joined).not.toContain('ciphertext');
      expect(rows.some((r) => r.action === 'provider_connection.create')).toBe(true);
      expect(rows.some((r) => r.action === 'provider_connection.test')).toBe(true);
      await app.close();
    });
  });

  describe('Secret snapshot 生命周期（5.7 Review A）', () => {
    it('同 provider 两个 connection 的 secret_ref 不同（唯一）', async () => {
      const svc = makeService();
      const c1 = await svc.create({ provider: 'openrouter', name: 'c1', apiKey: 'sk-rot-a-111' });
      const c2 = await svc.create({ provider: 'openrouter', name: 'c2', apiKey: 'sk-rot-b-222' });
      expect(c1.keyRef).not.toBe(c2.keyRef);
      expect(c1.keyRef).toMatch(new RegExp(`^openrouter:${SECRET_VERSION_PREFIX}`));
      expect(c2.keyRef).toMatch(new RegExp(`^openrouter:${SECRET_VERSION_PREFIX}`));
      expect(await svc.getDecryptedApiKey(c1)).toBe('sk-rot-a-111');
      expect(await svc.getDecryptedApiKey(c2)).toBe('sk-rot-b-222');
    });

    it('旋转 Key（新建连接）→ 新 secret_ref；旧 Generation snapshot 的 key_ref 仍解析旧 Key', async () => {
      const svc = makeService();
      const KEY_A = 'sk-rot-key-a-aaaa';
      const KEY_B = 'sk-rot-key-b-bbbb';
      // KEY_A → 连接 A；G1 snapshot 冻结 key_ref=ref_A（复用 5.3 toRuntimeSnapshot 真实冻结路径）
      const connA = await svc.create({ provider: 'openrouter', name: 'A', apiKey: KEY_A });
      const runtimeConfigRow = {
        id: 'rc-g1',
        agentId: 'agent-g1',
        runtimeType: 'openrouter',
        model: 'm',
        params: {},
        capabilities: {},
        providerConnectionId: connA.id,
        externalRuntimeConfigId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never;
      const snapG1 = toRuntimeSnapshot(runtimeConfigRow, { kind: 'provider', connection: connA });
      expect(snapG1.key_ref).toBe(connA.keyRef);
      expect(snapG1.key_ref).not.toContain(KEY_A); // 快照不存明文

      // rotate：新建连接 B（KEY_B），新 secret_ref
      const connB = await svc.create({ provider: 'openrouter', name: 'B', apiKey: KEY_B });
      expect(connB.keyRef).not.toBe(connA.keyRef);
      expect(await svc.getDecryptedApiKey(connB)).toBe(KEY_B);

      // G1 retry 用 snapshot 原 key_ref → 旧连接不可变密文 → 仍解析 KEY_A（不跟随 connB）
      expect(await svc.resolveApiKeyByRef(snapG1.key_ref!)).toBe(KEY_A);
      // 新 Generation（绑定 connB）用 KEY_B
      expect(await svc.resolveApiKeyByRef(connB.keyRef)).toBe(KEY_B);
      // 旧连接密文未被覆盖（不可变）
      expect(await svc.getDecryptedApiKey(connA)).toBe(KEY_A);
    });

    it('旋转后旧连接仍 enabled → retry/历史 snapshot 解析 KEY_A（撤销门禁放行）', async () => {
      const svc = makeService();
      const KEY_A = 'sk-rot-key-a-aaaa';
      const KEY_B = 'sk-rot-key-b-bbbb';
      const connA = await svc.create({ provider: 'openrouter', name: 'A', apiKey: KEY_A });
      await svc.create({ provider: 'openrouter', name: 'B', apiKey: KEY_B }); // rotate → 新 ref
      const runtimeConfigRow = {
        id: 'rc-g1',
        agentId: 'agent-g1',
        runtimeType: 'openrouter',
        model: 'm',
        params: {},
        capabilities: {},
        providerConnectionId: connA.id,
        externalRuntimeConfigId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never;
      const snapG1 = toRuntimeSnapshot(runtimeConfigRow, { kind: 'provider', connection: connA });
      // 旧连接仍 enabled（创建默认 1，未被软下）→ 门禁放行：retry/历史 execution 用 snapshot 原 key_ref 解析 KEY_A（不跟随 connB）
      expect(connA.enabled).toBe(1);
      expect(await svc.resolveApiKeyByRef(snapG1.key_ref!)).toBe(KEY_A);
      expect(await svc.resolveApiKeyByRefOrThrow(snapG1.key_ref!)).toBe(KEY_A);
    });

    it('disable 旧连接 → retry/execute 零 outbound + 明确配置错误（fail-closed）', async () => {
      const svc = makeService();
      const KEY_A = 'sk-rot-key-a-aaaa';
      const connA = await svc.create({ provider: 'openrouter', name: 'A', apiKey: KEY_A });
      const runtimeConfigRow = {
        id: 'rc-g1',
        agentId: 'agent-g1',
        runtimeType: 'openrouter',
        model: 'm',
        params: {},
        capabilities: {},
        providerConnectionId: connA.id,
        externalRuntimeConfigId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never;
      const snapG1 = toRuntimeSnapshot(runtimeConfigRow, { kind: 'provider', connection: connA });
      const refA = snapG1.key_ref!;

      // 撤销：软下 enabled=0；ciphertext / key_ref 历史仍保留（不物理删除）
      await svc.update(connA.id, { enabled: false });
      const loaded = await svc.findById(connA.id);
      expect(loaded!.enabled).toBe(0);
      expect(loaded!.keyRef).toBe(connA.keyRef); // key_ref 历史保留
      expect(loaded!.apiKeyCiphertext).toBeInstanceOf(Buffer); // 密文历史保留

      // fail-closed 原始解析：disabled → undefined（不得用于真实 Runtime 出站）
      expect(await svc.resolveApiKeyByRef(refA)).toBeUndefined();
      // 明确配置错误：runtime 执行解析抛 provider_unconfigured
      await expect(svc.resolveApiKeyByRefOrThrow(refA)).rejects.toMatchObject({ code: 'provider_unconfigured' });

      // 零 outbound：execution 只有拿到 key 才允许 fetch；门禁在 outbound 前拦截
      const fetchSpy = vi.fn(() => Promise.resolve({ ok: true, status: 200 }));
      try {
        const key = await svc.resolveApiKeyByRefOrThrow(refA);
        fetchSpy(`https://openrouter.ai/api/v1/models?key=${encodeURIComponent(key)}`); // 永不执行
      } catch {
        // fail-closed：不产生网络请求
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('新连接 KEY_B 不受旧连接 revoke 影响', async () => {
      const svc = makeService();
      const KEY_A = 'sk-rot-key-a-aaaa';
      const KEY_B = 'sk-rot-key-b-bbbb';
      const connA = await svc.create({ provider: 'openrouter', name: 'A', apiKey: KEY_A });
      const connB = await svc.create({ provider: 'openrouter', name: 'B', apiKey: KEY_B });
      await svc.update(connA.id, { enabled: false }); // 撤销旧连接
      // 新连接 KEY_B 正常：ref 解析 + 明确解析均放行（enabled=1）
      expect(await svc.resolveApiKeyByRef(connB.keyRef)).toBe(KEY_B);
      expect(await svc.resolveApiKeyByRefOrThrow(connB.keyRef)).toBe(KEY_B);
      // 旧连接仍 fail-closed
      expect(await svc.resolveApiKeyByRef(connA.keyRef)).toBeUndefined();
    });

    it('resolveApiKeyByRef：非法 ref / 不存在的连接 → undefined（fail-closed）', async () => {
      const svc = makeService();
      expect(await svc.resolveApiKeyByRef('bad-ref')).toBeUndefined();
      expect(await svc.resolveApiKeyByRef('openrouter:sk_no-such-connection')).toBeUndefined();
    });
  });

  describe('Gate 2a · provider=deepseek 连接创建 / 校验 / 连接测试 / 枚举同步', () => {
    /** 测试用假 DeepSeek Key（占位明文，断言只验证"不透出"）。 */
    const DS_KEY = 'sk-deepseek-test-1234567890abcdef';

    it('create deepseek → encrypt→decrypt 往返；key_ref = deepseek:sk_<id>；密文不透明文', async () => {
      const svc = makeService();
      const row = await svc.create({ provider: 'deepseek', name: 'DS', apiKey: DS_KEY });
      expect(await svc.getDecryptedApiKey(row)).toBe(DS_KEY);
      expect(row.keyRef).toMatch(new RegExp(`^deepseek:${SECRET_VERSION_PREFIX}${row.id}$`));
      expect(row.apiKeyCiphertext.toString('utf8')).not.toContain(DS_KEY);
    });

    it('create deepseek 校验：空 api_key / 非法 base_url → validation_error', async () => {
      const svc = makeService();
      await expect(svc.create({ provider: 'deepseek', name: 'x', apiKey: '  ' })).rejects.toMatchObject({
        code: 'validation_error',
      });
      await expect(
        svc.create({ provider: 'deepseek', name: 'x', apiKey: 'k', baseUrl: 'ftp://bad' }),
      ).rejects.toMatchObject({ code: 'validation_error' });
    });

    it('HTTP POST /provider-connections provider=deepseek → 201；DTO 无 Key；key_ref 前缀 deepseek', async () => {
      const app = await makeApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'deepseek', name: 'DS 主连接', api_key: DS_KEY },
      });
      expect(res.statusCode).toBe(201);
      const pc = (res.json() as { provider_connection: Record<string, unknown> }).provider_connection;
      expect(pc.provider).toBe('deepseek');
      expect(pc.key_ref).toMatch(new RegExp(`^deepseek:${SECRET_VERSION_PREFIX}`));
      expect(JSON.stringify(res.json())).not.toContain(DS_KEY);
      expect(JSON.stringify(res.json())).not.toContain('api_key_ciphertext');
      await app.close();
    });

    it('连接测试 fake 200（DeepSeek /models 真实结构 mock）→ ok；DB status=ok', async () => {
      const svc = makeService(jsonFetch(200, deepSeekModelsPayload()));
      const row = await svc.create({ provider: 'deepseek', name: 'DS', apiKey: DS_KEY });
      const { result } = await svc.testConnection(row.id);
      expect(result.status).toBe('ok');
      expect((await svc.findById(row.id))!.status).toBe('ok');
    });

    it('连接测试 401/403 → 明确凭据错误；429/5xx → error 可稍后重试；不泄漏 Key', async () => {
      for (const [fetchImpl, expectDetail] of [
        [fakeFetch(401), '认证失败'],
        [fakeFetch(403), '无权限'],
        [fakeFetch(429), '限流'],
        [fakeFetch(500), '服务错误'],
        [fakeFetch(503), '服务错误'],
      ] as const) {
        const svc = makeService(fetchImpl);
        const row = await svc.create({ provider: 'deepseek', name: 'DS', apiKey: DS_KEY });
        const { result } = await svc.testConnection(row.id);
        expect(result.status).toBe('error');
        expect(result.detail).toContain(expectDetail);
        expect(result.detail).not.toContain(DS_KEY);
        expect(JSON.stringify(result)).not.toContain(DS_KEY);
        // 429/5xx 保留可重试语义（detail 提示"可稍后重试"，不误判为凭据失效）
        if (expectDetail === '限流' || expectDetail === '服务错误') {
          expect(result.detail).toContain('可稍后重试');
        }
      }
    });

    it('testProviderConnection 独立：deepseek 超时 → 连接超时可稍后重试；网络 → 连接失败可稍后重试', async () => {
      const timeout = await testProviderConnection({ provider: 'deepseek', baseUrl: null }, 'k', {
        fetchImpl: hangingFetch(),
        timeoutMs: 50,
      });
      expect(timeout.status).toBe('error');
      expect(timeout.detail).toContain('连接超时');
      expect(timeout.detail).toContain('可稍后重试');
      expect(timeout.detail).not.toContain('k');

      const network = await testProviderConnection({ provider: 'deepseek', baseUrl: null }, 'k', {
        fetchImpl: fakeFetch(() => {
          throw new Error('network down');
        }),
      });
      expect(network.status).toBe('error');
      expect(network.detail).toContain('连接失败');
      expect(network.detail).toContain('可稍后重试');
      expect(network.detail).not.toContain('k');
    });

    it('枚举同步：PROVIDER_CONNECTION_PROVIDERS / RUNTIME_TYPES 含 deepseek；RuntimeSnapshot 接受 deepseek', () => {
      expect(PROVIDER_CONNECTION_PROVIDERS).toContain('deepseek');
      expect(RUNTIME_TYPES).toContain('deepseek');
      // 类型级校验（编译期）：runtime_type union 接受 deepseek（构造合法快照）
      const snap: RuntimeSnapshot = { runtime_type: 'deepseek', model: 'deepseek-chat', params: {}, capabilities: {} };
      expect(snap.runtime_type).toBe('deepseek');
    });
  });
});
