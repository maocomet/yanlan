import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { AuditLogRepository, MCPServerRepository } from '../src/repository/index.js';
import { createSecretStore } from '../src/secret/index.js';
import { APP_SYNC_NOTIFIER, buildApp } from '../src/server/app.js';
import type { GlobalEventBus } from '../src/sse/global-bus.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url === undefined ? describe.skip : describe;
const AUTH = { authorization: 'Bearer test-token', origin: 'http://127.0.0.1:4400', host: '127.0.0.1:4400' };
const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

function config(): AppConfig {
  return { host: '127.0.0.1', port: 4000, nodeEnv: 'test', logLevel: 'silent', logRedact: true, maxRequestBodyBytes: 1024 * 1024, authToken: 'test-token', mcpOauthRedirectUri: 'http://127.0.0.1:4400/api/v1/mcp-oauth/callback', mcpOauthAllowedOrigins: ['https://brain.example'] };
}
function oauthFetch(invalidRefresh = false) {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const target = String(input);
    if (target.includes('oauth-protected-resource')) return new Response(JSON.stringify({ resource: 'https://brain.example/mcp', authorization_servers: ['https://brain.example'] }));
    if (target.endsWith('oauth-authorization-server')) return new Response(JSON.stringify({ issuer: 'https://brain.example', authorization_endpoint: 'https://brain.example/authorize', token_endpoint: 'https://brain.example/token', registration_endpoint: 'https://brain.example/register', code_challenge_methods_supported: ['S256'] }));
    if (target.endsWith('/register')) return new Response(JSON.stringify({ client_id: 'route-public-client' }), { status: 201 });
    if (target.endsWith('/token') && String(init?.body).includes('authorization_code')) return new Response(JSON.stringify({ access_token: 'route-access-secret', refresh_token: 'route-refresh-secret', token_type: 'Bearer', expires_in: 3600 }));
    if (target.endsWith('/token') && invalidRefresh) return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'must never escape' }), { status: 400 });
    if (target === 'https://brain.example/mcp' && invalidRefresh) return new Response('', { status: 401 });
    throw new Error('unexpected fake OAuth request');
  }) as typeof fetch;
}

runIfDb('Gate 7 R4 MCP OAuth routes and transaction boundary', () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb(url!); });
  beforeEach(async () => { await t.truncateAll(); });
  afterAll(async () => { await t?.pool.end(); });

  function app(hook?: (event: 'authorized' | 'revoked' | 'invalid_grant') => Promise<void>, invalidRefresh = false) {
    return buildApp({ config: config(), db: t.db, logger: false, secretStore: createSecretStore(KEY), mcpServerFetch: oauthFetch(invalidRefresh), mcpOauthTestHooks: hook === undefined ? undefined : { beforeCommit: hook } });
  }
  async function server(instance: ReturnType<typeof app>) {
    const response = await instance.inject({ method: 'POST', url: '/api/v1/mcp-servers', headers: AUTH, payload: { name: 'ombre-route', url: 'https://brain.example/mcp', auth_type: 'oauth', enabled: true } });
    expect(response.statusCode).toBe(201);
    return response.json().mcp_server.id as string;
  }
  async function state(instance: ReturnType<typeof app>, id: string) {
    const response = await instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start`, headers: AUTH });
    expect(response.statusCode).toBe(200);
    return new URL(response.json().authorization.url).searchParams.get('state')!;
  }
  function seq(instance: ReturnType<typeof app>) { return ((instance as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as GlobalEventBus).currentSeq(); }

  it('guards start and keeps callback public with strict one-time state', async () => {
    const instance = app(); const id = await server(instance);
    expect((await instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start` })).statusCode).toBe(401);
    expect((await instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start`, headers: { ...AUTH, origin: 'https://evil.example' } })).statusCode).toBe(403);
    const token = await state(instance, id);
    expect((await instance.inject({ method: 'GET', url: '/api/v1/mcp-oauth/callback?state=wrong&code=x' })).statusCode).toBe(403);
    const before = seq(instance);
    const callback = await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=once` });
    expect(callback.statusCode).toBe(200); expect(seq(instance)).toBe(before + 1);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=twice` })).statusCode).toBe(403);
    const row = await new MCPServerRepository(t.db).findById(id);
    expect(row).toMatchObject({ authType: 'oauth', status: 'connected' }); expect(row?.authTokenCiphertext).not.toBeNull();
    const audit = await new AuditLogRepository(t.db).listByTarget('mcp_server', id);
    expect(audit.filter((entry) => entry.action === 'mcp_oauth.authorized')).toHaveLength(1);
    expect(JSON.stringify({ callback: callback.json(), audit })).not.toMatch(/route-(?:access|refresh)-secret/u);
    const revokeBefore = seq(instance);
    expect((await instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/revoke`, headers: AUTH })).statusCode).toBe(200);
    expect(seq(instance)).toBe(revokeBefore + 1);
    expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({ authTokenRef: null, authTokenCiphertext: null, status: 'disconnected' });
    await instance.close();
  });

  it('rolls back callback credential and audit with zero sync', async () => {
    const instance = app(async (event) => { if (event === 'authorized') throw new Error('injected commit failure'); });
    const id = await server(instance); const token = await state(instance, id); const before = seq(instance);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=once` })).statusCode).toBe(500);
    expect(seq(instance)).toBe(before);
    const stateRow = await t.pool.query('SELECT status, completed_at FROM mcp_oauth_state_v1 WHERE server_id=$1', [id]);
    expect(stateRow.rows).toEqual([{ status: 'failed', completed_at: null }]);
    expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({ authTokenRef: null, authTokenCiphertext: null, status: 'disconnected' });
    expect((await new AuditLogRepository(t.db).listByTarget('mcp_server', id)).some((entry) => entry.action === 'mcp_oauth.authorized')).toBe(false);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=again` })).statusCode).toBe(403);
    await instance.close();
  });

  it('invalidates pending state when disabled or deleted', async () => {
    for (const mode of ['disabled', 'deleted'] as const) {
      await t.truncateAll(); const instance = app(); const id = await server(instance); const token = await state(instance, id);
      const mutation = mode === 'disabled' ? await instance.inject({ method: 'PATCH', url: `/api/v1/mcp-servers/${id}`, headers: AUTH, payload: { enabled: false } }) : await instance.inject({ method: 'DELETE', url: `/api/v1/mcp-servers/${id}`, headers: AUTH });
      expect(mutation.statusCode).toBe(mode === 'disabled' ? 200 : 204);
      expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=late` })).statusCode).toBe(403);
      await instance.close();
    }
  });

  it('rolls back revoke with zero sync while invalidating pending state', async () => {
    let failRevoke = false;
    const instance = app(async (event) => { if (event === 'revoked' && failRevoke) throw new Error('injected commit failure'); }); const id = await server(instance);
    let token = await state(instance, id);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=authorize` })).statusCode).toBe(200);
    token = await state(instance, id); failRevoke = true; const before = seq(instance);
    expect((await instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/revoke`, headers: AUTH })).statusCode).toBe(500);
    expect(seq(instance)).toBe(before); expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({ status: 'connected' });
    expect((await new AuditLogRepository(t.db).listByTarget('mcp_server', id)).some((entry) => entry.action === 'mcp_oauth.revoke')).toBe(false);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=late` })).statusCode).toBe(403);
    await instance.close();
  });

  it('persists invalid_grant state and audit once after the refresh single-flight', async () => {
    const instance = app(undefined, true); const id = await server(instance); const token = await state(instance, id);
    expect((await instance.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=authorize` })).statusCode).toBe(200);
    const row = await new MCPServerRepository(t.db).findById(id);
    await new MCPServerRepository(t.db).update(id, { authTokenCiphertext: row!.authTokenCiphertext, status: 'connected' });
    const before = seq(instance);
    const attempts = await Promise.all([
      instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/tools/refresh`, headers: AUTH }),
      instance.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/tools/refresh`, headers: AUTH }),
    ]);
    const summaries = attempts
      .map((response) => ({ code: response.statusCode, status: response.json().refresh?.status ?? null }))
      .sort((a, b) => a.code - b.code);
    expect(summaries).toEqual([{ code: 200, status: 'error' }, { code: 200, status: 'error' }]);
    // 成功返回的 refresh route 按既有 Gate 6 契约 bump；invalid_grant 状态转换只额外 bump 一次。
    expect(seq(instance)).toBe(before + summaries.filter((item) => item.code === 200).length + 1);
    expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({ authTokenRef: null, authTokenCiphertext: null, status: 'error' });
    const audit = await new AuditLogRepository(t.db).listByTarget('mcp_server', id);
    expect(audit.filter((entry) => entry.action === 'mcp_oauth.invalid_grant')).toHaveLength(1);
    expect(JSON.stringify({ attempts: attempts.map((response) => response.json()), audit })).not.toMatch(/must never escape|route-(?:access|refresh)-secret/u);
    await instance.close();
  });
  it('discovery requires authentication and same-origin CSRF, preserves existing headers and makes no mutation', async () => {
    const instance=app();
    try {
      const created=await instance.inject({method:'POST',url:'/api/v1/mcp-servers',headers:AUTH,payload:{name:'discovery-fixture',url:'https://brain.example/mcp',enabled:false}});
      const id=created.json().mcp_server.id;const path=`/api/v1/mcp-servers/${id}/oauth/discover`;
      expect((await instance.inject({method:'POST',url:path})).statusCode).toBe(401);
      expect((await instance.inject({method:'POST',url:path,headers:{...AUTH,origin:'https://evil.example'}})).statusCode).toBe(403);
      const before=seq(instance);const response=await instance.inject({method:'POST',url:path,headers:AUTH});
      expect(response.statusCode).toBe(200);expect(response.json().discovery).toMatchObject({state:'oauth',can_authorize:true});
      expect(seq(instance)).toBe(before);expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({enabled:0,authType:'none',authTokenRef:null});
      await t.pool.query(`INSERT INTO mcp_headers_v03(server_id,ciphertext,names) VALUES($1,'fictional-not-credentials','["Authorization"]'::jsonb)`,[id]);
      expect((await instance.inject({method:'POST',url:path,headers:AUTH})).json().discovery.state).toBe('manual');
      expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({enabled:0,authType:'none'});
    } finally {await instance.close();}
  });

  it('explicitly configures OAuth without conflicting credentials and authorizes before enabling', async () => {
    const instance=app();
    try {
      const created=await instance.inject({method:'POST',url:'/api/v1/mcp-servers',headers:AUTH,payload:{name:'enable-fixture',url:'https://brain.example/mcp',auth_type:'none'}});
      const id=created.json().mcp_server.id;
      expect((await instance.inject({method:'POST',url:`/api/v1/mcp-servers/${id}/oauth/configure`})).statusCode).toBe(401);
      expect((await instance.inject({method:'POST',url:`/api/v1/mcp-servers/${id}/oauth/configure`,headers:AUTH})).statusCode).toBe(200);
      expect((await new MCPServerRepository(t.db).findById(id))?.authType).toBe('oauth');
      await new MCPServerRepository(t.db).update(id,{enabled:0});
      const disabledState = await state(instance, id);
      expect((await instance.inject({method:'GET',url:`/api/v1/mcp-oauth/callback?state=${disabledState}&code=fixture-code`})).statusCode).toBe(200);
      expect(await new MCPServerRepository(t.db).findById(id)).toMatchObject({enabled:0,authType:'oauth'});
      const bearer=await instance.inject({method:'POST',url:'/api/v1/mcp-servers',headers:AUTH,payload:{name:'bearer-fixture',url:'https://brain.example/mcp',auth_type:'bearer',auth_token:'fictional-only'}});
      expect((await instance.inject({method:'POST',url:`/api/v1/mcp-servers/${bearer.json().mcp_server.id}/oauth/configure`,headers:AUTH})).statusCode).toBe(409);
      const custom=await instance.inject({method:'POST',url:'/api/v1/mcp-servers',headers:AUTH,payload:{name:'header-fixture',url:'https://brain.example/mcp'}});
      const customId=custom.json().mcp_server.id;
      await t.pool.query("INSERT INTO mcp_headers_v03(server_id,ciphertext,names) VALUES($1,'fixture-not-a-credential','[\"Authorization\"]'::jsonb)",[customId]);
      expect((await instance.inject({method:'POST',url:`/api/v1/mcp-servers/${customId}/oauth/configure`,headers:AUTH})).statusCode).toBe(400);
    } finally { await instance.close(); }
  });

  it('persists hashed OAuth state + encrypted verifier across server restarts, handles concurrent duplicate callbacks atomically, and rejects HEAD probes', async () => {
    let tokenExchangeCount = 0;
    const delayedFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input);
      if (target.includes('oauth-protected-resource')) return new Response(JSON.stringify({ resource: 'https://brain.example/mcp', authorization_servers: ['https://brain.example'] }));
      if (target.endsWith('oauth-authorization-server')) return new Response(JSON.stringify({ issuer: 'https://brain.example', authorization_endpoint: 'https://brain.example/authorize', token_endpoint: 'https://brain.example/token', registration_endpoint: 'https://brain.example/register', code_challenge_methods_supported: ['S256'] }));
      if (target.endsWith('/register')) return new Response(JSON.stringify({ client_id: 'route-public-client' }), { status: 201 });
      if (target.endsWith('/token') && String(init?.body).includes('authorization_code')) {
        tokenExchangeCount += 1;
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ access_token: 'route-access-secret', refresh_token: 'route-refresh-secret', token_type: 'Bearer', expires_in: 3600 }));
      }
      throw new Error(`unexpected fetch: ${target}`);
    }) as typeof fetch;

    const app1 = buildApp({ config: config(), db: t.db, logger: false, secretStore: createSecretStore(KEY), mcpServerFetch: delayedFetch });
    const id = await server(app1);
    const startRes = await app1.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start`, headers: AUTH });
    expect(startRes.statusCode).toBe(200);
    const token = new URL(startRes.json().authorization.url).searchParams.get('state')!;
    const rawVerifierLeak = new URL(startRes.json().authorization.url).searchParams.get('code_challenge')!;

    // DB stores only SHA-256 hash & encrypted verifier (never plaintext state or code_challenge/verifier).
    const beforeRows = await t.pool.query('SELECT state_hash, status, verifier_ciphertext, code_hash FROM public.mcp_oauth_state_v1 WHERE server_id = $1', [id]);
    expect(beforeRows.rows).toHaveLength(1);
    expect(beforeRows.rows[0].status).toBe('pending');
    expect(beforeRows.rows[0].state_hash).not.toBe(token);
    expect(beforeRows.rows[0].state_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(typeof beforeRows.rows[0].verifier_ciphertext).toBe('string');
    expect(beforeRows.rows[0].verifier_ciphertext).not.toContain(rawVerifierLeak);
    expect(beforeRows.rows[0].code_hash).toBeNull();

    // Simulate process restart between start and callback.
    await app1.close();
    const app2 = buildApp({ config: config(), db: t.db, logger: false, secretStore: createSecretStore(KEY), mcpServerFetch: delayedFetch });

    // HEAD probe returns 405 and does NOT consume the state!
    const headRes = await app2.inject({ method: 'HEAD', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=race-code-1` });
    expect(headRes.statusCode).toBe(405);
    const afterHead = await t.pool.query('SELECT status, consumed_at FROM public.mcp_oauth_state_v1 WHERE server_id = $1', [id]);
    expect(afterHead.rows[0].status).toBe('pending');
    expect(afterHead.rows[0].consumed_at).toBeNull();

    // Concurrent duplicate HTML browser callbacks: token exchange runs ONCE, both get 303 PRG to /complete.
    const [htmlCb1, htmlCb2] = await Promise.all([
      app2.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=race-code-1`, headers: { accept: 'text/html' } }),
      app2.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=race-code-1`, headers: { accept: 'text/html' } }),
    ]);
    expect(htmlCb1.statusCode).toBe(303);
    expect(htmlCb2.statusCode).toBe(303);
    expect(htmlCb1.headers.location).toBe('/api/v1/mcp-oauth/complete');
    expect(htmlCb2.headers.location).toBe('/api/v1/mcp-oauth/complete');
    expect(htmlCb1.headers['cache-control']).toBe('no-store');
    expect(tokenExchangeCount).toBe(1);

    // Completed state row wiped verifier_ciphertext and recorded completion.
    const afterRows = await t.pool.query('SELECT status, verifier_ciphertext, code_hash, consumed_at, completed_at FROM public.mcp_oauth_state_v1 WHERE server_id = $1', [id]);
    expect(afterRows.rows[0].status).toBe('completed');
    expect(afterRows.rows[0].verifier_ciphertext).toBeNull();
    expect(afterRows.rows[0].code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(afterRows.rows[0].consumed_at).not.toBeNull();
    expect(afterRows.rows[0].completed_at).not.toBeNull();

    const audit = await new AuditLogRepository(t.db).listByTarget('mcp_server', id);
    expect(audit.filter((e) => e.action === 'mcp_oauth.authorized')).toHaveLength(1);

    // Completion landing page renders cleanly without auth or query params.
    const completePage = await app2.inject({ method: 'GET', url: '/api/v1/mcp-oauth/complete' });
    expect(completePage.statusCode).toBe(200);
    expect(completePage.headers['cache-control']).toBe('no-store');
    expect(completePage.body).toContain('OAuth 认证已完成');

    // Tampered code or unknown state with Accept: text/html returns 403 HTML (no JSON leak, no 200).
    const tamperedHtml = await app2.inject({
      method: 'GET',
      url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token)}&code=tampered-code`,
      headers: { accept: 'text/html' },
    });
    expect(tamperedHtml.statusCode).toBe(403);
    expect(tamperedHtml.headers['content-type']).toContain('text/html');
    expect(tamperedHtml.body).toContain('OAuth 授权未完成');

    // Non-HTML JSON callers running concurrently get strictly 1x 200 + 1x 403 and 1 token exchange.
    const startRes2 = await app2.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start`, headers: AUTH });
    const token2 = new URL(startRes2.json().authorization.url).searchParams.get('state')!;
    const [jsonCb1, jsonCb2] = await Promise.all([
      app2.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token2)}&code=json-code-1`, headers: { accept: 'application/json' } }),
      app2.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(token2)}&code=json-code-1`, headers: { accept: 'application/json' } }),
    ]);
    expect([jsonCb1.statusCode, jsonCb2.statusCode].sort((a, b) => a - b)).toEqual([200, 403]);
    expect(tokenExchangeCount).toBe(2);

    // Disabling server removes pending state row from DB.
    const startRes3 = await app2.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/oauth/start`, headers: AUTH });
    expect(startRes3.statusCode).toBe(200);
    await app2.inject({ method: 'PATCH', url: `/api/v1/mcp-servers/${id}`, headers: AUTH, payload: { enabled: false } });
    const afterDisable = await t.pool.query('SELECT count(*)::int AS n FROM public.mcp_oauth_state_v1 WHERE server_id = $1', [id]);
    expect(afterDisable.rows[0].n).toBe(0);

    await app2.close();
  });

});
