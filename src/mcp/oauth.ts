import { publicProviderFetch } from '../network/public-fetch.js';
import { discoverOAuth, publicOAuthUrl, OAuthNotRequired } from './oauth-discovery.js';
import { createHash, randomBytes } from 'node:crypto';
import { AppError } from '../errors/AppError.js';
import type { MCPServerRepository, MCPServerRow } from '../repository/mcp-server.js';
import type { SecretStore } from '../secret/SecretStore.js';

const STATE_TTL_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_EARLY_MS = 60_000;

type TokenBundle = { access_token: string; refresh_token?: string; token_type: 'Bearer'; expires_at?: number; client_id: string; token_endpoint: string; issuer: string; resource: string; scope?: string };
type PendingAuthorization = { serverId: string; userKey: string; redirectUri: string; verifier: string; clientId: string; tokenEndpoint: string; issuer: string; resource: string; enabledAtStart: number; createdAt: number };
export type OAuthMutationContext = { requestId?: string; ip?: string; expectedResource?: string; expectedEnabled?: number };
export type OAuthCredentialPatch = { authTokenRef: string | null; authTokenCiphertext: Buffer | null; status: 'connected' | 'disconnected' | 'error' };
export type McpOAuthPersister = {
  authorized: (serverId: string, patch: OAuthCredentialPatch, context: OAuthMutationContext) => Promise<void>;
  rotated: (serverId: string, patch: OAuthCredentialPatch) => Promise<void>;
  revoked: (serverId: string, context: OAuthMutationContext) => Promise<void>;
  invalidGrant: (serverId: string) => Promise<void>;
};
export type OAuthStatus = { needsAuthorization: boolean; connected: boolean; expiryAvailable: boolean; errorCategory?: 'authorization_failed' };
type SafeHttpError = 'invalid_grant' | 'unauthorized_client' | 'temporarily_unavailable' | 'unknown';

class OAuthHttpError extends Error {
  constructor(readonly category: SafeHttpError, readonly status?: number) { super(category); }
}

function base64Url(bytes: Buffer): string { return bytes.toString('base64url'); }
const strictHttpsUrl = publicOAuthUrl;
function fixedRedirectUrl(value: string): string {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.hash !== '' || url.username !== '' || url.password !== '' || !(url.protocol === 'https:' || loopback)) throw new AppError('provider_unconfigured', { message: 'MCP_OAUTH_REDIRECT_URI 必须为 HTTPS 或 loopback HTTP' });
  return url.href;
}
function safeOAuthError(value: unknown): SafeHttpError {
  if (value === 'invalid_grant' || value === 'unauthorized_client' || value === 'temporarily_unavailable') return value;
  return 'unknown';
}
async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new OAuthHttpError('unknown');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new OAuthHttpError('unknown'); }
    chunks.push(part.value);
  }
  try { const value: unknown = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OAuthHttpError('unknown');return value as Record<string, unknown>; }
  catch { throw new OAuthHttpError('unknown'); }
}
async function fetchJson(fetchImpl: typeof fetch, url: URL, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
    if (response.status >= 300 && response.status < 400) throw new OAuthHttpError('unknown');
    if (response.status === 404 || response.status === 410) { await response.body?.cancel();throw new OAuthHttpError('unknown', response.status); }
    const body = await readBoundedJson(response);
    if (!response.ok) throw new OAuthHttpError(safeOAuthError(body.error));
    return body;
  } catch (error) {
    if (error instanceof OAuthHttpError) throw error;
    throw new OAuthHttpError('unknown');
  } finally { clearTimeout(timeout); }
}
function formBody(value: Record<string, string>): string { return new URLSearchParams(value).toString(); }

export class McpOAuthService {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly refreshes = new Map<string, Promise<string>>();

  constructor(
    private readonly repo: Pick<MCPServerRepository, 'findById' | 'update'>,
    private readonly secrets: SecretStore,
    private readonly redirectUri: string | undefined,
    private readonly allowedOrigins: readonly string[] = [],
    private readonly fetchImpl: typeof fetch = publicProviderFetch,
    private readonly now: () => number = Date.now,
    private readonly persister?: McpOAuthPersister,
  ) {}

  validateConfiguration(server: Pick<MCPServerRow, 'url' | 'enabled'>): void {
    if (!this.redirectUri) throw new AppError('provider_unconfigured', { message: 'MCP_OAUTH_REDIRECT_URI 未配置' });
    fixedRedirectUrl(this.redirectUri);
    const resource = strictHttpsUrl(server.url);
    if (this.allowedOrigins.length && !this.allowedOrigins.includes(resource.origin)) throw new AppError('provider_unconfigured', { message: 'MCP OAuth resource origin 未加入 allowlist' });
  }

  configurationReady(server: MCPServerRow): boolean {
    try { this.validateConfiguration(server);return true; } catch { return false; }
  }

  /** Discovery never changes auth type, credentials or connection state. */
  async discover(server: MCPServerRow): Promise<{ state: 'oauth' | 'unknown' | 'manual' | 'none'; can_authorize: boolean; callback_configured: boolean; message: string }> {
    const callbackConfigured = !!this.redirectUri;
    if (server.authType === 'bearer') return { state: 'manual', can_authorize: false, callback_configured: callbackConfigured, message: '保留现有 Token 认证' };
    try {
      await discoverOAuth(server.url, this.allowedOrigins, this.fetchImpl, url => fetchJson(this.fetchImpl, url, undefined, 4000));
      if (this.redirectUri) fixedRedirectUrl(this.redirectUri);
      return { state: 'oauth', can_authorize: callbackConfigured, callback_configured: callbackConfigured, message: callbackConfigured ? '已发现 OAuth，点击认证' : '已发现 OAuth，管理员需一次性配置檐岚回调地址' };
    } catch (error) {
      if (error instanceof OAuthNotRequired) return { state: 'none', can_authorize: false, callback_configured: callbackConfigured, message: '匿名 MCP 握手成功，无需 OAuth' };
      return { state: 'unknown', can_authorize: false, callback_configured: callbackConfigured, message: '未能确认可用的一键认证；可重试检查，或使用服务要求的 Token/Header' };
    }
  }

  async start(serverId: string, userKey: string): Promise<{ authorizationUrl: string; expiresAt: Date }> {
    const server = await this.oauthServer(serverId);
    this.validateConfiguration(server);
    const callback = fixedRedirectUrl(this.redirectUri!);
    for (const [state, pending] of this.pending) if (this.now() - pending.createdAt > STATE_TTL_MS) this.pending.delete(state);
    if (this.pending.size >= 100) throw new AppError('rate_limit', { message: 'too many pending OAuth requests' });
    const { resource, issuer, authorizationEndpoint, tokenEndpoint, registrationEndpoint, scope } = await discoverOAuth(server.url, this.allowedOrigins, this.fetchImpl, url => fetchJson(this.fetchImpl, url, undefined, 4000));
    const registered = await this.requestJson(registrationEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Yanlan Backend', redirect_uris: [callback], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
    if (typeof registered.client_id !== 'string' || registered.client_id === '') throw new AppError('provider_unconfigured', { message: '动态客户端注册未返回 client_id' });
    if (typeof registered.client_secret === 'string') throw new AppError('provider_unconfigured', { message: '服务端返回未预期 client_secret，需独立机密客户端设计' });
    this.invalidateServer(serverId);
    const state = base64Url(randomBytes(32));
    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    this.pending.set(state, { serverId, userKey, redirectUri: callback, verifier, clientId: registered.client_id, tokenEndpoint: tokenEndpoint.href, issuer: issuer.href, resource: resource.href, enabledAtStart: server.enabled, createdAt: this.now() });
    const authorizationUrl = new URL(authorizationEndpoint);
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: registered.client_id, redirect_uri: callback, state, code_challenge: challenge, code_challenge_method: 'S256', resource: resource.href })) authorizationUrl.searchParams.set(key, value);
    if (scope) authorizationUrl.searchParams.set('scope', scope);
    return { authorizationUrl: authorizationUrl.href, expiresAt: new Date(this.now() + STATE_TTL_MS) };
  }

  async callback(input: { state: string; code?: string; error?: string }, context: OAuthMutationContext = {}): Promise<{ serverId: string }> {
    const pending = this.pending.get(input.state);
    this.pending.delete(input.state);
    if (pending === undefined || this.now() - pending.createdAt > STATE_TTL_MS) throw new AppError('forbidden', { message: 'OAuth state 无效、已使用或已过期' });
    if (input.error !== undefined || input.code === undefined || input.code === '') throw new AppError('provider_unconfigured', { message: 'OAuth authorization_failed' });
    const current = await this.repo.findById(pending.serverId);
    let currentResource: string | undefined;
    try { currentResource = current === undefined ? undefined : strictHttpsUrl(current.url).href; }
    catch { currentResource = undefined; }
    if (current === undefined || current.authType !== 'oauth' || current.enabled !== pending.enabledAtStart || currentResource !== pending.resource) {
      throw new AppError('forbidden', { message: 'OAuth state 对应的 server 已删除、变更或停用' });
    }
    const raw = await this.requestJson(new URL(pending.tokenEndpoint), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: formBody({ grant_type: 'authorization_code', code: input.code, client_id: pending.clientId, redirect_uri: pending.redirectUri, code_verifier: pending.verifier, resource: pending.resource }) });
    await this.persist(pending.serverId, this.tokenBundle(raw, pending), { ...context, expectedResource: pending.resource, expectedEnabled: pending.enabledAtStart });
    return { serverId: pending.serverId };
  }

  async status(server: MCPServerRow): Promise<OAuthStatus> {
    if (server.authType !== 'oauth') return { needsAuthorization: false, connected: server.authType === 'none' || server.authTokenRef !== null, expiryAvailable: false };
    if (server.authTokenCiphertext === null || server.authTokenRef === null) return { needsAuthorization: true, connected: false, expiryAvailable: false };
    try { const bundle = await this.read(server);const expired = bundle.expires_at !== undefined && bundle.expires_at <= this.now() && !bundle.refresh_token;return { needsAuthorization: expired, connected: !expired, expiryAvailable: bundle.expires_at !== undefined }; }
    catch { return { needsAuthorization: true, connected: false, expiryAvailable: false, errorCategory: 'authorization_failed' }; }
  }

  async accessToken(server: MCPServerRow, force = false): Promise<string | undefined> {
    if (server.authType !== 'oauth') return server.authType === 'bearer' ? this.secrets.decrypt(server.authTokenCiphertext!.toString('utf8')) : undefined;
    const bundle = await this.read(server);
    if (!force && (bundle.expires_at === undefined || bundle.expires_at - this.now() > REFRESH_EARLY_MS)) return bundle.access_token;
    if (bundle.refresh_token === undefined) throw new AppError('provider_unconfigured', { message: 'OAuth needs_authorization' });
    const existing = this.refreshes.get(server.id);
    if (existing !== undefined) return existing;
    const refresh = this.refresh(server, bundle).finally(() => this.refreshes.delete(server.id));
    this.refreshes.set(server.id, refresh);
    return refresh;
  }

  async revoke(serverId: string, context: OAuthMutationContext = {}): Promise<void> {
    this.invalidateServer(serverId);
    const server = await this.oauthServer(serverId);
    if (this.persister !== undefined) await this.persister.revoked(server.id, context);
    else await this.repo.update(server.id, { authTokenRef: null, authTokenCiphertext: null, status: 'disconnected' });
  }

  invalidateServer(serverId: string): void {
    for (const [state, pending] of this.pending) if (pending.serverId === serverId) this.pending.delete(state);
  }

  private async requestJson(url: URL, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
    try { return await fetchJson(this.fetchImpl, url, init, timeoutMs); }
    catch { throw new AppError('provider_unconfigured', { message: 'OAuth endpoint 不可用或响应不符合安全契约' }); }
  }

  private async refresh(server: MCPServerRow, bundle: TokenBundle): Promise<string> {
    try {
      const raw = await fetchJson(this.fetchImpl, new URL(bundle.token_endpoint), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: formBody({ grant_type: 'refresh_token', refresh_token: bundle.refresh_token!, client_id: bundle.client_id, resource: bundle.resource }) });
      const next = this.tokenBundle(raw, { clientId: bundle.client_id, tokenEndpoint: bundle.token_endpoint, issuer: bundle.issuer, resource: bundle.resource }, bundle.refresh_token);
      await this.persist(server.id, next, {}, 'rotated');
      return next.access_token;
    } catch (error) {
      if (error instanceof OAuthHttpError && error.category === 'invalid_grant') {
        this.invalidateServer(server.id);
        if (this.persister !== undefined) await this.persister.invalidGrant(server.id);
        else await this.repo.update(server.id, { authTokenRef: null, authTokenCiphertext: null, status: 'error' });
      }
      throw new AppError('provider_unconfigured', { message: 'OAuth refresh_failed' });
    }
  }

  private tokenBundle(raw: Record<string, unknown>, source: Pick<PendingAuthorization, 'clientId' | 'tokenEndpoint' | 'issuer' | 'resource'>, fallbackRefreshToken?: string): TokenBundle {
    if (typeof raw.access_token !== 'string' || raw.access_token === '' || (raw.token_type !== undefined && String(raw.token_type).toLowerCase() !== 'bearer')) throw new AppError('provider_unconfigured', { message: 'OAuth token response 非法' });
    return { access_token: raw.access_token, token_type: 'Bearer', client_id: source.clientId, token_endpoint: source.tokenEndpoint, issuer: source.issuer, resource: source.resource, ...(typeof raw.refresh_token === 'string' ? { refresh_token: raw.refresh_token } : fallbackRefreshToken !== undefined ? { refresh_token: fallbackRefreshToken } : {}), ...(typeof raw.expires_in === 'number' && raw.expires_in > 0 ? { expires_at: this.now() + raw.expires_in * 1000 } : {}), ...(typeof raw.scope === 'string' ? { scope: raw.scope } : {}) };
  }
  private async persist(id: string, bundle: TokenBundle, context: OAuthMutationContext, kind: 'authorized' | 'rotated' = 'authorized'): Promise<void> {
    const ciphertext = await this.secrets.encrypt(JSON.stringify(bundle));
    const patch: OAuthCredentialPatch = { authTokenRef: `mcp:sk_${id}`, authTokenCiphertext: Buffer.from(ciphertext), status: 'connected' };
    if (this.persister !== undefined) {
      if (kind === 'rotated') await this.persister.rotated(id, patch);
      else await this.persister.authorized(id, patch, context);
    }
    else await this.repo.update(id, patch);
  }
  private async read(server: MCPServerRow): Promise<TokenBundle> {
    const plaintext = await this.secrets.decrypt(server.authTokenCiphertext!.toString('utf8'));
    const bundle = JSON.parse(plaintext) as TokenBundle;
    if (bundle.resource !== strictHttpsUrl(server.url).href) throw new AppError('provider_unconfigured', { message: 'OAuth resource changed; reauthorization required' });
    return bundle;
  }
  private async oauthServer(id: string): Promise<MCPServerRow> {
    const server = await this.repo.findById(id);
    if (server === undefined) throw new AppError('not_found', { message: 'mcp_server not found' });
    if (server.authType !== 'oauth') throw new AppError('invalid_state', { message: 'MCP server 不是 oauth 类型' });
    return server;
  }
}
