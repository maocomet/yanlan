/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { MCPServerRepository } from '../src/repository/index.js';
import { McpOAuthClientConfigService, GOOGLE_GMAIL_DEFAULT_SCOPES } from '../src/mcp/oauth-config.js';
import { discoverOAuth } from '../src/mcp/oauth-discovery.js';
import { McpOAuthService } from '../src/mcp/oauth.js';
import { createSecretStore, InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const MASTER_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const REDIRECT_URI = 'https://miao.maomao.im/api/v1/mcp-oauth/callback';
const GMAIL_URL = 'https://gmailmcp.googleapis.com/mcp/v1';

function createGoogleFetchMock(opts: {
  crossOriginNonGoogle?: boolean;
  includeRefreshOnRefresh?: boolean;
  invalidRefresh?: boolean;
  tokenMethod?: 'client_secret_basic' | 'client_secret_post';
} = {}) {
  const tokenCalls: Array<{ headers: Record<string, string>; body: string }> = [];
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1') {
      return new Response(JSON.stringify({
        resource: GMAIL_URL,
        authorization_servers: [opts.crossOriginNonGoogle ? 'https://evil.oauth.example/' : 'https://accounts.google.com/'],
        scopes_supported: [...GOOGLE_GMAIL_DEFAULT_SCOPES, 'https://www.googleapis.com/auth/gmail.send'],
      }), { status: 200 });
    }
    if (url === 'https://accounts.google.com/.well-known/openid-configuration') {
      return new Response(JSON.stringify({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
        token_endpoint_auth_methods_supported: opts.tokenMethod ? [opts.tokenMethod] : ['client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['plain', 'S256'],
      }), { status: 200 });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = String(init?.body ?? '');
      tokenCalls.push({ headers, body });
      const params = new URLSearchParams(body);
      if (params.get('grant_type') === 'authorization_code') {
        return new Response(JSON.stringify({
          access_token: 'google-access-1',
          refresh_token: 'google-refresh-1',
          token_type: 'Bearer',
          expires_in: 3600,
        }), { status: 200 });
      }
      if (params.get('grant_type') === 'refresh_token') {
        if (opts.invalidRefresh) {
          return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked SecretMustNotLeak' }), { status: 400 });
        }
        return new Response(JSON.stringify({
          access_token: 'google-access-2',
          ...(opts.includeRefreshOnRefresh ? { refresh_token: 'google-refresh-2' } : {}),
          token_type: 'Bearer',
          expires_in: 3600,
        }), { status: 200 });
      }
    }
    if (url === 'https://oauth2.googleapis.com/revoke') {
      return new Response('', { status: 200 });
    }
    if (url === GMAIL_URL && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body ?? '{}')) as { method?: string; params?: Record<string, unknown> };
      if (payload.method === 'server/discover') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            resultType: 'complete',
            supportedVersions: ['2026-07-28'],
            capabilities: { tools: {} },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (payload.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: {
            tools: [
              { name: 'list_threads', description: 'List Gmail threads', annotations: { readOnlyHint: true } },
              { name: 'get_thread', description: 'Read a thread', annotations: { readOnlyHint: true } },
            ],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, tokenCalls };
}

async function readJsonFromFetch(fetchImpl: typeof fetch, url: URL): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, { method: 'GET' });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return (await res.json()) as Record<string, unknown>;
}

describe('Pre-registered OAuth & Google Workspace profile (unit)', () => {
  it('allows Google Workspace cross-origin endpoints (accounts.google.com <-> oauth2.googleapis.com) and rejects arbitrary cross-origin', async () => {
    const okMock = createGoogleFetchMock();
    const meta = await discoverOAuth(GMAIL_URL, [], okMock.fetchImpl, (u) => readJsonFromFetch(okMock.fetchImpl, u));
    expect(meta.issuer.href).toBe('https://accounts.google.com/');
    expect(meta.authorizationEndpoint.href).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(meta.tokenEndpoint.href).toBe('https://oauth2.googleapis.com/token');
    expect(meta.revocationEndpoint?.href).toBe('https://oauth2.googleapis.com/revoke');
    expect(meta.supportsDcr).toBe(false);
    expect(meta.providerProfile).toBe('google_workspace');

    const badMock = createGoogleFetchMock({ crossOriginNonGoogle: true });
    await expect(discoverOAuth(GMAIL_URL, [], badMock.fetchImpl, (u) => readJsonFromFetch(badMock.fetchImpl, u))).rejects.toThrow(/allowlist/u);
  });

  it('uses Google offline parameters, minimal gmail.readonly default, omits resource, and preserves prior refresh_token', async () => {
    const store = new InMemorySecretStore(MASTER_KEY);
    const row: any = {
      id: 'srv-gmail',
      name: 'gmail kebao',
      description: null,
      url: GMAIL_URL,
      transport: 'streamable-http',
      authType: 'oauth',
      authTokenRef: null,
      authTokenCiphertext: null,
      status: 'disconnected',
      enabled: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const clientRecord: any = {
      serverId: 'srv-gmail',
      mode: 'preregistered_public',
      providerProfile: 'google_workspace',
      clientId: 'google-public-client-123.apps.googleusercontent.com',
      clientSecretCiphertext: null,
      scopes: [...GOOGLE_GMAIL_DEFAULT_SCOPES],
      updatedAt: new Date(0),
    };
    const fakeClientCfg = {
      get: vi.fn(async () => clientRecord),
      getDecryptedSecret: vi.fn(async () => undefined),
      resolveForOAuth: vi.fn(async () => ({
        clientId: clientRecord.clientId,
        mode: clientRecord.mode,
        scopes: clientRecord.scopes,
        providerProfile: clientRecord.providerProfile,
      })),
    } as unknown as McpOAuthClientConfigService;
    const repo = {
      findById: vi.fn(async () => row),
      update: vi.fn(async (_id: string, p: any) => Object.assign(row, p)),
    };
    const { fetchImpl, tokenCalls } = createGoogleFetchMock({ includeRefreshOnRefresh: false });
    const svc = new McpOAuthService(repo as any, store, REDIRECT_URI, [], fetchImpl, Date.now, undefined, fakeClientCfg);

    // First start (no existing refresh token yet) sets prompt=consent so Google issues a refresh_token.
    const start1 = await svc.start('srv-gmail', 'u1');
    const authUrl1 = new URL(start1.authorizationUrl);
    expect(authUrl1.searchParams.get('client_id')).toBe(clientRecord.clientId);
    expect(authUrl1.searchParams.get('access_type')).toBe('offline');
    expect(authUrl1.searchParams.get('include_granted_scopes')).toBe('true');
    expect(authUrl1.searchParams.get('prompt')).toBe('consent');
    expect(authUrl1.searchParams.get('resource')).toBeNull();
    expect(authUrl1.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');

    await svc.callback({ state: authUrl1.searchParams.get('state')!, code: 'auth-code-1' });
    expect(tokenCalls[0]!.body).not.toContain('client_secret=');
    expect(tokenCalls[0]!.body).not.toContain('resource=');

    // Once a refresh token exists, silent start omits prompt unless forceConsent=true.
    const silentStart = await svc.start('srv-gmail', 'u1');
    expect(new URL(silentStart.authorizationUrl).searchParams.get('prompt')).toBeNull();
    const forceStart = await svc.start('srv-gmail', 'u1', { forceConsent: true });
    expect(new URL(forceStart.authorizationUrl).searchParams.get('prompt')).toBe('consent');

    const bundle = JSON.parse(await store.decrypt(row.authTokenCiphertext.toString('utf8')));
    expect(bundle.refresh_token).toBe('google-refresh-1');
    bundle.expires_at = 0;
    row.authTokenCiphertext = Buffer.from(await store.encrypt(JSON.stringify(bundle)), 'utf8');

    const refreshedToken = await svc.accessToken(row);
    expect(refreshedToken).toBe('google-access-2');
    const afterRefreshBundle = JSON.parse(await store.decrypt(row.authTokenCiphertext.toString('utf8')));
    expect(afterRefreshBundle.refresh_token).toBe('google-refresh-1');
  });

  it('supports preregistered_confidential Basic/Post auth and keeps client config on invalid_grant', async () => {
    const store = new InMemorySecretStore(MASTER_KEY);
    const row: any = {
      id: 'srv-conf',
      name: 'gmail conf',
      description: null,
      url: GMAIL_URL,
      transport: 'streamable-http',
      authType: 'oauth',
      authTokenRef: null,
      authTokenCiphertext: null,
      status: 'disconnected',
      enabled: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const fakeClientCfg = {
      get: vi.fn(async () => ({
        serverId: 'srv-conf',
        mode: 'preregistered_confidential',
        providerProfile: 'google_workspace',
        clientId: 'conf-client-id',
        hasClientSecret: true,
        scopes: [...GOOGLE_GMAIL_DEFAULT_SCOPES],
      })),
      getDecryptedSecret: vi.fn(async () => 'super-secret-value'),
      resolveForOAuth: vi.fn(async () => ({
        clientId: 'conf-client-id',
        clientSecret: 'super-secret-value',
        mode: 'preregistered_confidential',
        scopes: [...GOOGLE_GMAIL_DEFAULT_SCOPES],
        providerProfile: 'google_workspace',
      })),
    } as unknown as McpOAuthClientConfigService;
    const repo = { findById: vi.fn(async () => row), update: vi.fn(async (_id: string, p: any) => Object.assign(row, p)) };
    const { fetchImpl, tokenCalls } = createGoogleFetchMock({ tokenMethod: 'client_secret_basic', invalidRefresh: true });
    const svc = new McpOAuthService(repo as any, store, REDIRECT_URI, [], fetchImpl, Date.now, undefined, fakeClientCfg);

    const start = await svc.start('srv-conf', 'u1');
    await svc.callback({ state: new URL(start.authorizationUrl).searchParams.get('state')!, code: 'code-2' });
    expect(tokenCalls[0]!.headers.authorization).toMatch(/^Basic /);
    expect(tokenCalls[0]!.body).not.toContain('super-secret-value');

    const bundle = JSON.parse(await store.decrypt(row.authTokenCiphertext.toString('utf8')));
    bundle.expires_at = 0;
    row.authTokenCiphertext = Buffer.from(await store.encrypt(JSON.stringify(bundle)), 'utf8');
    await expect(svc.accessToken(row)).rejects.toThrow();
    expect(row.authTokenCiphertext).toBeNull();
    expect(row.status).toBe('error');
    // Pre-registered client configuration stays intact for seamless re-auth.
    expect(await fakeClientCfg.get('srv-conf')).toMatchObject({ clientId: 'conf-client-id' });
  });
});

const dbUrl = resolveTestDatabaseUrl();
const runIfDb = dbUrl === undefined ? describe.skip : describe;
const AUTH = { authorization: 'Bearer test-token', origin: 'https://miao.maomao.im', host: 'miao.maomao.im' };

runIfDb('Pre-registered OAuth routes, atomic save & safe disabled probe (DB)', () => {
  let t: TestDb;
  beforeAll(async () => { t = await createTestDb(dbUrl!); });
  beforeEach(async () => { await t.truncateAll(); });
  afterAll(async () => { await t?.pool.end(); });

  function makeApp(mockFetch: typeof fetch) {
    const cfg: AppConfig = {
      host: '127.0.0.1',
      port: 4000,
      nodeEnv: 'test',
      logLevel: 'silent',
      logRedact: true,
      maxRequestBodyBytes: 1024 * 1024,
      authToken: 'test-token',
      mcpOauthRedirectUri: REDIRECT_URI,
      mcpOauthAllowedOrigins: [],
    };
    return buildApp({ config: cfg, db: t.db, logger: false, secretStore: createSecretStore(MASTER_KEY), mcpServerFetch: mockFetch });
  }

  it('serves oauth-meta, atomic create/update with confidential secret masking, and allow_disabled_probe', async () => {
    const { fetchImpl } = createGoogleFetchMock();
    const app = makeApp(fetchImpl);

    const metaRes = await app.inject({ method: 'GET', url: '/api/v1/mcp-servers/oauth-meta', headers: AUTH });
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.json()).toEqual({ redirect_uri: REDIRECT_URI, callback_configured: true });

    // Conflicting Authorization header + oauth_client must fail atomically without creating a row.
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers/config',
      headers: AUTH,
      payload: {
        name: 'conflict-srv',
        url: GMAIL_URL,
        headers: [{ name: 'Authorization', value: 'Bearer raw' }],
        oauth_client: { client_id: 'cid-1' },
      },
    });
    expect(conflictRes.statusCode).toBe(400);
    const repo = new MCPServerRepository(t.db);
    expect(await repo.countByName('conflict-srv')).toBe(0);

    // Atomic create with disabled server + confidential OAuth client.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers/config',
      headers: AUTH,
      payload: {
        name: 'gmail kebao',
        url: GMAIL_URL,
        enabled: false,
        headers: [{ name: 'X-Custom-Tag', value: 'header-secret-val' }],
        oauth_client: {
          client_id: 'gmail-client-id',
          client_secret: 'gmail-client-secret-999',
          scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdText = createRes.body;
    expect(createdText).not.toContain('gmail-client-secret-999');
    expect(createdText).not.toContain('header-secret-val');
    const createdBody = createRes.json();
    const created = createdBody.mcp_server;
    expect(created.enabled).toBe(0);
    expect(created.auth_type).toBe('oauth');
    expect(created.oauth_configured).toBe(true);
    expect(created.oauth_mode).toBe('preregistered_confidential');
    expect(created.oauth_has_client_secret).toBe(true);
    expect(createdBody.oauth_config).toMatchObject({
      configured: true,
      mode: 'preregistered_confidential',
      provider_profile: 'google_workspace',
      client_id: 'gmail-client-id',
      has_client_secret: true,
    });

    // Disabled test without allow_disabled_probe fails closed as error/disabled.
    const blockedProbe = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${created.id}/test`, headers: AUTH, payload: {} });
    expect(blockedProbe.statusCode).toBe(200);
    expect(blockedProbe.json().test.status).toBe('error');
    expect(blockedProbe.json().test.detail).toContain('禁用');

    // Complete OAuth start -> callback while server stays disabled (enabled === 0).
    const startRes = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${created.id}/oauth/start`, headers: AUTH, payload: {} });
    expect(startRes.statusCode).toBe(200);
    const oauthState = new URL(startRes.json().authorization.url).searchParams.get('state')!;
    const cbRes = await app.inject({ method: 'GET', url: `/api/v1/mcp-oauth/callback?state=${encodeURIComponent(oauthState)}&code=google-code-1` });
    expect(cbRes.statusCode).toBe(200);

    // Safe disabled probe runs 2026-07-28 server/discover + tools/list while keeping enabled === 0.
    const safeProbe = await app.inject({
      method: 'POST',
      url: `/api/v1/mcp-servers/${created.id}/test`,
      headers: AUTH,
      payload: { allow_disabled_probe: true },
    });
    expect(safeProbe.statusCode).toBe(200);
    expect(safeProbe.json().test).toMatchObject({
      status: 'connected',
      enabled: false,
      handshake: { ok: true, protocol: '2026-07-28', protocol_mode: 'stateless' },
      tools: { ok: true, tool_count: 2 },
    });
    expect((await repo.findById(created.id))?.enabled).toBe(0);

    // Update without resending client_secret keeps secret intact; clear_client_secret downgrades to public.
    const keepSecretRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/mcp-servers/${created.id}/config`,
      headers: AUTH,
      payload: { oauth_client: { client_id: 'gmail-client-id', scopes: ['https://www.googleapis.com/auth/gmail.labels'] } },
    });
    expect(keepSecretRes.statusCode).toBe(200);
    expect(keepSecretRes.json().oauth_config.has_client_secret).toBe(true);
    expect(keepSecretRes.json().mcp_server.oauth_has_client_secret).toBe(true);

    const revokeRes = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${created.id}/oauth/revoke`, headers: AUTH, payload: {} });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().authorization).toMatchObject({
      local_revoked: true,
      remote_revoke_url: 'https://myaccount.google.com/permissions',
    });

    const cfgAfterRevoke = await app.inject({ method: 'GET', url: `/api/v1/mcp-servers/${created.id}/oauth/config`, headers: AUTH });
    expect(cfgAfterRevoke.statusCode).toBe(200);
    expect(cfgAfterRevoke.json().oauth_config.client_id).toBe('gmail-client-id');

    const clearSecretRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/mcp-servers/${created.id}/config`,
      headers: AUTH,
      payload: { oauth_client: { client_id: 'gmail-client-id', clear_client_secret: true } },
    });
    expect(clearSecretRes.statusCode).toBe(200);
    expect(clearSecretRes.json().oauth_config.has_client_secret).toBe(false);
    expect(clearSecretRes.json().oauth_config.mode).toBe('preregistered_public');

    await app.close();
  });
});
