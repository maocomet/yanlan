import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { AuditLogRepository } from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import { ExternalRuntimeAdapter } from '../external/index.js';
import { unixSocketFetch } from '../external/unix-fetch.js';
import type { ExternalRuntimeSecretService } from '../external-runtime/index.js';
import { toExternalRuntimeConfigDto } from './dto.js';

export interface ExternalRuntimeConfigRouteDeps {
  service: ExternalRuntimeSecretService;
  auditRepo: AuditLogRepository;
  /** status / quota 只读端点对外的超时（ms），缺省 10000（镜像 adapter 默认）。 */
  statusTimeoutMs?: number;
  /** v0.2 Gate 6 §8.4 P1-3：External Runtime 配置变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

const STATUSES = ['unknown', 'ok', 'error'] as const;

/**
 * ExternalRuntimeConfig API（顺序书 7.3 · 配置管理 + Secret persistence + quota 预留）：
 * - POST /api/v1/external-runtimes：name + base_url + **auth_token（仅写不返）** + capabilities? +
 *   enabled? → 201；明文经 SecretStore.encrypt → `auth_token_ciphertext`(BYTEA) 落库，auth_token_ref=
 *   `external:sk_<id>`；响应 DTO 无任何 token 形态；
 * - GET（list / :id）：DTO 含 auth_token_ref 但不含明文 / 密文；
 * - PATCH /:id：管理 `name / base_url / capabilities / status / enabled`（软下 enabled=0）——**不允许
 *   auth_token**（7-4：Secret version 不可变，换 token=新建配置）；`auth_token: { not: {} }` 显式拒绝；
 * - POST /:id/test：连接测试（方案 A 零网络：ref 格式 + decrypt 往返 + enabled 门禁）；
 * - GET /:id/status：adapter.status() 运行级状态（只读；不可达 → 502 external_runtime_error 信封）；
 * - GET /:id/quota：adapter.quota() **预留形态**（supported / unsupported 均非失败，§16 §13 ⑦）。
 * 写操作记 AuditLog（before/after 用 DTO，无 Secret）。
 */
export function registerExternalRuntimeConfigRoutes(
  app: FastifyInstance,
  deps: ExternalRuntimeConfigRouteDeps,
): void {
  app.post(
    '/api/v1/external-runtimes',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'base_url', 'auth_token'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            base_url: { type: 'string', minLength: 1 },
            auth_token: { type: 'string', minLength: 1 },
            capabilities: { type: 'object' },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        name: string;
        base_url: string;
        auth_token: string;
        capabilities?: Record<string, unknown>;
        enabled?: boolean | number;
      };
      const row = await deps.service.create({
        name: body.name,
        baseUrl: body.base_url,
        authToken: body.auth_token,
        capabilities: body.capabilities,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'external_runtime.create',
        targetType: 'external_runtime_config',
        targetId: row.id,
        after: toExternalRuntimeConfigDto(row),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(201);
      return { external_runtime: toExternalRuntimeConfigDto(row) };
    },
  );

  app.get('/api/v1/external-runtimes', async () => {
    const rows = await deps.service.listAll();
    return { external_runtimes: rows.map(toExternalRuntimeConfigDto) };
  });

  app.get('/api/v1/external-runtimes/:id', async (req) => {
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `external_runtime_config not found: ${id}` });
    }
    return { external_runtime: toExternalRuntimeConfigDto(row) };
  });

  app.patch(
    '/api/v1/external-runtimes/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            base_url: { type: 'string', minLength: 1 },
            capabilities: { type: 'object' },
            status: { type: 'string', enum: [...STATUSES] },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
            // 7-4 Review：PATCH **显式拒绝** auth_token（Secret version 不可变，换 token=新建配置）。
            // 声明进 properties 使 Fastify 全局 `removeAdditional:true` 不剥离；`not: {}`（永假 schema）
            // 使携带即校验失败 → 400，Secret 保持不变。
            auth_token: { not: {} },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as {
        name?: string;
        base_url?: string;
        capabilities?: Record<string, unknown>;
        status?: string;
        enabled?: boolean | number;
      };
      const existing = await deps.service.findById(id);
      if (existing === undefined) {
        throw new AppError('not_found', { message: `external_runtime_config not found: ${id}` });
      }
      const enabled =
        typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1;
      const row = await deps.service.update(id, {
        name: body.name,
        baseUrl: body.base_url,
        capabilities: body.capabilities,
        status: body.status as never,
        enabled,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'external_runtime.update',
        targetType: 'external_runtime_config',
        targetId: id,
        before: toExternalRuntimeConfigDto(existing),
        after: toExternalRuntimeConfigDto(row!),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { external_runtime: toExternalRuntimeConfigDto(row!) };
    },
  );

  app.post('/api/v1/external-runtimes/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    // testConnection 会把 status（ok/error）写回 DB——属于成功写路径。
    const { config, result } = await deps.service.testConnection(id);
    await deps.auditRepo.create({
      actor: 'user',
      action: 'external_runtime.test',
      targetType: 'external_runtime_config',
      targetId: id,
      after: { status: result.status, detail: result.detail },
      requestId: req.id,
      ip: req.ip,
    });
    // R3-2：status 已成功落库 + 审计成功后才通知；若 DB/审计失败（抛错）→ 不通知。
    deps.syncNotifier?.bump();
    reply.code(200);
    return {
      external_runtime: toExternalRuntimeConfigDto(config),
      test: { status: result.status, detail: result.detail ?? null, tested_at: new Date().toISOString() },
    };
  });

  // 运行级状态（只读）：经 SecretStore 解析 token → adapter.status()。不可达 → 502 信封（ExternalRuntimeError
  // 为 AppError 子类，全局 error handler 归一化，不泄漏 token）。enabled=0 → provider_unconfigured fail-closed。
  app.get('/api/v1/external-runtimes/:id/status', async (req) => {
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `external_runtime_config not found: ${id}` });
    }
    const token = await deps.service.resolveAuthTokenByRefOrThrow(row.authTokenRef);
    const adapter = new ExternalRuntimeAdapter({
      baseUrl: row.baseUrl,
      serviceToken: token,
      ...(row.baseUrl.startsWith('http+unix://') ? { fetchImpl: unixSocketFetch } : {}),
      requestTimeoutMs: deps.statusTimeoutMs,
    });
    const s = await adapter.status();
    return {
      external_runtime: toExternalRuntimeConfigDto(row),
      status: { status: s.status, service: s.service, version: s.version ?? null, active_runs: s.active_runs ?? null },
    };
  });

  // quota 预留只读端点（§16 §13 ⑦）：supported / unsupported 均非失败；adapter 无法访问 → 502 信封。
  app.get('/api/v1/external-runtimes/:id/quota', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `external_runtime_config not found: ${id}` });
    }
    const token = await deps.service.resolveAuthTokenByRefOrThrow(row.authTokenRef);
    const adapter = new ExternalRuntimeAdapter({
      baseUrl: row.baseUrl,
      serviceToken: token,
      ...(row.baseUrl.startsWith('http+unix://') ? { fetchImpl: unixSocketFetch } : {}),
      requestTimeoutMs: deps.statusTimeoutMs,
    });
    const quota = await adapter.quota();
    return { external_runtime: toExternalRuntimeConfigDto(row), quota };
  });
}
