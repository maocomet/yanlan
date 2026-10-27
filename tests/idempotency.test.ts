import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { IdempotencyRecordRepository, type IdempotencyRecordRow } from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const IDEM_KEY = 'idem-test-key-1';
const IDEM_HEADER = { 'idempotency-key': IDEM_KEY };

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

interface BodyLike {
  resource?: { id?: string; name?: string; handler_execution_count?: number };
}

runIfDb('4.7 · Idempotency 基础设施（fixture route，chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  async function makeApp(nodeEnv: 'test' | 'production' = 'test', db = t.db) {
    const app = buildApp({ config: testConfig({ nodeEnv }), db, logger: false });
    return app;
  }

  it('Case 1：首次 key/body → 201，含 resource.id', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'first' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as BodyLike;
    expect(body.resource?.id).toBeTruthy();
    expect(body.resource?.name).toBe('first');
    await app.close();
  });

  it('Case 2：同 key 同 body → 重放原 201 + 原 response_snapshot（同一 id）', async () => {
    const app = await makeApp();
    const first = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'same' },
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();

    const replay = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'same' },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(firstBody); // 原 201 + 原 snapshot
    expect((replay.json() as BodyLike).resource?.name).toBe('same');

    const next = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, 'idempotency-key': 'idem-test-key-next' },
      payload: { name: 'next' },
    });
    expect(next.statusCode).toBe(201);
    expect((next.json() as BodyLike).resource?.handler_execution_count).toBe(2);
    await app.close();
  });

  it('Case 3：同 key 不同 body → 409 conflict 信封', async () => {
    const app = await makeApp();
    const first = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'v1' },
    });
    expect(first.statusCode).toBe(201);

    const conflict = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'v2-different' },
    });
    expect(conflict.statusCode).toBe(409);
    const errBody = conflict.json() as { error: { code: string } };
    expect(errBody.error.code).toBe('conflict');
    await app.close();
  });

  it('Case 4：模拟 app restart（新实例/新连接池）→ 仍从 DB 重放原 201 + 原 snapshot', async () => {
    // 实例 A：写入幂等记录
    const appA = await makeApp();
    const first = await appA.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'restart' },
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();
    await appA.close();

    // 实例 B：全新连接池（模拟重启，无进程内存），同库重放
    const t2 = await createTestDb(url!);
    const appB = await makeApp('test', t2.db);
    const replay = await appB.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'restart' },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(firstBody);
    await appB.close();
    await t2.pool.end();
  });

  it('Case 5a：expires_at < now → cleanup 删除过期记录', async () => {
    const repo = new IdempotencyRecordRepository(t.db);
    await repo.create({
      scope: 'POST /__test/idempotency-resource',
      idempotencyKey: 'expired-key',
      requestHash: 'h',
      resourceType: 'idempotency_test_resource',
      resourceId: 'r1',
      responseStatus: 201,
      responseSnapshot: { resource: { id: 'r1' } },
      expiresAt: new Date(Date.now() - 60 * 1000), // 已过期
    });
    expect(await countRows(t.pool, 'idempotency_record')).toBe(1);

    // cleanup（service/repository/脚本级）
    const { IdempotencyService } = await import('../src/idempotency/index.js');
    const service = new IdempotencyService(repo, 24);
    const deleted = await service.cleanup();
    expect(deleted).toBe(1);
    expect(await countRows(t.pool, 'idempotency_record')).toBe(0);
  });

  it('Case 5b：过期记录被当作新 key → 再次请求返回新 201（非重放）', async () => {
    const app = await makeApp();
    const first = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'expire-me' },
    });
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as BodyLike).resource?.id;

    // 把该记录置为过期
    await t.pool.query(`UPDATE idempotency_record SET expires_at = now() - interval '1 minute'`);

    const again = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'expire-me' },
    });
    expect(again.statusCode).toBe(201);
    const againId = (again.json() as BodyLike).resource?.id;
    expect(againId).toBeTruthy();
    expect(againId).not.toBe(firstId); // 不是重放，是新资源
    await app.close();
  });

  it('响应快照入库前脱敏：含 Secret 字段的响应 → 落库为 ***，无明文', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-secret-resource',
      headers: { ...AUTH, 'idempotency-key': 'secret-key' },
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    await app.close();

    const repo = new IdempotencyRecordRepository(t.db);
    const rec = await repo.findByScopeAndKey('POST /__test/idempotency-secret-resource', 'secret-key');
    expect(rec).toBeDefined();
    const snapshot = rec!.responseSnapshot as { resource?: { api_key?: string; token?: string } };
    expect(snapshot.resource?.api_key).toBe('***');
    expect(snapshot.resource?.token).toBe('***');
    expect(JSON.stringify(rec!.responseSnapshot)).not.toContain('sk-test-leak-value');
    expect(JSON.stringify(rec!.responseSnapshot)).not.toContain('tok-leak');
  });

  it('幂等记录落库字段完整（scope/key/request_hash/status/snapshot/expires_at）', async () => {
    const app = await makeApp();
    await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: { ...AUTH, ...IDEM_HEADER },
      payload: { name: 'fields' },
    });
    await app.close();

    const repo = new IdempotencyRecordRepository(t.db);
    const rec: IdempotencyRecordRow | undefined = await repo.findByScopeAndKey(
      'POST /__test/idempotency-resource',
      IDEM_KEY,
    );
    expect(rec).toBeDefined();
    expect(rec!.scope).toBe('POST /__test/idempotency-resource');
    expect(rec!.idempotencyKey).toBe(IDEM_KEY);
    expect(rec!.requestHash).toMatch(/^[0-9a-f]{64}$/); // sha256 hex
    expect(rec!.resourceType).toBe('idempotency_test_resource');
    expect(rec!.resourceId).toBeTruthy();
    expect(rec!.responseStatus).toBe(201);
    expect(rec!.responseSnapshot).toBeDefined();
    expect(rec!.expiresAt.getTime()).toBeGreaterThan(Date.now()); // 保留窗口内
  });

  it('未带 Idempotency-Key → 正常执行（幂等可选）', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: AUTH,
      payload: { name: 'no-key' },
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it('production + 注入 db：/__test/* 仍不可达（fixture 只在 test 注册）', async () => {
    const app = await makeApp('production');
    const res = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: AUTH,
      payload: { name: 'prod' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('4.7 · production 下 /__test/* 不可达（无 DB 依赖）', () => {
  it('nodeEnv=production：/__test/idempotency-resource → 404', async () => {
    const app = buildApp({ config: testConfig({ nodeEnv: 'production' }), logger: false });
    const res = await app.inject({
      method: 'POST',
      url: '/__test/idempotency-resource',
      headers: AUTH,
      payload: { name: 'prod' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
