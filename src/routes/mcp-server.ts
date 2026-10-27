import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import {
  AuditLogRepository,
  MCPServerRepository,
  SyncTombstoneRepository,
} from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import { MCP_AUTH_TYPES, MCP_TRANSPORTS, type McpServerSecretService, type MCPToolDiscoveryService } from '../mcp/index.js';
import { toMcpServerDto } from './dto.js';
import type { McpOAuthService } from '../mcp/oauth.js';

export interface McpServerRouteDeps {
  tx: TransactionManager;
  service: McpServerSecretService;
  auditRepo: AuditLogRepository;
  /**
   * 6.5 工具发现服务（生产由 composition root 注入）：提供 `POST :id/tools/refresh` 端点，
   * 并让 PATCH enabled 0→1 触发 server 级 discovery/refresh（点 5）、1→0 触发 registry 注销。
   * 缺省未提供（测试未覆盖 discovery 的场景）→ 不注册 refresh 端点、PATCH 不触发刷新。
   */
  discovery?: MCPToolDiscoveryService;
  /** v0.2 Gate 6 §8.4：MCP Server 变更/测试 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
  /**
   * v0.2 Gate 6 R3-1：DELETE 事务内 commit 前测试钩子（失败注入验证 delete+tombstone+audit 原子回滚）。
   * 生产不提供。
   */
  testHooks?: { beforeCommit?: () => Promise<void> };
  oauth?: McpOAuthService;
}

const STATUSES = ['disconnected', 'connected', 'error'] as const;

/**
 * MCP Server 管理 API（顺序书 6.4 · 管理面；**不含工具发现/执行，属 6.5**）：
 * - POST /api/v1/mcp-servers：name + url + transport(=streamable-http) + auth_type(none/bearer) +
 *   auth_token（**仅写不返**，bearer 必填）+ description? + enabled? → 201；token 加密落 BYTEA；
 * - GET（list / :id）：DTO 不含 auth_token / ciphertext；
 * - PATCH /:id：`name / description / url / transport / status / enabled`——**不允许 auth_token / auth_type**
 *   （确认 4：Secret version 不可变，换 token = 新建 server）；正常撤销用 enabled=0；
 * - DELETE /:id：**明确的配置清理操作**（确认 4：级联清 agent_mcp_link，tool_call.mcp_server_id SET NULL；
 *   不作为正常 revoke 路径）；
 * - POST /:id/test：连接测试（MCP initialize 握手，只读无工具成本；enabled=0 fail-closed 不发连接）。
 * 写操作记 AuditLog（DTO 无 Secret）。
 */
export function registerMcpServerRoutes(app: FastifyInstance, deps: McpServerRouteDeps): void {
  app.post('/api/v1/mcp-servers/:id/oauth/discover', async req => {
    if (!deps.oauth) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const server = await deps.service.findById(id);
    if (!server) throw new AppError('not_found', { message: 'mcp_server not found' });
    const rows = await deps.tx.tx(client => client.execute(sql`SELECT names FROM mcp_headers_v03 WHERE server_id=${id}`));
    if (JSON.stringify(rows.rows[0]?.names ?? []).toLowerCase().includes('authorization')) return { discovery: { state: 'manual', can_authorize: false, message: '保留现有 Authorization 请求头认证' } };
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
    deps.syncNotifier?.bump();return { authorization: { needs_authorization: true } };
  });
  app.post('/api/v1/mcp-servers/:id/oauth/start', async (req) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    const userKey = (req as unknown as { deviceSession?: { userId?: string } }).deviceSession?.userId ?? 'single-user-admin';
    const result = await deps.oauth.start(id, userKey);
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
  app.get('/api/v1/mcp-oauth/callback', async (req, reply) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const query = req.query as { state?: string; code?: string; error?: string };
    if (typeof query.state !== 'string' || query.state === '') throw new AppError('forbidden', { message: 'OAuth state 缺失' });
    await deps.oauth.callback({ state: query.state, code: query.code, error: query.error }, { requestId: req.id, ip: req.ip });
    reply.header('cache-control', 'no-store');
    reply.header('referrer-policy', 'no-referrer');
    if (!req.headers.accept?.includes('text/html')) return { authorization: { status: 'connected' } };
    reply.type('text/html; charset=utf-8');
    return '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><title>认证完成</title><p>OAuth 认证已完成。请关闭此页，返回檐岚继续。</p></html>';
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
        error_category: status.errorCategory ?? null,
      },
    };
  });
  app.post('/api/v1/mcp-servers/:id/oauth/revoke', async (req) => {
    if (deps.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
    const { id } = req.params as { id: string };
    await deps.oauth.revoke(id, { requestId: req.id, ip: req.ip });
    return { authorization: { status: 'needs_authorization' } };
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
    const rows = await deps.service.listAll();
    return { mcp_servers: rows.map(toMcpServerDto) };
  });

  app.get('/api/v1/mcp-servers/:id', async (req) => {
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
    }
    return { mcp_server: toMcpServerDto(row) };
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
            // Review 修复（2026-08-19）：PATCH **显式拒绝** auth_token / auth_type（确认 4：Secret version
            // 不可变，换 token=新建 server）。声明进 properties 使 Fastify 全局 `removeAdditional:true`
            // 不剥离；`not: {}`（永假 schema）使携带任一字段即校验失败 → 400，Secret 保持不变。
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
      if (enabled === false) deps.oauth?.invalidateServer(id);
      const row = await deps.service.update(id, {
        name: body.name,
        description: body.description,
        url: body.url,
        transport: body.transport,
        status: body.status as never,
        enabled,
      });
      // 6.5（点 5）：enabled 0→1 → server 级 discovery/refresh（失败不影响 PATCH 结果，refresh 字段报告）；
      // 1→0 → 从 Registry 可调用集合注销该 server 工具（handler 执行期 fail-closed 仍归一化为 mcp_error）。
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
      await deps.auditRepo.create({
        actor: 'user',
        action: 'mcp_server.update',
        targetType: 'mcp_server',
        targetId: id,
        before: toMcpServerDto(existing),
        after: toMcpServerDto(row!),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { mcp_server: toMcpServerDto(row!), ...(refresh !== undefined ? { refresh } : {}) };
    },
  );

  // R3-1：删除 + tombstone + audit 同一事务原子完成（findById → delete → record → audit），
  // 任一失败整体回滚（不留下「实体已删除但无 tombstone」的永久不同步）；commit 后才
  // discovery.unregister + syncNotifier.bump + 204。tombstone 用 tx client 构造（必写，非可选）。
  app.delete('/api/v1/mcp-servers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    deps.oauth?.invalidateServer(id);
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
      // 失败注入钩子：抛错 → 整体回滚（delete + tombstone + audit 都不落库）。
      await deps.testHooks?.beforeCommit?.();
      return existing;
    });
    // commit 后：6.5 B2 Registry 移除 handler / 会话（冻结 snapshot 的执行经 executor
    // kind-aware not-found + lifecycle FK guard 归一化为 mcp_error，不崩溃）。
    if (deps.discovery !== undefined) {
      deps.discovery.unregisterServer(id);
    }
    deps.syncNotifier?.bump();
    reply.code(204);
    return reply.send();
  });

  app.post('/api/v1/mcp-servers/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { server, result } = await deps.service.testConnection(id);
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
      mcp_server: toMcpServerDto(server),
      test: { status: result.status, detail: result.detail ?? null, tested_at: new Date().toISOString() },
    };
  });

  // 6.5（点 6）：手动刷新工具缓存——tools/list 分页 → 归一化 → 原子替换 cached_tools + Registry 映射；
  // 刷新失败保留上一版缓存并返回 error（不先清缓存）；enabled=0 → fail-closed（invalid_state 抛错不发连接）。
  app.post('/api/v1/mcp-servers/:id/tools/refresh', async (req, reply) => {
    if (deps.discovery === undefined) {
      throw new AppError('provider_unconfigured', { message: 'MCP 工具发现未启用（需配置 SecretStore）' });
    }
    const { id } = req.params as { id: string };
    const result = await deps.discovery.discoverAndCache(id);
    const server = await deps.service.findById(id);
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
      mcp_server: server === undefined ? null : toMcpServerDto(server),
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
