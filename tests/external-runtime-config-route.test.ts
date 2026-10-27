/**
 * 7.3 External Runtime 配置管理 API（chat_backend_test，app.inject 全链路）：
 * POST 创建（auth_token 仅写不返，DTO 无明文/密文）/ GET list/:id / PATCH（无 token，auth_token 显式拒绝 400）/
 * base_url http(s) 校验 / POST :id/test（方案 A 零网络）/ GET :id/status（adapter.status() 只读，Mock 本地）/
 * GET :id/quota（supported / unsupported 均非失败）/ 写操作 AuditLog（无 Secret）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import type { AppConfig } from '../src/config/types.js';
import { AuditLogRepository, ExternalRuntimeConfigRepository } from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const EXTERNAL_TOKEN = 'external-route-test-token-c3d8';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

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

runIfDb('7.3 · External Runtime 配置管理 API（chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockExternalRuntimeServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  async function makeApp() {
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore: new InMemorySecretStore(KEY_B64),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  it('POST 创建：201；DTO 含 auth_token_ref 但不含明文/密文；AuditLog 记录', async () => {
    const app = await makeApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'mock-ext', base_url: 'http://127.0.0.1:9999/v1', auth_token: EXTERNAL_TOKEN, capabilities: { streaming: true } },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      const row = body.external_runtime;
      expect(row.id).toBeDefined();
      expect(row.auth_token_ref).toMatch(/^external:sk_/);
      expect(row.capabilities).toEqual({ streaming: true });
      expect(row.status).toBe('unknown');
      expect(row.enabled).toBe(1);
      // 任何 token 形态都不出现在响应
      const json = JSON.stringify(body);
      expect(json).not.toContain(EXTERNAL_TOKEN);
      expect(json).not.toContain('auth_token_ciphertext');
      expect(json).not.toContain('ciphertext');
      // DB 落密文（BYTEA 不透明文）
      const stored = await new ExternalRuntimeConfigRepository(t.db).findById(row.id);
      expect(stored!.authTokenCiphertext).toBeInstanceOf(Buffer);
      expect(stored!.authTokenCiphertext!.toString('utf8')).not.toContain(EXTERNAL_TOKEN);
      // AuditLog 无 Secret
      const logs = await new AuditLogRepository(t.db).listByTarget('external_runtime_config', row.id);
      expect(logs.map((l) => l.action)).toContain('external_runtime.create');
      expect(JSON.stringify(logs.map((l) => l.after))).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });

  it('GET list / GET :id：DTO 无 token；404 未知 id', async () => {
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'list-me', base_url: 'http://127.0.0.1:9999', auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;

      const list = await app.inject({ method: 'GET', url: '/api/v1/external-runtimes', headers: AUTH });
      expect(list.statusCode).toBe(200);
      expect(list.json().external_runtimes.map((r: { name: string }) => r.name)).toContain('list-me');
      expect(JSON.stringify(list.json())).not.toContain(EXTERNAL_TOKEN);

      const one = await app.inject({ method: 'GET', url: `/api/v1/external-runtimes/${id}`, headers: AUTH });
      expect(one.statusCode).toBe(200);
      expect(one.json().external_runtime.id).toBe(id);

      const nf = await app.inject({ method: 'GET', url: '/api/v1/external-runtimes/nonexistent', headers: AUTH });
      expect(nf.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('base_url 非法 → 400；auth_token 缺 → 400', async () => {
    const app = await makeApp();
    try {
      const badUrl = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'x', base_url: 'not-a-url', auth_token: EXTERNAL_TOKEN },
      });
      expect(badUrl.statusCode).toBe(400);
      expect(badUrl.json().error.code).toBe('validation_error');

      const noToken = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'x', base_url: 'http://127.0.0.1:9', auth_token: '' },
      });
      expect(noToken.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('PATCH：name/base_url/capabilities/status/enabled 可改；携带 auth_token → 400 显式拒绝', async () => {
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'patch-me', base_url: 'http://127.0.0.1:9999', auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;

      const patched = await app.inject({
        method: 'PATCH',
        url: `/api/v1/external-runtimes/${id}`,
        headers: AUTH,
        payload: { name: 'patched', base_url: 'http://127.0.0.1:8888/v1', capabilities: { x: 1 }, status: 'ok', enabled: false },
      });
      expect(patched.statusCode).toBe(200);
      const row = patched.json().external_runtime;
      expect(row.name).toBe('patched');
      expect(row.base_url).toBe('http://127.0.0.1:8888/v1');
      expect(row.enabled).toBe(0);
      expect(row.auth_token_ref).toMatch(/^external:sk_/);

      // auth_token 显式拒绝（Secret version 不可变）
      const withToken = await app.inject({
        method: 'PATCH',
        url: `/api/v1/external-runtimes/${id}`,
        headers: AUTH,
        payload: { auth_token: 'should-not-work' },
      });
      expect(withToken.statusCode).toBe(400);

      // AuditLog update 无 Secret
      const logs = await new AuditLogRepository(t.db).listByTarget('external_runtime_config', id);
      expect(logs.map((l) => l.action)).toContain('external_runtime.update');
      expect(JSON.stringify(logs)).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });

  it('POST :id/test：方案 A 零网络 → ok 并落库 status=ok', async () => {
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'test-me', base_url: 'http://127.0.0.1:9', auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;
      // 即使 base_url 不可达，方案 A 也只做 ref + decrypt + enabled，零网络 → ok
      const test = await app.inject({ method: 'POST', url: `/api/v1/external-runtimes/${id}/test`, headers: AUTH });
      expect(test.statusCode).toBe(200);
      expect(test.json().test.status).toBe('ok');
      expect(JSON.stringify(test.json())).not.toContain(EXTERNAL_TOKEN);
      expect((await new ExternalRuntimeConfigRepository(t.db).findById(id))?.status).toBe('ok');
    } finally {
      await app.close();
    }
  });

  it('GET :id/status：adapter.status() 只读（Mock 本地）→ ok；quota supported', async () => {
    mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'normal', quota: 'supported' });
    await mock.start();
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'status-me', base_url: mock.baseUrl, auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;

      const status = await app.inject({ method: 'GET', url: `/api/v1/external-runtimes/${id}/status`, headers: AUTH });
      expect(status.statusCode).toBe(200);
      expect(status.json().status.status).toBe('ok');
      expect(status.json().status.service).toBe('mock-external-runtime');

      const quota = await app.inject({ method: 'GET', url: `/api/v1/external-runtimes/${id}/quota`, headers: AUTH });
      expect(quota.statusCode).toBe(200);
      expect(quota.headers['cache-control']).toBe('no-store');
      expect(quota.json().quota.supported).toBe(true);
      expect(quota.json().quota.available).toBe(true);
      expect(JSON.stringify(status.json())).not.toContain(EXTERNAL_TOKEN);
      expect(JSON.stringify(quota.json())).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });

  it('real Unix Socket status/quota routes reach an authenticated Worker and never disclose its token', async () => {
    const dir=await mkdtemp('/tmp/yanlan-quota-route-');
    const socket=dir+'/worker.sock';const requests:string[]=[];
    const server=http.createServer((req,res)=>{
      requests.push(req.url??'');
      if(req.headers.authorization!==`Bearer ${EXTERNAL_TOKEN}`){res.writeHead(401);res.end('{}');return;}
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify(req.url==='/v1/status'?{status:'ok',service:'fictional-cc-worker',version:'fictional'}:{supported:true,available:true,stale:false,observedAt:'2026-10-27T00:00:00Z',windows:[{kind:'five_hour',usedPercentage:17,resetsAt:'2026-10-27T05:00:00Z'},{kind:'seven_day',usedPercentage:29,resetsAt:'2026-11-01T00:00:00Z'}]}));
    });
    await new Promise<void>(resolve=>server.listen(socket,resolve));
    const app=await makeApp();
    try{
      const created=await app.inject({method:'POST',url:'/api/v1/external-runtimes',headers:AUTH,payload:{name:'fictional-unix-worker',base_url:'http+unix://'+encodeURIComponent(socket),auth_token:EXTERNAL_TOKEN}});
      expect(created.statusCode,created.body).toBe(201);const id=created.json().external_runtime.id;
      for(const path of ['status','quota']){
        const denied=await app.inject({url:`/api/v1/external-runtimes/${id}/${path}`});expect(denied.statusCode).toBe(401);
        const result=await app.inject({url:`/api/v1/external-runtimes/${id}/${path}`,headers:AUTH});
        expect(result.statusCode,result.body).toBe(200);expect(result.headers['cache-control']).toBe('no-store');expect(result.body).not.toContain(EXTERNAL_TOKEN);
        if(path==='quota'){expect(result.json().quota.available).toBe(true);expect(result.json().quota.windows[0].usedPercentage).toBe(17);}
        else expect(result.json().status.service).toBe('fictional-cc-worker');
      }
      expect(requests).toEqual(['/v1/status','/v1/quota']);
      await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
      const lost=await app.inject({url:`/api/v1/external-runtimes/${id}/quota`,headers:AUTH});expect(lost.statusCode).toBe(502);expect(lost.body).not.toContain(EXTERNAL_TOKEN);
    }finally{await app.close();if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
  });

  it('GET :id/quota：unsupported 也非失败（§16 §13 ⑦）', async () => {
    mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'normal', quota: 'unsupported' });
    await mock.start();
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'quota-unsup', base_url: mock.baseUrl, auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;
      const quota = await app.inject({ method: 'GET', url: `/api/v1/external-runtimes/${id}/quota`, headers: AUTH });
      expect(quota.statusCode).toBe(200);
      expect(quota.json().quota.supported).toBe(false);
      expect(quota.json().quota.reason).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('GET :id/status：不可达 runtime → 502 external_runtime_error（不泄漏 token）', async () => {
    const app = await makeApp();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'dead', base_url: 'http://127.0.0.1:1', auth_token: EXTERNAL_TOKEN },
      });
      const id = created.json().external_runtime.id;
      const status = await app.inject({ method: 'GET', url: `/api/v1/external-runtimes/${id}/status`, headers: AUTH });
      expect(status.statusCode).toBe(502);
      expect(status.json().error.code).toBe('external_runtime_error');
      expect(JSON.stringify(status.json())).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });
});
