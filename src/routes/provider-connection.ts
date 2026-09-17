import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { AuditLogRepository } from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  PROVIDER_CONNECTION_PROVIDERS,
  type ProviderConnectionSecretService,
} from '../secret/index.js';
import { toProviderConnectionDto } from './dto.js';

export interface ProviderConnectionRouteDeps {
  service: ProviderConnectionSecretService;
  auditRepo: AuditLogRepository;
  /** v0.2 Gate 6 §8.4：Provider 连接变更/测试 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

const STATUSES = ['untested', 'ok', 'error'] as const;

/**
 * ProviderConnection API（顺序书 5.7 · 配置管理）：
 * - POST /api/v1/provider-connections：provider + name + base_url? + **api_key（仅写不返）**→ 201；
 *   明文经 SecretStore.encrypt → `api_key_ciphertext`(BYTEA) 落库，key_ref 记 secret_ref；响应 DTO 无任何 Key 形态；
 * - GET（list / :id）：DTO 不含 api_key / ciphertext；历史非法 endpoint 只返回 base_url=null / endpoint_valid=false；
 * - PATCH /:id：管理 `name / base_url / status / enabled`；非法历史行只允许修复到官方 URL 或软下；
 * - POST /:id/test：连接测试（只读、无生成成本）→ status = ok | error（失败统一映射，不泄漏 Key）。
 * 写操作记 AuditLog（before/after 用 DTO，无 Secret）。
 */
export function registerProviderConnectionRoutes(app: FastifyInstance, deps: ProviderConnectionRouteDeps): void {
  app.post(
    '/api/v1/provider-connections',
    {
      schema: {
        body: {
          type: 'object',
          required: ['provider', 'name', 'api_key'],
          additionalProperties: false,
          properties: {
            provider: { type: 'string', enum: [...PROVIDER_CONNECTION_PROVIDERS] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            base_url: { type: 'string' },
            api_key: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { provider: string; name: string; base_url?: string; api_key: string };
      const row = await deps.service.create({
        provider: body.provider as never,
        name: body.name,
        baseUrl: body.base_url,
        apiKey: body.api_key,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'provider_connection.create',
        targetType: 'provider_connection',
        targetId: row.id,
        after: toProviderConnectionDto(row),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(201);
      return { provider_connection: toProviderConnectionDto(row) };
    },
  );

  app.get('/api/v1/provider-connections', async () => {
    const rows = await deps.service.listForManagement();
    return { provider_connections: rows.map(({ row, endpointValid }) => toProviderConnectionDto(row, endpointValid)) };
  });

  app.get('/api/v1/provider-connections/:id', async (req) => {
    const { id } = req.params as { id: string };
    const managed = await deps.service.findForManagement(id);
    if (managed === undefined) {
      throw new AppError('not_found', { message: `provider_connection not found: ${id}` });
    }
    return { provider_connection: toProviderConnectionDto(managed.row, managed.endpointValid) };
  });

  app.patch(
    '/api/v1/provider-connections/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            base_url: { type: 'string' },
            status: { type: 'string', enum: [...STATUSES] },
            // anyOf 而非 type 联合数组：规避 AJV strictTypes 警告（strict 模式下 type 不接受数组）
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { name?: string; base_url?: string; status?: string; enabled?: boolean | number };
      const existing = await deps.service.findForManagement(id);
      if (existing === undefined) {
        throw new AppError('not_found', { message: `provider_connection not found: ${id}` });
      }
      const enabled =
        typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1;
      const managed = await deps.service.updateForManagement(id, {
        name: body.name,
        baseUrl: body.base_url,
        status: body.status as never,
        enabled,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'provider_connection.update',
        targetType: 'provider_connection',
        targetId: id,
        before: toProviderConnectionDto(existing.row, existing.endpointValid),
        after: toProviderConnectionDto(managed!.row, managed!.endpointValid),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { provider_connection: toProviderConnectionDto(managed!.row, managed!.endpointValid) };
    },
  );

  app.post('/api/v1/provider-connections/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { connection, result } = await deps.service.testConnection(id);
    await deps.auditRepo.create({
      actor: 'user',
      action: 'provider_connection.test',
      targetType: 'provider_connection',
      targetId: id,
      after: { status: result.status, detail: result.detail },
      requestId: req.id,
      ip: req.ip,
    });
    deps.syncNotifier?.bump();
    reply.code(200);
    return {
      provider_connection: toProviderConnectionDto(connection),
      test: {
        status: result.status,
        detail: result.detail ?? null,
        // 5.9 Review B：GLM /models capability probe 未确认 → indeterminate（非凭据判定，DB 状态未覆盖）
        ...(result.indeterminate === true ? { indeterminate: true } : {}),
        tested_at: new Date().toISOString(),
      },
    };
  });
}
