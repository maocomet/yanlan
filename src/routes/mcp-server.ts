import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { TransactionManager } from '../db/db.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { AppError } from '../errors/AppError.js';
import { httpStatusForCode } from '../errors/codes.js';
import { redactSensitiveText } from '../log/redact.js';
import {
  AuditLogRepository,
  MCPServerRepository,
  SyncTombstoneRepository,
} from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  isHttpUrl,
  MCP_AUTH_TYPES,
  MCP_TRANSPORTS,
  type McpServerSecretService,
  type MCPToolDiscoveryService,
} from '../mcp/index.js';
import type { McpCustomHeaderService } from '../mcp/custom-headers.js';
import type { McpOAuthClientConfigService, McpOAuthClientSaveInput } from '../mcp/oauth-config.js';
import type { McpOAuthService } from '../mcp/oauth.js';
import { ulid } from '../types/ulid.js';
import { toMcpServerDto } from './dto.js';

export interface McpServerRouteDeps {
  tx: TransactionManager;
  service: McpServerSecretService;
  auditRepo: AuditLogRepository;
  discovery?: MCPToolDiscoveryService;
  syncNotifier?: GlobalEventBus;
  testHooks?: { beforeCommit?: () => Promise<void> };
  oauth?: McpOAuthService;
  oauthConfig?: McpOAuthClientConfigService;
  customHeaders?: McpCustomHeaderService;
  clearClientSession?: (serverId: string) => void;
}

const STATUSES = ['disconnected', 'connected', 'error'] as const;
const MCP_SERVER_NAME_UQ = 'mcp_server_name_uq';

function escapeHtmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderOAuthCompleteHtml(): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>认证完成 · 檐岚</title></head><body style="font-family:system-ui,-apple-system,sans-serif;background:#f5f5f2;color:#393d42;padding:36px 24px;text-align:center;line-height:1.6"><main style="max-width:420px;margin:24px auto;padding:28px 22px;background:#fafbf8;border:1px solid #d9ddd6;border-radius:12px"><h1 style="margin:0 0 10px;font-size:20px;font-weight:600;color:#393d42">OAuth 认证已完成</h1><p style="margin:0;font-size:14px;color:#5f665d">凭据已安全保存。请关闭此页面，返回檐岚继续。</p></main></body></html>';
}

function renderOAuthErrorHtml(message: string): string {
  const safeMessage = escapeHtmlText(redactSensitiveText(message));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权未完成 · 檐岚</title></head><body style="font-family:system-ui,-apple-system,sans-serif;background:#f5f5f2;color:#393d42;padding:36px 24px;text-align:center;line-height:1.6"><main style="max-width:420px;margin:24px auto;padding:28px 22px;background:#fafbf8;border:1px solid #e2d5ce;border-radius:12px"><h1 style="margin:0 0 10px;font-size:20px;font-weight:600;color:#7a3e2e">OAuth 授权未完成</h1><p style="margin:0 0 10px;font-size:14px;color:#393d42">${safeMessage}</p><p style="margin:0;font-size:13px;color:#747971">请关闭此页面，返回檐岚后重新发起 OAuth 认证。</p></main></body></html>`;
}

export function registerMcpServerRoutes(app: FastifyInstance, deps: McpServerRouteDeps): void {
  app.get('/api/v1/mcp-servers/oauth-meta', async () => {
    if (!deps.oauth) return { redirect_uri: null, callback_configured: false };
    return deps.oauth.getRedirectMeta();
  });

  app.get('/api/v1/mcp-servers/:id/oauth/config', async (req) => {
    const { id } = req.params as { id: string };
    const server = await deps.service.findById(id);
    if (!server) throw new AppError('not_found', { message: 'mcp_server not found' });
    const record = await deps.oauthConfig?.get(id);
    const redirectUri = deps.oauth?.getRedirectMeta().redirect_uri ?? undefined;
    if (!deps.oauthConfig) {
      return {
        oauth_config: {
          configured: false,
          mode: server.authType === 'oauth' ? 'dcr' : 'dcr',
          provider_profile: 'generic',
          client_id: null,
          has_client_secret: false,
          scopes: [],
          redirect_uri: redirectUri ?? null,
          callback_configured: Boolean(redirectUri),
        },
      };
    }
    return { oauth_config: deps.oauthConfig.toDto(record, server.url, redirectUri) };
  });

  app.put(
    '/api/v1/mcp-servers/:id/oauth/config',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            clear: { type: 'boolean' },
            client_id: { type: 'string' },
            client_secret: { type: 'string' },
            clear_client_secret: { type: 'boolean' },
            scopes: {
              anyOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'string' }, maxItems: 32 },
              ],
            },
          },
        },
      },
    },
    async (req) => {
      if (!deps.oauthConfig) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 客户端配置未启用' });
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as McpOAuthClientSaveInput;
      let authInvalidated = false;
      const result = await deps.tx.tx(async (client) => {
        await client.execute(sql`SELECT id FROM mcp_server WHERE id=${id} FOR UPDATE`);
        const repo = new MCPServerRepository(client);
        const server = await repo.findById(id);
        if (!server) throw new AppError('not_found', { message: 'mcp_server not found' });
        if (server.authType === 'bearer' && body.clear !== true) {
          throw new AppError('invalid_state', {
            message: 'existing credential cannot be replaced',
            userMessage: '已有 Bearer Token 凭据，请新建 OAuth 连接',
          });
        }
        if (body.clear !== true) {
          const hasAuthHeader = await deps.customHeaders?.hasAuthorizationHeader(id, client);
          if (hasAuthHeader) {
            throw new AppError('validation_error', {
              message: 'Authorization header conflicts with OAuth',
              userMessage: '请先移除自定义 Authorization 请求头，再配置 OAuth',
            });
          }
        }
        const saved = await deps.oauthConfig!.save(client, id, server.url, body);
        authInvalidated = saved.authInvalidated;
        let nextServer = server;
        if (body.clear === true && server.authType === 'oauth') {
          nextServer = (await repo.update(id, {
            authType: 'none',
            authTokenRef: null,
            authTokenCiphertext: null,
            status: 'disconnected',
          })) ?? server;
        } else if (body.clear !== true) {
          const patch: Parameters<MCPServerRepository['update']>[1] = {};
          if (server.authType === 'none') patch.authType = 'oauth';
          if (saved.authInvalidated) {
            patch.authTokenRef = null;
            patch.authTokenCiphertext = null;
            patch.status = 'disconnected';
          }
          if (Object.keys(patch).length > 0) {
            nextServer = (await repo.update(id, patch)) ?? server;
          }
        }
        await new AuditLogRepository(client).create({
          actor: 'user',
          action: body.clear === true ? 'mcp_oauth_client.clear' : 'mcp_oauth_client.update',
          targetType: 'mcp_server',
          targetId: id,
          after: {
            configured: saved.record !== undefined,
            mode: saved.record?.mode ?? null,
            provider_profile: saved.record?.providerProfile ?? null,
            has_client_secret: saved.record?.hasClientSecret ?? false,
            scopes_count: saved.record?.scopes.length ?? 0,
            auth_invalidated: saved.authInvalidated,
          },
          requestId: req.id,
          ip: req.ip,
        });
        return { server: nextServer, record: saved.record };
      });
      if (authInvalidated) {
        await deps.oauth?.invalidateServer(id);
        deps.clearClientSession?.(id);
      }
      deps.syncNotifier?.bump();
      const redirectUri = deps.oauth?.getRedirectMeta().redirect_uri ?? undefined;
      return {
        mcp_server: toMcpServerDto(result.server, result.record),
        oauth_config: deps.oauthConfig.toDto(result.record, result.server.url, redirectUri),
        auth_invalidated: authInvalidated,
      };
    },
  );

  app.post(
    '/api/v1/mcp-servers/config',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'url'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            url: { type: 'string', minLength: 1 },
            description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            transport: { type: 'string', enum: [...MCP_TRANSPORTS] },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
            headers: {
              type: 'array',
              maxItems: 20,
              items: {
                type: 'object',
                required: ['name'],
                additionalProperties: false,
                properties: {
                  name: { type: 'string' },
                  value: { type: 'string' },
                },
              },
            },
            oauth_client: {
              type: 'object',
              additionalProperties: false,
              properties: {
                clear: { type: 'boolean' },
                client_id: { type: 'string' },
                client_secret: { type: 'string' },
                clear_client_secret: { type: 'boolean' },
                scopes: {
                  anyOf: [
                    { type: 'string' },
                    { type: 'array', items: { type: 'string' }, maxItems: 32 },
                  ],
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        name: string;
        url: string;
        description?: string | null;
        transport?: string;
        enabled?: boolean | number;
        headers?: Array<{ name: string; value?: string }>;
        oauth_client?: McpOAuthClientSaveInput;
      };
      const name = body.name.trim();
      const serverUrl = body.url.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      if (!isHttpUrl(serverUrl)) throw new AppError('validation_error', { message: 'url 非法（需 http(s) URL）' });
      const transport = body.transport ?? 'streamable-http';
      const wantOauth = body.oauth_client !== undefined
        && body.oauth_client.clear !== true
        && typeof body.oauth_client.client_id === 'string'
        && body.oauth_client.client_id.trim() !== '';
      const authType = wantOauth ? 'oauth' : 'none';
      const enabled = typeof body.enabled === 'boolean' ? (body.enabled ? 1 : 0) : body.enabled === 1 ? 1 : 0;

      const created = await deps.tx.tx(async (client) => {
        const repo = new MCPServerRepository(client);
        if ((await repo.countByName(name)) > 0) {
          throw new AppError('conflict', { message: `MCP server name 已存在: ${name}` });
        }
        const serverId = ulid();
        const now = new Date();
        let row;
        try {
          row = await repo.create({
            id: serverId,
            name,
            description: body.description ?? null,
            url: serverUrl,
            transport,
            authType,
            authTokenRef: null,
            authTokenCiphertext: null,
            status: 'disconnected',
            enabled,
            createdAt: now,
            updatedAt: now,
          });
        } catch (err) {
          if (isPgUniqueViolation(err, MCP_SERVER_NAME_UQ)) {
            throw new AppError('conflict', { message: `MCP server name 已存在: ${name}` });
          }
          throw err;
        }
        let headerList: Array<{ name: string; configured: boolean }> = [];
        if (body.headers !== undefined) {
          if (!deps.customHeaders) throw new AppError('provider_unconfigured', { message: '请求头服务未启用' });
          const savedHeaders = await deps.customHeaders.saveInTx(client, serverId, authType, body.headers);
          headerList = savedHeaders.names.map((n) => ({ name: n, configured: true }));
        }
        let oauthRecord;
        if (wantOauth) {
          if (!deps.oauthConfig) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 客户端配置未启用' });
          const savedOauth = await deps.oauthConfig.save(client, serverId, serverUrl, body.oauth_client!);
          oauthRecord = savedOauth.record;
        }
        await new AuditLogRepository(client).create({
          actor: 'user',
          action: 'mcp_server.create',
          targetType: 'mcp_server',
          targetId: row.id,
          after: toMcpServerDto(row, oauthRecord),
          requestId: req.id,
          ip: req.ip,
        });
        return { row, headerList, oauthRecord };
      });
      deps.syncNotifier?.bump();
      const redirectUri = deps.oauth?.getRedirectMeta().redirect_uri ?? undefined;
      reply.code(201);
      return {
        mcp_server: toMcpServerDto(created.row, created.oauthRecord),
        headers: created.headerList,
        oauth_config: deps.oauthConfig?.toDto(created.oauthRecord, created.row.url, redirectUri) ?? null,
      };
    },
  );

  app.put(
    '/api/v1/mcp-servers/:id/config',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            url: { type: 'string', minLength: 1 },
            description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            headers: {
              type: 'array',
              maxItems: 20,
              items: {
                type: 'object',
                required: ['name'],
                additionalProperties: false,
                properties: {
                  name: { type: 'string' },
                  value: { type: 'string' },
                },
              },
            },
            oauth_client: {
              type: 'object',
              additionalProperties: false,
              properties: {
                clear: { type: 'boolean' },
                client_id: { type: 'string' },
                client_secret: { type: 'string' },
                clear_client_secret: { type: 'boolean' },
                scopes: {
                  anyOf: [
                    { type: 'string' },
                    { type: 'array', items: { type: 'string' }, maxItems: 32 },
                  ],
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as {
        name?: string;
        url?: string;
        description?: string | null;
        headers?: Array<{ name: string; value?: string }>;
        oauth_client?: McpOAuthClientSaveInput;
      };
      let shouldInvalidateAuth = false;
      let shouldClearSession = false;

      const updated = await deps.tx.tx(async (client) => {
        await client.execute(sql`SELECT id FROM mcp_server WHERE id=${id} FOR UPDATE`);
        const repo = new MCPServerRepository(client);
        const existing = await repo.findById(id);
        if (!existing) throw new AppError('not_found', { message: `mcp_server not found: ${id}` });

        const nextName = body.name !== undefined ? body.name.trim() : existing.name;
        if (nextName === '') throw new AppError('validation_error', { message: 'name 不能为空' });
        if (nextName !== existing.name && (await repo.countByName(nextName)) > 0) {
          throw new AppError('conflict', { message: `MCP server name 已存在: ${nextName}` });
        }

        const nextUrl = body.url !== undefined ? body.url.trim() : existing.url;
        if (!isHttpUrl(nextUrl)) throw new AppError('validation_error', { message: 'url 非法（需 http(s) URL）' });
        const urlChanged = new URL(existing.url).href !== new URL(nextUrl).href;

        const wantSetOauth = body.oauth_client !== undefined && body.oauth_client.clear !== true;
        const wantClearOauth = body.oauth_client?.clear === true;
        if (wantSetOauth && existing.authType === 'bearer') {
          throw new AppError('invalid_state', {
            message: 'existing credential cannot be replaced',
            userMessage: '已有 Bearer Token 凭据，请新建 OAuth 连接',
          });
        }

        let targetAuthType = existing.authType;
        if (wantSetOauth && existing.authType === 'none') {
          targetAuthType = 'oauth';
        } else if (wantClearOauth && existing.authType === 'oauth') {
          targetAuthType = 'none';
        }

        let headerList: Array<{ name: string; configured: boolean }>;
        if (body.headers !== undefined) {
          if (!deps.customHeaders) throw new AppError('provider_unconfigured', { message: '请求头服务未启用' });
          const savedHeaders = await deps.customHeaders.saveInTx(client, id, targetAuthType, body.headers);
          headerList = savedHeaders.names.map((n) => ({ name: n, configured: true }));
          shouldClearSession = true;
        } else {
          headerList = (await deps.customHeaders?.list(id, client)) ?? [];
          if (targetAuthType === 'oauth' && headerList.some((h) => h.name.toLowerCase() === 'authorization')) {
            throw new AppError('validation_error', {
              message: 'Authorization header conflicts with OAuth',
              userMessage: '请先移除自定义 Authorization 请求头，再配置 OAuth',
            });
          }
        }

        let oauthRecord = await deps.oauthConfig?.get(id, client);
        if (body.oauth_client !== undefined) {
          if (!deps.oauthConfig) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 客户端配置未启用' });
          const savedOauth = await deps.oauthConfig.save(client, id, nextUrl, body.oauth_client);
          oauthRecord = savedOauth.record;
          if (savedOauth.authInvalidated) {
            shouldInvalidateAuth = true;
            shouldClearSession = true;
          }
        } else if (urlChanged && oauthRecord !== undefined && deps.oauthConfig) {
          // Keep pre-registered Client ID/Secret if URL path changed, refresh profile & invalidate tokens on URL change.
          const savedOauth = await deps.oauthConfig.save(client, id, nextUrl, {
            client_id: oauthRecord.clientId,
            scopes: oauthRecord.scopes,
          });
          oauthRecord = savedOauth.record;
        }

        if (urlChanged) {
          shouldClearSession = true;
          if (existing.authType === 'oauth' || targetAuthType === 'oauth') {
            shouldInvalidateAuth = true;
          }
        }
        if (targetAuthType !== existing.authType && existing.authType === 'oauth') {
          shouldInvalidateAuth = true;
        }

        const patch: Parameters<MCPServerRepository['update']>[1] = {};
        if (nextName !== existing.name) patch.name = nextName;
        if (body.description !== undefined) patch.description = body.description;
        if (nextUrl !== existing.url) patch.url = nextUrl;
        if (targetAuthType !== existing.authType) patch.authType = targetAuthType;
        if (shouldInvalidateAuth) {
          patch.authTokenRef = null;
          patch.authTokenCiphertext = null;
          patch.status = 'disconnected';
        } else if (body.headers !== undefined || urlChanged) {
          patch.status = 'disconnected';
        }

        let row = existing;
        if (Object.keys(patch).length > 0) {
          try {
            row = (await repo.update(id, patch)) ?? existing;
          } catch (err) {
            if (isPgUniqueViolation(err, MCP_SERVER_NAME_UQ)) {
              throw new AppError('conflict', { message: `MCP server name 已存在: ${nextName}` });
            }
            throw err;
          }
        }

        await new AuditLogRepository(client).create({
          actor: 'user',
          action: 'mcp_server.update',
          targetType: 'mcp_server',
          targetId: id,
          before: toMcpServerDto(existing),
          after: toMcpServerDto(row, oauthRecord),
          requestId: req.id,
          ip: req.ip,
        });
        return { row, headerList, oauthRecord };
      });

      if (shouldClearSession) deps.clearClientSession?.(id);
      if (shouldInvalidateAuth) {
        await deps.oauth?.invalidateServer(id);
      }
      deps.syncNotifier?.bump();
      const redirectUri = deps.oauth?.getRedirectMeta().redirect_uri ?? undefined;
      return {
        mcp_server: toMcpServerDto(updated.row, updated.oauthRecord),
        headers: updated.headerList,
        oauth_config: deps.oauthConfig?.toDto(updated.oauthRecord, updated.row.url, redirectUri) ?? null,
        auth_invalidated: shouldInvalidateAuth,
      };
    },
  );

  app.post('/api/v1/mcp-servers/:id/oauth/discover', async req => {
    if (!deps.oauth) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const server = await deps.service.findById(id);
    if (!server) throw new AppError('not_found', { message: 'mcp_server not found' });
    const rows = await deps.tx.tx(client => client.execute(sql`SELECT names FROM mcp_headers_v03 WHERE server_id=${id}`));
    if (JSON.stringify(rows.rows[0]?.names ?? []).toLowerCase().includes('authorization')) {
      const meta = deps.oauth.getRedirectMeta();
      return {
        discovery: {
          state: 'manual',
          mode: 'manual',
          supports_dcr: false,
          needs_client_config: false,
          can_authorize: false,
          callback_configured: meta.callback_configured,
          redirect_uri: meta.redirect_uri,
          message: '保留现有 Authorization 请求头认证',
        },
      };
    }
    return { discovery: await deps.oauth.discover(server) };
  });

  app.post('/api/v1/mcp-servers/:id/oauth/configure', async req => {
    const { id } = req.params as { id: string };
    await deps.tx.tx(async client => {
      await client.execute(sql`SELECT id FROM mcp_server WHERE id=${id} FOR UPDATE`);
      const repo = new MCPServerRepository(client), server = await repo.findById(id);
      if (!server) throw new AppError('not_found', { message: 'mcp_server not found' });
      if (!deps.oauth) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
      deps.oauth.validateConfiguration(server);
      if (server.authType === 'oauth') return;
      if (server.authType !== 'none' || server.authTokenRef !== null)
        throw new AppError('invalid_state', { message: 'existing credential cannot be replaced', userMessage: '已有独立认证凭据，请新建 OAuth 连接' });
      const rows = await client.execute(sql`SELECT names FROM mcp_headers_v03 WHERE server_id=${id}`);
      if (JSON.stringify(rows.rows[0]?.names ?? []).toLowerCase().includes('authorization'))
        throw new AppError('validation_error', { message: 'Authorization header conflicts with OAuth', userMessage: '请先移除自定义 Authorization 请求头，再使用 OAuth' });
      await repo.update(id, { authType: 'oauth', status: 'disconnected' });
      await new AuditLogRepository(client).create({ actor: 'user', action: 'mcp_oauth.configure', targetType: 'mcp_server', targetId: id, after: { auth_type: 'oauth' }, requestId: req.id, ip: req.ip });
    });
    deps.discovery?.unregisterServer(id);
    deps.syncNotifier?.bump();
    return { authorization: { needs_authorization: true } };
  });

  app.post('/api/v1/mcp-servers/:id/oauth/start', async (req) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { force_consent?: boolean };
    const userKey = (req as unknown as { deviceSession?: { userId?: string } }).deviceSession?.userId ?? 'single-user-admin';
    const result = await deps.oauth.start(id, userKey, { forceConsent: body.force_consent === true });
    await deps.auditRepo.create({
      actor: 'user',
      action: 'mcp_oauth.start',
      targetType: 'mcp_server',
      targetId: id,
      after: { status: 'authorization_pending' },
      requestId: req.id,
      ip: req.ip,
    });
    return { authorization: { url: result.authorizationUrl, expires_at: result.expiresAt.toISOString() } };
  });

  app.head('/api/v1/mcp-oauth/callback', async (_req, reply) => {
    reply.header('allow', 'GET');
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
    reply.code(405);
    return reply.send();
  });

  app.get('/api/v1/mcp-oauth/callback', { exposeHeadRoute: false }, async (req, reply) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const query = req.query as { state?: string; code?: string; error?: string };
    const wantsHtml = Boolean(req.headers.accept?.includes('text/html'));
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
    try {
      if (typeof query.state !== 'string' || query.state === '') throw new AppError('forbidden', { message: 'OAuth state 缺失' });
      await deps.oauth.callback(
        { state: query.state, code: query.code, error: query.error },
        { requestId: req.id, ip: req.ip, allowCompletedDuplicate: wantsHtml },
      );
      if (!wantsHtml) return { authorization: { status: 'connected' } };
      return reply.redirect('/api/v1/mcp-oauth/complete', 303);
    } catch (error) {
      if (wantsHtml && error instanceof AppError) {
        req.log.warn({ code: error.code }, 'mcp oauth callback rejected');
        reply.code(httpStatusForCode(error.code));
        reply.type('text/html; charset=utf-8');
        return renderOAuthErrorHtml(error.userMessage ?? error.message);
      }
      throw error;
    }
  });

  app.get('/api/v1/mcp-oauth/complete', { exposeHeadRoute: false }, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
    reply.type('text/html; charset=utf-8');
    return renderOAuthCompleteHtml();
  });

  app.get('/api/v1/mcp-servers/:id/oauth/status', async (req) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const server = await deps.service.findById(id);
    if (server === undefined) throw new AppError('not_found', { message: 'mcp_server not found' });
    const status = await deps.oauth.status(server);
    return {
      authorization: {
        needs_authorization: status.needsAuthorization,
        can_authorize: deps.oauth.configurationReady(server),
        connected: status.connected,
        expiry_available: status.expiryAvailable,
        has_refresh_token: status.hasRefreshToken ?? false,
        provider_profile: status.providerProfile ?? 'generic',
        mode: status.mode ?? (server.authType === 'oauth' ? 'dcr' : null),
        error_category: status.errorCategory ?? null,
      },
    };
  });

  app.post('/api/v1/mcp-servers/:id/oauth/revoke', async (req) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const result = await deps.oauth.revoke(id, { requestId: req.id, ip: req.ip });
    return { authorization: { status: 'needs_authorization', ...result } };
  });

  app.post(
    '/api/v1/mcp-servers',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'url'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            url: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            transport: { type: 'string', enum: [...MCP_TRANSPORTS] },
            auth_type: { type: 'string', enum: [...MCP_AUTH_TYPES] },
            auth_token: { type: 'string', minLength: 1 },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        name: string;
        url: string;
        description?: string;
        transport?: string;
        auth_type?: string;
        auth_token?: string;
        enabled?: boolean | number;
      };
      const row = await deps.service.create({
        name: body.name,
        url: body.url,
        description: body.description,
        transport: body.transport,
        authType: body.auth_type as never,
        authToken: body.auth_token,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'mcp_server.create',
        targetType: 'mcp_server',
        targetId: row.id,
        after: toMcpServerDto(row),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(201);
      return { mcp_server: toMcpServerDto(row) };
    },
  );

  app.get('/api/v1/mcp-servers', async () => {
    const [rows, oauthMap] = await Promise.all([
      deps.service.listAll(),
      deps.oauthConfig?.listAllMap() ?? Promise.resolve(undefined),
    ]);
    return { mcp_servers: rows.map((row) => toMcpServerDto(row, oauthMap?.get(row.id))) };
  });

  app.get('/api/v1/mcp-servers/:id', async (req) => {
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
    }
    const oauthClient = await deps.oauthConfig?.get(id);
    return { mcp_server: toMcpServerDto(row, oauthClient) };
  });

  app.patch(
    '/api/v1/mcp-servers/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            url: { type: 'string', minLength: 1 },
            transport: { type: 'string', enum: [...MCP_TRANSPORTS] },
            status: { type: 'string', enum: [...STATUSES] },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
            auth_token: { not: {} },
            auth_type: { not: {} },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as {
        name?: string;
        description?: string | null;
        url?: string;
        transport?: string;
        status?: string;
        enabled?: boolean | number;
      };
      const existing = await deps.service.findById(id);
      if (existing === undefined) {
        throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
      }
      const enabled =
        typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1;
      if (enabled === false) await deps.oauth?.invalidateServer(id);
      const row = await deps.service.update(id, {
        name: body.name,
        description: body.description,
        url: body.url,
        transport: body.transport,
        status: body.status as never,
        enabled,
      });
      let refresh: { status: string; tool_count: number; detail?: string } | undefined;
      if (deps.discovery !== undefined && enabled !== undefined) {
        if (enabled === true && existing.enabled !== 1) {
          try {
            const r = await deps.discovery.discoverAndCache(id);
            refresh = { status: r.status, tool_count: r.toolCount, ...(r.detail !== undefined ? { detail: r.detail } : {}) };
          } catch (err) {
            refresh = { status: 'error', tool_count: -1, detail: err instanceof Error ? err.message : 'MCP 工具发现失败' };
          }
        } else if (enabled === false && existing.enabled === 1) {
          deps.discovery.unregisterServer(id);
        }
      }
      const oauthClient = await deps.oauthConfig?.get(id);
      await deps.auditRepo.create({
        actor: 'user',
        action: 'mcp_server.update',
        targetType: 'mcp_server',
        targetId: id,
        before: toMcpServerDto(existing),
        after: toMcpServerDto(row!, oauthClient),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { mcp_server: toMcpServerDto(row!, oauthClient), ...(refresh !== undefined ? { refresh } : {}) };
    },
  );

  app.delete('/api/v1/mcp-servers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    await deps.oauth?.invalidateServer(id);
    await deps.tx.tx(async (client) => {
      const mcpRepo = new MCPServerRepository(client);
      const existing = await mcpRepo.findById(id);
      if (existing === undefined) {
        throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
      }
      await mcpRepo.delete(id);
      await new SyncTombstoneRepository(client).record('mcp_server', id);
      await new AuditLogRepository(client).create({
        actor: 'user',
        action: 'mcp_server.delete',
        targetType: 'mcp_server',
        targetId: id,
        before: toMcpServerDto(existing),
        requestId: req.id,
        ip: req.ip,
      });
      await deps.testHooks?.beforeCommit?.();
      return existing;
    });
    if (deps.discovery !== undefined) {
      deps.discovery.unregisterServer(id);
    }
    deps.syncNotifier?.bump();
    reply.code(204);
    return reply.send();
  });

  app.post('/api/v1/mcp-servers/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { allow_disabled_probe?: boolean };
    const { server, result } = await deps.service.testConnection(id, {
      allowDisabledProbe: body.allow_disabled_probe === true,
    });
    const oauthClient = await deps.oauthConfig?.get(id);
    await deps.auditRepo.create({
      actor: 'user',
      action: 'mcp_server.test',
      targetType: 'mcp_server',
      targetId: id,
      after: { status: result.status, detail: result.detail },
      requestId: req.id,
      ip: req.ip,
    });
    deps.syncNotifier?.bump();
    reply.code(200);
    return {
      mcp_server: toMcpServerDto(server, oauthClient),
      test: {
        status: result.status,
        detail: result.detail ?? null,
        handshake: result.handshake ?? null,
        tools: result.tools ?? null,
        enabled: result.enabled ?? (server.enabled === 1),
        tested_at: new Date().toISOString(),
      },
    };
  });

  app.post('/api/v1/mcp-servers/:id/tools/refresh', async (req, reply) => {
    if (deps.discovery === undefined) {
      throw new AppError('provider_unconfigured', { message: 'MCP 工具发现未启用（需配置 SecretStore）' });
    }
    const { id } = req.params as { id: string };
    const result = await deps.discovery.discoverAndCache(id);
    const server = await deps.service.findById(id);
    const oauthClient = await deps.oauthConfig?.get(id);
    await deps.auditRepo.create({
      actor: 'user',
      action: 'mcp_server.tools_refresh',
      targetType: 'mcp_server',
      targetId: id,
      after: { status: result.status, tool_count: result.toolCount, ...(result.detail !== undefined ? { detail: result.detail } : {}) },
      requestId: req.id,
      ip: req.ip,
    });
    deps.syncNotifier?.bump();
    reply.code(200);
    return {
      mcp_server: server === undefined ? null : toMcpServerDto(server, oauthClient),
      refresh: {
        status: result.status,
        tool_count: result.toolCount,
        fetched_at: result.fetchedAt ?? null,
        version: result.version ?? null,
        detail: result.detail ?? null,
      },
    };
  });
}
