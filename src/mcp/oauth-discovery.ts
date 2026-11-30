import { normalizePublicBaseUrl } from '../network/public-fetch.js';
import { AppError } from '../errors/AppError.js';
import { detectOAuthProviderProfile, type OAuthProviderProfile } from './oauth-config.js';

const GOOGLE_ACCOUNTS_ORIGIN = 'https://accounts.google.com';
const GOOGLE_OAUTH2_ORIGIN = 'https://oauth2.googleapis.com';

export class OAuthNotRequired extends AppError {
  constructor() { super('invalid_state', { message: '匿名 MCP 握手成功，无需 OAuth 认证' }); }
}

export function publicOAuthUrl(value: string): URL {
  try { normalizePublicBaseUrl(value); return new URL(value); }
  catch { throw new AppError('validation_error', { message: 'OAuth 地址必须为公开 HTTPS 域名、默认端口且不含凭据或查询参数' }); }
}

function normalizeIssuerHref(url: URL): string {
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

/** No cookies, credentials, MCP tools, registration or token exchange during discovery. */
export async function resourceChallenge(resource: URL, fetchImpl: typeof fetch): Promise<{ metadata?: URL; scope?: string; unprotected?: boolean }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetchImpl(resource, { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'yanlan-auth-check', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Yanlan authorization check', version: '0.4.0' } } }), redirect: 'error', signal: controller.signal });
    try {
      if (response.ok) {
        const reader = response.body?.getReader(); let text = '', bytes = 0; const decoder = new TextDecoder();
        try {
          while (reader) {
            const chunk = await reader.read(); if (chunk.done) break;
            bytes += chunk.value.byteLength; if (bytes > 65536) return {};
            text += decoder.decode(chunk.value, { stream: true });
            const values: unknown[] = [];
            try { values.push(JSON.parse(text)); }
            catch {
              const frames = text.split(/\r?\n\r?\n/);
              for (const event of frames.slice(0, -1)) {
                const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
                if (payload) { try { values.push(JSON.parse(payload)); } catch { /* Wait only for an actual initialize result. */ } }
              }
              if (/^\s*(?:event:|data:|id:|:)/.test(text)) text = frames.at(-1) ?? '';
            }
            for (const value of values) {
              const result = value as { jsonrpc?: string; id?: string; result?: { protocolVersion?: string }; error?: unknown } | null;
              if (result?.id === 'yanlan-auth-check') return { unprotected: result.jsonrpc === '2.0' && !result.error && typeof result.result?.protocolVersion === 'string' };
            }
          }
        } finally { await reader?.cancel(); }
        return {};
      }
      if (response.status !== 401) return {};
      const header = response.headers.get('www-authenticate') ?? '';
      if (header.length > 8192) return {};
      // A following auth scheme terminates this Bearer challenge; commas between parameters do not.
      const bearer = /\bBearer\s+([\s\S]*?)(?=,\s*[A-Za-z][\w-]*\s+(?![=])|$)/i.exec(header)?.[1];
      if (!bearer) return {};
      const metadata = [...bearer.matchAll(/\bresource_metadata\s*=\s*"([^"\\]*)"/gi)];
      const scopes = [...bearer.matchAll(/\bscope\s*=\s*"([^"\\]*)"/gi)];
      if (metadata.length > 1 || scopes.length > 1) throw new AppError('validation_error', { message: 'OAuth challenge 参数重复' });
      const scope = scopes[0]?.[1];
      if (scope && (scope.length > 4096 || !/^[\x21\x23-\x5B\x5D-\x7E ]+$/.test(scope))) throw new AppError('validation_error', { message: 'OAuth scope 非法' });
      return { ...(metadata[0]?.[1] ? { metadata: publicOAuthUrl(metadata[0][1]) } : {}), ...(scope ? { scope } : {}) };
    } finally {
      if (!response.body?.locked) await response.body?.cancel();
      const session = response.headers.get('mcp-session-id');
      if (session && /^[\x21-\x7e]{1,256}$/.test(session)) {
        try { const closed = await fetchImpl(resource, { method: 'DELETE', headers: { 'mcp-session-id': session, 'mcp-protocol-version': '2025-03-26' }, redirect: 'error', signal: controller.signal }); await closed.body?.cancel(); } catch { /* Best-effort close of this check's own session only. */ }
      }
    }
  } finally { clearTimeout(timeout); }
}

class MetadataNotFound extends AppError {
  constructor() { super('provider_unconfigured', { message: 'OAuth 元数据未找到' }); }
}

export type DiscoveredOAuth = {
  resource: URL;
  issuer: URL;
  authorizationEndpoint: URL;
  tokenEndpoint: URL;
  registrationEndpoint?: URL;
  revocationEndpoint?: URL;
  supportsDcr: boolean;
  tokenEndpointAuthMethodsSupported: string[];
  scopesSupported?: string[];
  scope?: string;
  providerProfile: OAuthProviderProfile;
};

function isAllowedEndpointOrigin(
  kind: 'authorization' | 'token' | 'registration' | 'revocation',
  endpoint: URL,
  issuer: URL,
  providerProfile: OAuthProviderProfile,
): boolean {
  if (endpoint.origin === issuer.origin) return true;
  if (providerProfile === 'google_workspace' && normalizeIssuerHref(issuer) === GOOGLE_ACCOUNTS_ORIGIN) {
    if (kind === 'token' || kind === 'revocation') {
      return endpoint.origin === GOOGLE_OAUTH2_ORIGIN;
    }
  }
  return false;
}

export async function discoverOAuth(
  value: string,
  allowedOrigins: readonly string[],
  fetchImpl: typeof fetch,
  readJson: (url: URL) => Promise<Record<string, unknown>>,
): Promise<DiscoveredOAuth> {
  const resource = publicOAuthUrl(value);
  const providerProfile = detectOAuthProviderProfile(resource.href);
  const checkPolicy = (url: URL) => {
    // Optional administrator restriction. Empty policy uses the public, DNS-pinned transport.
    if (allowedOrigins.length && !allowedOrigins.includes(url.origin)) throw new AppError('provider_unconfigured', { message: 'OAuth origin 被管理员 allowlist 限制' });
  };
  checkPolicy(resource);
  let challenge: Awaited<ReturnType<typeof resourceChallenge>> = {};
  try { challenge = await resourceChallenge(resource, fetchImpl); }
  catch (error) { if (error instanceof AppError) throw error; /* Failed probes may still have valid well-known metadata. */ }
  const first = async (urls: URL[]) => {
    let allMissing = true;
    for (const url of urls) {
      checkPolicy(url);
      try { return await readJson(url); } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
        if (status !== 404 && status !== 410) allMissing = false;
      }
    }
    if (allMissing) throw new MetadataNotFound();
    throw new AppError('provider_unconfigured', { message: '无法确认 MCP 的 OAuth 元数据，请检查服务地址与网络' });
  };
  const resourcePath = resource.pathname === '/' ? '' : resource.pathname;
  let rm: Record<string, unknown>;
  try {
    rm = await first(challenge.metadata ? [challenge.metadata] : [
      ...(resourcePath ? [new URL(`/.well-known/oauth-protected-resource${resourcePath}`, resource)] : []),
      new URL('/.well-known/oauth-protected-resource', resource),
    ]);
  } catch (error) {
    if (challenge.unprotected && error instanceof MetadataNotFound) throw new OAuthNotRequired();
    throw new AppError('provider_unconfigured', { message: '无法确认 OAuth 元数据，请重试检查' });
  }
  if (rm.resource !== resource.href || !Array.isArray(rm.authorization_servers) || rm.authorization_servers.length !== 1 || typeof rm.authorization_servers[0] !== 'string') {
    throw new AppError('provider_unconfigured', { message: 'OAuth resource 不匹配或认证服务选择不唯一' });
  }
  const issuer = publicOAuthUrl(rm.authorization_servers[0]);
  if (providerProfile === 'google_workspace' && normalizeIssuerHref(issuer) !== GOOGLE_ACCOUNTS_ORIGIN) {
    throw new AppError('provider_unconfigured', { message: 'Google Workspace OAuth issuer 不在 allowlist 内' });
  }
  checkPolicy(issuer);
  const path = issuer.pathname.replace(/\/$/, '');
  const metadata = await first([
    new URL('/.well-known/oauth-authorization-server' + path, issuer),
    new URL('/.well-known/openid-configuration' + path, issuer),
    ...(path ? [new URL(path + '/.well-known/openid-configuration', issuer)] : []),
  ]);
  const metadataIssuer = publicOAuthUrl(String(metadata.issuer ?? ''));
  if (normalizeIssuerHref(metadataIssuer) !== normalizeIssuerHref(issuer)) {
    throw new AppError('provider_unconfigured', { message: 'OAuth issuer 不匹配' });
  }
  const authorizationEndpoint = publicOAuthUrl(String(metadata.authorization_endpoint ?? ''));
  const tokenEndpoint = publicOAuthUrl(String(metadata.token_endpoint ?? ''));
  const registrationEndpoint = typeof metadata.registration_endpoint === 'string' && metadata.registration_endpoint !== ''
    ? publicOAuthUrl(metadata.registration_endpoint)
    : undefined;
  const revocationEndpoint = typeof metadata.revocation_endpoint === 'string' && metadata.revocation_endpoint !== ''
    ? publicOAuthUrl(metadata.revocation_endpoint)
    : undefined;

  checkPolicy(authorizationEndpoint);
  checkPolicy(tokenEndpoint);
  if (registrationEndpoint) checkPolicy(registrationEndpoint);
  if (revocationEndpoint) checkPolicy(revocationEndpoint);

  if (
    !isAllowedEndpointOrigin('authorization', authorizationEndpoint, metadataIssuer, providerProfile) ||
    !isAllowedEndpointOrigin('token', tokenEndpoint, metadataIssuer, providerProfile) ||
    (registrationEndpoint !== undefined && !isAllowedEndpointOrigin('registration', registrationEndpoint, metadataIssuer, providerProfile)) ||
    (revocationEndpoint !== undefined && !isAllowedEndpointOrigin('revocation', revocationEndpoint, metadataIssuer, providerProfile)) ||
    !Array.isArray(metadata.code_challenge_methods_supported) ||
    !metadata.code_challenge_methods_supported.includes('S256')
  ) {
    throw new AppError('provider_unconfigured', { message: 'OAuth metadata 不满足安全契约' });
  }

  const rawAuthMethods = metadata.token_endpoint_auth_methods_supported;
  const tokenEndpointAuthMethodsSupported = Array.isArray(rawAuthMethods)
    ? rawAuthMethods.filter((m): m is string => typeof m === 'string')
    : ['client_secret_basic', 'client_secret_post'];

  const rawScopes = rm.scopes_supported;
  const scopesSupported = Array.isArray(rawScopes) && rawScopes.length <= 64 && rawScopes.every(s => typeof s === 'string' && /^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/.test(s))
    ? rawScopes
    : undefined;
  const scope = challenge.scope ?? (scopesSupported ? scopesSupported.join(' ') : undefined);

  return {
    resource,
    issuer: metadataIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    supportsDcr: registrationEndpoint !== undefined,
    tokenEndpointAuthMethodsSupported,
    ...(scopesSupported ? { scopesSupported } : {}),
    ...(scope ? { scope } : {}),
    providerProfile,
  };
}
