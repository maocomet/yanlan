import { describe, expect, it, vi } from 'vitest';
import { discoverOAuth, OAuthNotRequired, publicOAuthUrl, resourceChallenge } from '../src/mcp/oauth-discovery.js';
import { McpOAuthService } from '../src/mcp/oauth.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import type { MCPServerRow } from '../src/repository/mcp-server.js';

const resource = 'https://mcp.example/mcp';
const issuer = 'https://auth.example/tenant';
const server = () => ({ id: 'fixture', url: resource, enabled: 0, authType: 'none', authTokenRef: null, authTokenCiphertext: null }) as MCPServerRow;
function fixture() {
  const calls: { url: string; init?: RequestInit }[] = [];
  const json = (data: unknown) => new Response(JSON.stringify(data));
  const fetcher = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);calls.push({ url, init });
    if (url === resource) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example/metadata", scope="notes:read"' } });
    if (url.endsWith('/metadata')) return json({ resource, authorization_servers: [issuer], scopes_supported: ['notes:write'] });
    if (url.includes('oauth-authorization-server')) return json({ issuer, authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token', registration_endpoint: 'https://auth.example/register', code_challenge_methods_supported: ['S256'] });
    if (url.endsWith('/register')) return json({ client_id: 'fictional-client' });
    if (url.endsWith('/token')) return json({ access_token: 'fictional-access', token_type: 'Bearer' });
    throw Error('unexpected fixture request');
  }) as typeof fetch;
  const row = server();
  const repo = { findById: vi.fn(async () => row), update: vi.fn(async (_id: string, patch: Partial<MCPServerRow>) => { Object.assign(row, patch);return row; }) };
  const service = new McpOAuthService(repo, new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64')), 'https://home.example/api/v1/mcp-oauth/callback', [], fetcher);
  return { calls, fetcher, row, repo, service };
}

describe('automatic MCP OAuth discovery', () => {
  it('discovers a new public resource and separate issuer without per-origin configuration or mutation', async () => {
    const h = fixture();expect(await h.service.discover(h.row)).toMatchObject({ state: 'oauth', can_authorize: true });
    expect(h.repo.update).not.toHaveBeenCalled();expect(h.calls.some(c => c.url.endsWith('/register'))).toBe(false);
    expect(h.calls.every(c => !new Headers(c.init?.headers).has('authorization'))).toBe(true);
  });
  it('uses the challenge metadata URL and requested scope rather than requesting excessive advertised scopes', async () => {
    const h = fixture();h.row.authType = 'oauth';
    const started = await h.service.start(h.row.id, 'fixture-user');const url = new URL(started.authorizationUrl);
    expect(url.searchParams.get('scope')).toBe('notes:read');expect(url.origin).toBe('https://auth.example');
    expect(h.calls.some(c => c.url.includes('oauth-protected-resource'))).toBe(false);
    expect(url.searchParams.get('resource')).toBe(resource);expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
  it('authorizes a disabled connection without enabling it or replacing existing auth', async () => {
    const h = fixture();h.row.authType = 'oauth';
    const started = await h.service.start(h.row.id, 'fixture-user');
    await h.service.callback({ state: new URL(started.authorizationUrl).searchParams.get('state')!, code: 'fixture-code' });
    expect(h.row.enabled).toBe(0);expect(await h.service.status(h.row)).toMatchObject({ connected: true });
  });
  it('rejects an enabled-state change during authorization', async () => {
    const h = fixture();h.row.authType = 'oauth';const started = await h.service.start(h.row.id, 'fixture-user');h.row.enabled = 1;
    await expect(h.service.callback({ state: new URL(started.authorizationUrl).searchParams.get('state')!, code: 'fixture-code' })).rejects.toThrow(/state/);
    expect(h.row.authTokenRef).toBeNull();
  });
  it('keeps manual Bearer auth and does not probe or mutate it', async () => {
    const h = fixture();h.row.authType = 'bearer';expect(await h.service.discover(h.row)).toMatchObject({ state: 'manual' });expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('can discover before the one-time callback setup but does not pretend authorization is ready', async () => {
    const h = fixture(), s = new McpOAuthService(h.repo, new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64')), undefined, [], h.fetcher);
    expect(await s.discover(h.row)).toMatchObject({ state: 'oauth', can_authorize: false, callback_configured: false });
  });
  it('does not treat network failure as evidence that no auth is required', async () => {
    const h = fixture(), s = new McpOAuthService(h.repo, new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64')), undefined, [], vi.fn(async () => { throw Error('private backend details'); }));
    const state = await s.discover(h.row);expect(state.state).toBe('unknown');expect(JSON.stringify(state)).not.toContain('private backend');expect(h.repo.update).not.toHaveBeenCalled();
  });
  it.each(['http://mcp.example', 'https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]', 'https://service.internal', 'https://mcp.example:8443', 'https://u:p@mcp.example', 'https://mcp.example/?token=private'])('blocks unsafe endpoint syntax: %s', value => { expect(() => publicOAuthUrl(value)).toThrow(); });
  it('only declares no OAuth necessary after a valid anonymous MCP initialize response', async () => {
    const fetcher: typeof fetch = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 'yanlan-auth-check', result: { protocolVersion: '2025-03-26' } })));
    const read = vi.fn(async () => { throw Object.assign(new Error('metadata missing'), {status:404}); });await expect(discoverOAuth(resource, [], fetcher, read)).rejects.toBeInstanceOf(OAuthNotRequired);expect(read).toHaveBeenCalledTimes(2);
    expect(await resourceChallenge(new URL(resource), vi.fn(async () => new Response('<html>login</html>')))).not.toHaveProperty('unprotected', true);
    expect(await resourceChallenge(new URL(resource), vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 'yanlan-auth-check', error: { code: -1 } }))))).not.toHaveProperty('unprotected', true);
  });
  it('does not declare anonymous access when metadata is temporarily unavailable', async () => {
    const f: typeof fetch = vi.fn(async () => new Response(JSON.stringify({jsonrpc:'2.0',id:'yanlan-auth-check',result:{protocolVersion:'2025-03-26'}})));
    const read = vi.fn(async () => {throw Object.assign(new Error('fixture metadata unavailable'),{status:500});});
    await expect(discoverOAuth(resource,[],f,read)).rejects.not.toBeInstanceOf(OAuthNotRequired);
  });
  it('handles SSE initialize results and closes only the session created by its check', async () => {
    const f = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('event: message\ndata: {"jsonrpc":"2.0","id":"yanlan-auth-check","result":{"protocolVersion":"2025-03-26"}}\n\n', { headers: { 'mcp-session-id': 'fictional-own-session' } }));
    expect(await resourceChallenge(new URL(resource), f)).toMatchObject({ unprotected: true });expect(f.mock.calls[1]?.[1]?.method).toBe('DELETE');
  });
  it('skips SSE heartbeats and notifications before the actual initialize result', async () => {
    const stream = new ReadableStream<Uint8Array>({start(controller) {
      for (const text of [': heartbeat\n\n', 'data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n', 'event: message\ndata: {"jsonrpc":"2.0","id":"yanlan-auth-check","result":{"protocolVersion":"2025-03-26"}}\n\n']) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    }});
    const f: typeof fetch = vi.fn(async () => new Response(stream, {headers:{'content-type':'text/event-stream'}}));
    expect(await resourceChallenge(new URL(resource), f)).toMatchObject({unprotected:true});
  });
  it('rejects private challenge destinations and duplicate challenge parameters', async () => {
    for (const header of ['Bearer resource_metadata="https://127.0.0.1/meta"', 'Bearer resource_metadata="https://mcp.example/a", resource_metadata="https://mcp.example/b"']) {
      await expect(resourceChallenge(new URL(resource), vi.fn(async () => new Response(null, { status: 401, headers: { 'www-authenticate': header } })))).rejects.toThrow();
    }
  });
  it('enforces optional administrator restrictions without contacting blocked resources', async () => {
    const f = vi.fn();await expect(discoverOAuth(resource, ['https://other.example'], f, vi.fn())).rejects.toThrow(/allowlist/);expect(f).not.toHaveBeenCalled();
  });
  it('rejects resource substitution before contacting a substituted issuer', async () => {
    const f: typeof fetch = vi.fn(async () => new Response(null, { status: 401 }));
    const read = vi.fn(async () => ({ resource: 'https://other.example/mcp', authorization_servers: ['https://evil.example'] }));
    await expect(discoverOAuth(resource, [], f, read)).rejects.toThrow(/resource/);expect(read).toHaveBeenCalledTimes(1);
  });
  it('rejects a private issuer or cross-origin token endpoint before registration', async () => {
    const f: typeof fetch = vi.fn(async () => new Response(null, { status: 401 }));
    for (const privateIssuer of [true, false]) {
      const read = vi.fn(async (url: URL) => url.href.includes('oauth-protected-resource')
        ? { resource, authorization_servers: [privateIssuer ? 'https://127.0.0.1' : issuer] }
        : { issuer, authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://elsewhere.example/token', registration_endpoint: 'https://auth.example/register', code_challenge_methods_supported: ['S256'] });
      await expect(discoverOAuth(resource, [], f, read)).rejects.toThrow();
      expect(read.mock.calls.some(([url]) => url.hostname === '127.0.0.1' || url.pathname.endsWith('/register'))).toBe(false);
    }
  });
  it('does not follow metadata redirects or expose upstream error bodies', async () => {
    const h = fixture();
    const fetcher: typeof fetch = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => init?.method === 'POST'
      ? new Response(null, { status: 401 })
      : new Response('private-error-details', { status: 302, headers: { location: 'https://127.0.0.1/private' } }));
    const service = new McpOAuthService(h.repo, new InMemorySecretStore(Buffer.alloc(32, 9).toString('base64')), 'https://home.example/callback', [], fetcher);
    expect(await service.discover(h.row)).toMatchObject({ state: 'unknown', can_authorize: false });
    expect(JSON.stringify(await service.discover(h.row))).not.toContain('private-error');
    expect(vi.mocked(fetcher).mock.calls.every(([url]) => !String(url).includes('127.0.0.1'))).toBe(true);
  });
});
