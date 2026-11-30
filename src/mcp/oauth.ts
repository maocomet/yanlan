import { publicProviderFetch } from '../network/public-fetch.js';
import { discoverOAuth, publicOAuthUrl, OAuthNotRequired } from './oauth-discovery.js';
import {
  detectOAuthProviderProfile,
  GOOGLE_GMAIL_DEFAULT_SCOPES,
  isGmailMcpUrl,
  McpOAuthClientConfigService,
  type OAuthClientMode,
  type OAuthProviderProfile,
} from './oauth-config.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors/AppError.js';
import type { MCPServerRepository, MCPServerRow } from '../repository/mcp-server.js';
import type { SecretStore } from '../secret/SecretStore.js';
import {
  InMemoryMcpOAuthStateStore,
  type McpOAuthStateStore,
  type OAuthTokenEndpointAuthMethod,
  type PendingAuthorization,
} from './oauth-state.js';

const STATE_TTL_MS = 10 * 60_000;
const DUPLICATE_CALLBACK_WINDOW_MS = 60_000;
const DUPLICATE_WAIT_MAX_MS = 5_000;
const DUPLICATE_POLL_INTERVAL_MS = 100;
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_EARLY_MS = 60_000;

type TokenEndpointAuthMethod = OAuthTokenEndpointAuthMethod;

type TokenBundle = {
  access_token: string;
  refresh_token?: string;
  token_type: 'Bearer';
  expires_at?: number;
  client_id: string;
  token_endpoint: string;
  issuer: string;
  resource: string;
  scope?: string;
  auth_mode?: OAuthClientMode;
  provider_profile?: OAuthProviderProfile;
  token_endpoint_auth_method?: TokenEndpointAuthMethod;
  revocation_endpoint?: string;
};

export type OAuthMutationContext = {
  requestId?: string;
  ip?: string;
  expectedResource?: string;
  expectedEnabled?: number;
  allowCompletedDuplicate?: boolean;
  stateHash?: string;
};
export type OAuthCredentialPatch = { authTokenRef: string | null; authTokenCiphertext: Buffer | null; status: 'connected' | 'disconnected' | 'error' };
export type McpOAuthPersister = {
  authorized: (serverId: string, patch: OAuthCredentialPatch, context: OAuthMutationContext) => Promise<void>;
  rotated: (serverId: string, patch: OAuthCredentialPatch) => Promise<void>;
  revoked: (serverId: string, context: OAuthMutationContext) => Promise<void>;
  invalidGrant: (serverId: string) => Promise<void>;
};
export type OAuthStatus = {
  needsAuthorization: boolean;
  connected: boolean;
  expiryAvailable: boolean;
  hasRefreshToken?: boolean;
  providerProfile?: OAuthProviderProfile;
  mode?: OAuthClientMode;
  errorCategory?: 'authorization_failed';
};
export type OAuthDiscoverySummary = {
  state: 'oauth' | 'unknown' | 'manual' | 'none';
  mode: 'dcr' | 'preregistered' | 'none' | 'manual' | 'unknown';
  supports_dcr: boolean;
  needs_client_config: boolean;
  can_authorize: boolean;
  callback_configured: boolean;
  redirect_uri: string | null;
  provider_profile: OAuthProviderProfile;
  scopes_supported: string[];
  recommended_scopes: string[];
  message: string;
};
export type OAuthRevokeResult = {
  local_revoked: true;
  remote_revoked: boolean;
  remote_revoke_url?: string;
};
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
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OAuthHttpError('unknown');
    return value as Record<string, unknown>;
  } catch {
    throw new OAuthHttpError('unknown');
  }
}
async function fetchJson(fetchImpl: typeof fetch, url: URL, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
    if (response.status >= 300 && response.status < 400) throw new OAuthHttpError('unknown');
    if (response.status === 404 || response.status === 410) { await response.body?.cancel(); throw new OAuthHttpError('unknown', response.status); }
    const body = await readBoundedJson(response);
    if (!response.ok) throw new OAuthHttpError(safeOAuthError(body.error), response.status);
    return body;
  } catch (error) {
    if (error instanceof OAuthHttpError) throw error;
    throw new OAuthHttpError('unknown');
  } finally { clearTimeout(timeout); }
}
function formBody(value: Record<string, string>): string { return new URLSearchParams(value).toString(); }
function basicClientAuthHeader(clientId: string, clientSecret: string): string {
  const credentials = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

export class McpOAuthService {
  private readonly refreshes = new Map<string, Promise<string>>();
  private readonly stateStore: McpOAuthStateStore;

  constructor(
    private readonly repo: Pick<MCPServerRepository, 'findById' | 'update'>,
    private readonly secrets: SecretStore,
    private readonly redirectUri: string | undefined,
    private readonly allowedOrigins: readonly string[] = [],
    private readonly fetchImpl: typeof fetch = publicProviderFetch,
    private readonly now: () => number = Date.now,
    private readonly persister?: McpOAuthPersister,
    private readonly oauthConfig?: McpOAuthClientConfigService,
    stateStore?: McpOAuthStateStore,
  ) {
    this.stateStore = stateStore ?? new InMemoryMcpOAuthStateStore(this.now);
  }

  getRedirectMeta(): { redirect_uri: string | null; callback_configured: boolean } {
    if (!this.redirectUri) return { redirect_uri: null, callback_configured: false };
    try {
      return { redirect_uri: fixedRedirectUrl(this.redirectUri), callback_configured: true };
    } catch {
      return { redirect_uri: null, callback_configured: false };
    }
  }

  validateConfiguration(server: Pick<MCPServerRow, 'url' | 'enabled'>): void {
    if (!this.redirectUri) throw new AppError('provider_unconfigured', { message: 'MCP_OAUTH_REDIRECT_URI 未配置' });
    fixedRedirectUrl(this.redirectUri);
    const resource = strictHttpsUrl(server.url);
    if (this.allowedOrigins.length && !this.allowedOrigins.includes(resource.origin)) throw new AppError('provider_unconfigured', { message: 'MCP OAuth resource origin 未加入 allowlist' });
  }

  configurationReady(server: MCPServerRow): boolean {
    try { this.validateConfiguration(server); return true; } catch { return false; }
  }

  /** Discovery never changes auth type, credentials or connection state. */
  async discover(server: MCPServerRow): Promise<OAuthDiscoverySummary> {
    const { redirect_uri: redirectUri, callback_configured: callbackConfigured } = this.getRedirectMeta();
    const profile = detectOAuthProviderProfile(server.url);
    if (server.authType === 'bearer') {
      return {
        state: 'manual',
        mode: 'manual',
        supports_dcr: false,
        needs_client_config: false,
        can_authorize: false,
        callback_configured: callbackConfigured,
        redirect_uri: redirectUri,
        provider_profile: profile,
        scopes_supported: [],
        recommended_scopes: [],
        message: '保留现有 Token 认证',
      };
    }
    const pre = await this.oauthConfig?.get(server.id);
    try {
      const discovered = await discoverOAuth(server.url, this.allowedOrigins, this.fetchImpl, url => fetchJson(this.fetchImpl, url, undefined, 4000));
      if (this.redirectUri) fixedRedirectUrl(this.redirectUri);
      const scopesSupported = discovered.scopesSupported ?? (discovered.scope ? discovered.scope.split(/\s+/).filter(Boolean) : []);
      const recommendedScopes = isGmailMcpUrl(server.url) ? [...GOOGLE_GMAIL_DEFAULT_SCOPES] : scopesSupported;
      const needsClientConfig = pre === undefined && !discovered.supportsDcr;
      const canAuthorize = callbackConfigured && !needsClientConfig;
      const mode: OAuthDiscoverySummary['mode'] = pre !== undefined ? 'preregistered' : discovered.supportsDcr ? 'dcr' : 'preregistered';
      let message: string;
      if (!callbackConfigured) message = '已发现 OAuth，管理员需一次性配置檐岚回调地址';
      else if (needsClientConfig) message = '此服务需要预注册 OAuth 客户端，请在连接设置中填写 Client ID';
      else message = '已发现 OAuth，点击认证';
      return {
        state: 'oauth',
        mode,
        supports_dcr: discovered.supportsDcr,
        needs_client_config: needsClientConfig,
        can_authorize: canAuthorize,
        callback_configured: callbackConfigured,
        redirect_uri: redirectUri,
        provider_profile: discovered.providerProfile,
        scopes_supported: scopesSupported,
        recommended_scopes: recommendedScopes,
        message,
      };
    } catch (error) {
      if (error instanceof OAuthNotRequired) {
        return {
          state: 'none',
          mode: 'none',
          supports_dcr: false,
          needs_client_config: false,
          can_authorize: false,
          callback_configured: callbackConfigured,
          redirect_uri: redirectUri,
          provider_profile: profile,
          scopes_supported: [],
          recommended_scopes: [],
          message: '匿名 MCP 握手成功，无需 OAuth',
        };
      }
      return {
        state: 'unknown',
        mode: pre !== undefined ? 'preregistered' : 'unknown',
        supports_dcr: false,
        needs_client_config: false,
        can_authorize: false,
        callback_configured: callbackConfigured,
        redirect_uri: redirectUri,
        provider_profile: profile,
        scopes_supported: [],
        recommended_scopes: isGmailMcpUrl(server.url) ? [...GOOGLE_GMAIL_DEFAULT_SCOPES] : [],
        message: '未能确认可用的一键认证；可重试检查，或使用服务要求的 Token/Header',
      };
    }
  }

  async start(serverId: string, userKey: string, opts?: { forceConsent?: boolean }): Promise<{ authorizationUrl: string; expiresAt: Date }> {
    const server = await this.oauthServer(serverId);
    this.validateConfiguration(server);
    const callback = fixedRedirectUrl(this.redirectUri!);
    const discovered = await discoverOAuth(server.url, this.allowedOrigins, this.fetchImpl, url => fetchJson(this.fetchImpl, url, undefined, 4000));

    const pre = await this.oauthConfig?.get(serverId);
    let clientId: string;
    let authMode: OAuthClientMode;
    let tokenEndpointAuthMethod: TokenEndpointAuthMethod;
    let scope: string | undefined;

    if (pre !== undefined) {
      clientId = pre.clientId;
      authMode = pre.mode;
      if (pre.mode === 'preregistered_confidential') {
        if (discovered.tokenEndpointAuthMethodsSupported.includes('client_secret_post')) {
          tokenEndpointAuthMethod = 'client_secret_post';
        } else if (discovered.tokenEndpointAuthMethodsSupported.includes('client_secret_basic')) {
          tokenEndpointAuthMethod = 'client_secret_basic';
        } else {
          tokenEndpointAuthMethod = 'client_secret_post';
        }
      } else {
        tokenEndpointAuthMethod = 'none';
      }
      if (pre.scopes.length > 0) {
        scope = pre.scopes.join(' ');
      } else if (isGmailMcpUrl(server.url)) {
        scope = GOOGLE_GMAIL_DEFAULT_SCOPES.join(' ');
      } else {
        scope = discovered.scope;
      }
    } else {
      if (discovered.registrationEndpoint === undefined) {
        throw new AppError('provider_unconfigured', {
          message: '此认证服务需要预注册客户端，请在连接设置中填写 Client ID',
          userMessage: '此服务未提供动态客户端注册，请在连接设置中填写 OAuth Client ID',
        });
      }
      const registered = await this.requestJson(discovered.registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Yanlan Backend',
          redirect_uris: [callback],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      if (typeof registered.client_id !== 'string' || registered.client_id === '') {
        throw new AppError('provider_unconfigured', { message: '动态客户端注册未返回 client_id' });
      }
      if (typeof registered.client_secret === 'string') {
        throw new AppError('provider_unconfigured', { message: '服务端返回未预期 client_secret，需独立机密客户端设计' });
      }
      clientId = registered.client_id;
      authMode = 'dcr';
      tokenEndpointAuthMethod = 'none';
      scope = discovered.scope;
    }

    let hasExistingRefreshToken = false;
    if (server.authTokenCiphertext !== null) {
      try {
        const existingBundle = await this.read(server);
        hasExistingRefreshToken =
          typeof existingBundle.refresh_token === 'string' &&
          existingBundle.refresh_token !== '' &&
          existingBundle.client_id === clientId &&
          existingBundle.issuer === discovered.issuer.href;
      } catch {
        hasExistingRefreshToken = false;
      }
    }

    const createdAt = this.now();
    const expiresAt = new Date(createdAt + STATE_TTL_MS);
    const state = base64Url(randomBytes(32));
    const verifier = base64Url(randomBytes(32));
    const challenge = base64Url(createHash('sha256').update(verifier).digest());
    await this.stateStore.create(
      state,
      {
        serverId,
        userKey,
        redirectUri: callback,
        verifier,
        clientId,
        authMode,
        providerProfile: discovered.providerProfile,
        tokenEndpointAuthMethod,
        tokenEndpoint: discovered.tokenEndpoint.href,
        ...(discovered.revocationEndpoint ? { revocationEndpoint: discovered.revocationEndpoint.href } : {}),
        issuer: discovered.issuer.href,
        resource: discovered.resource.href,
        ...(scope ? { scope } : {}),
        enabledAtStart: server.enabled,
        createdAt,
      },
      expiresAt,
    );
    const authorizationUrl = new URL(discovered.authorizationEndpoint);
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('client_id', clientId);
    authorizationUrl.searchParams.set('redirect_uri', callback);
    authorizationUrl.searchParams.set('state', state);
    authorizationUrl.searchParams.set('code_challenge', challenge);
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    if (discovered.providerProfile !== 'google_workspace') {
      authorizationUrl.searchParams.set('resource', discovered.resource.href);
    } else {
      authorizationUrl.searchParams.set('access_type', 'offline');
      authorizationUrl.searchParams.set('include_granted_scopes', 'true');
      if (!hasExistingRefreshToken || opts?.forceConsent === true) {
        authorizationUrl.searchParams.set('prompt', 'consent');
      }
    }
    if (scope) authorizationUrl.searchParams.set('scope', scope);
    return { authorizationUrl: authorizationUrl.href, expiresAt };
  }

  async callback(
    input: { state: string; code?: string; error?: string },
    context: OAuthMutationContext = {},
  ): Promise<{ serverId: string; duplicateCompleted?: boolean }> {
    const claimed = await this.stateStore.consume(input.state, input.code);
    if (claimed.kind === 'not_claimed') {
      if (
        context.allowCompletedDuplicate === true &&
        input.error === undefined &&
        typeof input.code === 'string' &&
        input.code !== '' &&
        claimed.codeHash !== null
      ) {
        const duplicate = await this.resolveDuplicateCompletedCallback(claimed.stateHash, claimed.codeHash);
        if (duplicate !== undefined) {
          return duplicate;
        }
      }
      throw new AppError('forbidden', { message: 'OAuth state 无效、已使用或已过期' });
    }

    const { pending, stateHash } = claimed;
    try {
      if (this.now() - pending.createdAt > STATE_TTL_MS) {
        throw new AppError('forbidden', { message: 'OAuth state 无效、已使用或已过期' });
      }
      if (input.error !== undefined || input.code === undefined || input.code === '') {
        throw new AppError('provider_unconfigured', { message: 'OAuth authorization_failed' });
      }
      const current = await this.repo.findById(pending.serverId);
      let currentResource: string | undefined;
      try { currentResource = current === undefined ? undefined : strictHttpsUrl(current.url).href; }
      catch { currentResource = undefined; }
      if (current === undefined || current.authType !== 'oauth' || current.enabled !== pending.enabledAtStart || currentResource !== pending.resource) {
        throw new AppError('forbidden', { message: 'OAuth state 对应的 server 已删除、变更或停用' });
      }

      let clientSecret: string | undefined;
      if (pending.authMode !== 'dcr') {
        const currentPre = await this.oauthConfig?.get(pending.serverId);
        if (currentPre === undefined || currentPre.clientId !== pending.clientId || currentPre.mode !== pending.authMode) {
          throw new AppError('forbidden', { message: 'OAuth 客户端配置已变更，请重新发起认证' });
        }
        if (pending.authMode === 'preregistered_confidential') {
          clientSecret = await this.oauthConfig?.getDecryptedSecret(currentPre);
          if (!clientSecret) {
            throw new AppError('provider_unconfigured', { message: 'OAuth Client Secret 不可用，请重新保存凭据' });
          }
        }
      }

      let fallbackRefreshToken: string | undefined;
      if (current.authTokenCiphertext !== null) {
        try {
          const previous = await this.read(current);
          if (previous.client_id === pending.clientId && previous.issuer === pending.issuer && previous.resource === pending.resource) {
            fallbackRefreshToken = previous.refresh_token;
          }
        } catch {
          fallbackRefreshToken = undefined;
        }
      }

      const tokenParams: Record<string, string> = {
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      };
      if (pending.providerProfile !== 'google_workspace') {
        tokenParams.resource = pending.resource;
      }
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
      if (pending.tokenEndpointAuthMethod === 'client_secret_basic' && clientSecret !== undefined) {
        headers.authorization = basicClientAuthHeader(pending.clientId, clientSecret);
      } else {
        tokenParams.client_id = pending.clientId;
        if (pending.tokenEndpointAuthMethod === 'client_secret_post' && clientSecret !== undefined) {
          tokenParams.client_secret = clientSecret;
        }
      }

      const raw = await this.requestJson(new URL(pending.tokenEndpoint), {
        method: 'POST',
        headers,
        body: formBody(tokenParams),
      });
      await this.persist(
        pending.serverId,
        this.tokenBundle(raw, pending, fallbackRefreshToken),
        { ...context, stateHash, expectedResource: pending.resource, expectedEnabled: pending.enabledAtStart },
      );
      return { serverId: pending.serverId };
    } catch (error) {
      await this.stateStore.markFailed(stateHash);
      throw error;
    }
  }

  private async resolveDuplicateCompletedCallback(
    stateHash: string,
    codeHash: string,
  ): Promise<{ serverId: string; duplicateCompleted: true } | undefined> {
    const deadline = Date.now() + DUPLICATE_WAIT_MAX_MS;
    const expectedCodeBuf = Buffer.from(codeHash, 'utf8');
    for (;;) {
      const rec = await this.stateStore.inspectConsumed(stateHash);
      if (rec === undefined) return undefined;
      if (rec.expiresAt.getTime() <= this.now()) return undefined;
      if (rec.codeHash === null || rec.consumedAt === null) return undefined;
      if (this.now() - rec.consumedAt.getTime() > DUPLICATE_CALLBACK_WINDOW_MS) return undefined;
      const recordedBuf = Buffer.from(rec.codeHash, 'utf8');
      if (recordedBuf.length !== expectedCodeBuf.length || !timingSafeEqual(recordedBuf, expectedCodeBuf)) {
        return undefined;
      }
      if (rec.status === 'failed' || rec.status === 'pending') return undefined;
      if (rec.status === 'completed') {
        const current = await this.repo.findById(rec.serverId);
        if (current === undefined || current.authType !== 'oauth' || current.authTokenCiphertext === null) {
          return undefined;
        }
        return { serverId: rec.serverId, duplicateCompleted: true };
      }
      if (Date.now() >= deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, DUPLICATE_POLL_INTERVAL_MS));
    }
  }

  async status(server: MCPServerRow): Promise<OAuthStatus> {
    const profile = detectOAuthProviderProfile(server.url);
    const pre = await this.oauthConfig?.get(server.id);
    if (server.authType !== 'oauth') {
      return {
        needsAuthorization: false,
        connected: server.authType === 'none' || server.authTokenRef !== null,
        expiryAvailable: false,
        providerProfile: profile,
      };
    }
    if (server.authTokenCiphertext === null || server.authTokenRef === null) {
      return {
        needsAuthorization: true,
        connected: false,
        expiryAvailable: false,
        providerProfile: profile,
        mode: pre?.mode ?? 'dcr',
      };
    }
    try {
      const bundle = await this.read(server);
      const expired = bundle.expires_at !== undefined && bundle.expires_at <= this.now() && !bundle.refresh_token;
      return {
        needsAuthorization: expired,
        connected: !expired,
        expiryAvailable: bundle.expires_at !== undefined,
        hasRefreshToken: typeof bundle.refresh_token === 'string' && bundle.refresh_token !== '',
        providerProfile: bundle.provider_profile ?? profile,
        mode: bundle.auth_mode ?? pre?.mode ?? 'dcr',
      };
    } catch {
      return {
        needsAuthorization: true,
        connected: false,
        expiryAvailable: false,
        providerProfile: profile,
        mode: pre?.mode ?? 'dcr',
        errorCategory: 'authorization_failed',
      };
    }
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

  async revoke(serverId: string, context: OAuthMutationContext = {}): Promise<OAuthRevokeResult> {
    await this.invalidateServer(serverId);
    const server = await this.oauthServer(serverId);
    const profile = detectOAuthProviderProfile(server.url);
    let remoteRevoked = false;
    let remoteRevokeUrl: string | undefined =
      profile === 'google_workspace' ? 'https://myaccount.google.com/permissions' : undefined;
    if (server.authTokenCiphertext !== null) {
      try {
        const bundle = await this.read(server);
        if (bundle.revocation_endpoint) {
          if (!remoteRevokeUrl && (bundle.provider_profile ?? profile) === 'google_workspace') {
            remoteRevokeUrl = 'https://myaccount.google.com/permissions';
          }
          const tokenToRevoke = bundle.refresh_token || bundle.access_token;
          if (tokenToRevoke) {
            const params: Record<string, string> = { token: tokenToRevoke };
            if (bundle.refresh_token) params.token_type_hint = 'refresh_token';
            const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
            let clientSecret: string | undefined;
            if (bundle.auth_mode === 'preregistered_confidential') {
              const pre = await this.oauthConfig?.get(server.id);
              if (pre && pre.clientId === bundle.client_id) {
                clientSecret = await this.oauthConfig?.getDecryptedSecret(pre);
              }
            }
            if (bundle.token_endpoint_auth_method === 'client_secret_basic' && clientSecret !== undefined) {
              headers.authorization = basicClientAuthHeader(bundle.client_id, clientSecret);
            } else {
              params.client_id = bundle.client_id;
              if (clientSecret !== undefined) params.client_secret = clientSecret;
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4000);
            try {
              const res = await this.fetchImpl(new URL(bundle.revocation_endpoint), {
                method: 'POST',
                headers,
                body: formBody(params),
                redirect: 'manual',
                signal: controller.signal,
              });
              await res.body?.cancel();
              remoteRevoked = res.ok;
            } finally {
              clearTimeout(timer);
            }
          }
        }
      } catch {
        remoteRevoked = false;
      }
    }
    if (this.persister !== undefined) await this.persister.revoked(server.id, context);
    else await this.repo.update(server.id, { authTokenRef: null, authTokenCiphertext: null, status: 'disconnected' });
    return { local_revoked: true, remote_revoked: remoteRevoked, ...(remoteRevokeUrl ? { remote_revoke_url: remoteRevokeUrl } : {}) };
  }

  async invalidateServer(serverId: string): Promise<void> {
    await this.stateStore.invalidateServer(serverId);
  }

  private async requestJson(url: URL, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
    try { return await fetchJson(this.fetchImpl, url, init, timeoutMs); }
    catch { throw new AppError('provider_unconfigured', { message: 'OAuth endpoint 不可用或响应不符合安全契约' }); }
  }

  private async refresh(server: MCPServerRow, bundle: TokenBundle): Promise<string> {
    try {
      const authMode: OAuthClientMode = bundle.auth_mode ?? 'dcr';
      const profile: OAuthProviderProfile = bundle.provider_profile ?? detectOAuthProviderProfile(server.url);
      let authMethod: TokenEndpointAuthMethod = bundle.token_endpoint_auth_method ?? 'none';
      let clientSecret: string | undefined;

      if (authMode === 'preregistered_confidential') {
        const pre = await this.oauthConfig?.get(server.id);
        if (pre === undefined || pre.clientId !== bundle.client_id || pre.mode !== 'preregistered_confidential') {
          throw new OAuthHttpError('unauthorized_client');
        }
        clientSecret = await this.oauthConfig?.getDecryptedSecret(pre);
        if (!clientSecret) {
          throw new OAuthHttpError('unauthorized_client');
        }
        if (authMethod === 'none') authMethod = 'client_secret_post';
      }

      const params: Record<string, string> = {
        grant_type: 'refresh_token',
        refresh_token: bundle.refresh_token!,
      };
      if (profile !== 'google_workspace') {
        params.resource = bundle.resource;
      }
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
      if (authMethod === 'client_secret_basic' && clientSecret !== undefined) {
        headers.authorization = basicClientAuthHeader(bundle.client_id, clientSecret);
      } else {
        params.client_id = bundle.client_id;
        if (authMethod === 'client_secret_post' && clientSecret !== undefined) {
          params.client_secret = clientSecret;
        }
      }

      const raw = await fetchJson(this.fetchImpl, new URL(bundle.token_endpoint), {
        method: 'POST',
        headers,
        body: formBody(params),
      });
      const next = this.tokenBundle(
        raw,
        {
          clientId: bundle.client_id,
          tokenEndpoint: bundle.token_endpoint,
          revocationEndpoint: bundle.revocation_endpoint,
          issuer: bundle.issuer,
          resource: bundle.resource,
          authMode,
          providerProfile: profile,
          tokenEndpointAuthMethod: authMethod,
          scope: bundle.scope,
        },
        bundle.refresh_token,
      );
      await this.persist(server.id, next, {}, 'rotated');
      return next.access_token;
    } catch (error) {
      if (error instanceof OAuthHttpError && (error.category === 'invalid_grant' || error.category === 'unauthorized_client')) {
        await this.invalidateServer(server.id);
        if (this.persister !== undefined) await this.persister.invalidGrant(server.id);
        else await this.repo.update(server.id, { authTokenRef: null, authTokenCiphertext: null, status: 'error' });
      }
      throw new AppError('provider_unconfigured', { message: 'OAuth refresh_failed' });
    }
  }

  private tokenBundle(
    raw: Record<string, unknown>,
    source: Pick<PendingAuthorization, 'clientId' | 'tokenEndpoint' | 'revocationEndpoint' | 'issuer' | 'resource' | 'authMode' | 'providerProfile' | 'tokenEndpointAuthMethod' | 'scope'>,
    fallbackRefreshToken?: string,
  ): TokenBundle {
    if (typeof raw.access_token !== 'string' || raw.access_token === '' || (raw.token_type !== undefined && String(raw.token_type).toLowerCase() !== 'bearer')) {
      throw new AppError('provider_unconfigured', { message: 'OAuth token response 非法' });
    }
    const scope = typeof raw.scope === 'string' && raw.scope !== '' ? raw.scope : source.scope;
    return {
      access_token: raw.access_token,
      token_type: 'Bearer',
      client_id: source.clientId,
      token_endpoint: source.tokenEndpoint,
      ...(source.revocationEndpoint ? { revocation_endpoint: source.revocationEndpoint } : {}),
      issuer: source.issuer,
      resource: source.resource,
      auth_mode: source.authMode,
      provider_profile: source.providerProfile,
      token_endpoint_auth_method: source.tokenEndpointAuthMethod,
      ...(typeof raw.refresh_token === 'string' && raw.refresh_token !== ''
        ? { refresh_token: raw.refresh_token }
        : fallbackRefreshToken !== undefined
          ? { refresh_token: fallbackRefreshToken }
          : {}),
      ...(typeof raw.expires_in === 'number' && raw.expires_in > 0 ? { expires_at: this.now() + raw.expires_in * 1000 } : {}),
      ...(scope ? { scope } : {}),
    };
  }

  private async persist(id: string, bundle: TokenBundle, context: OAuthMutationContext, kind: 'authorized' | 'rotated' = 'authorized'): Promise<void> {
    const ciphertext = await this.secrets.encrypt(JSON.stringify(bundle));
    const patch: OAuthCredentialPatch = { authTokenRef: `mcp:sk_${id}`, authTokenCiphertext: Buffer.from(ciphertext), status: 'connected' };
    if (this.persister !== undefined) {
      if (kind === 'rotated') await this.persister.rotated(id, patch);
      else await this.persister.authorized(id, patch, context);
    } else {
      await this.repo.update(id, patch);
      if (kind === 'authorized' && context.stateHash) await this.stateStore.markCompleted(context.stateHash);
    }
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
