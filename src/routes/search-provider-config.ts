import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { AuditLogRepository } from '../repository/index.js';
import {
  SEARCH_PROVIDER_PROVIDERS,
  type SearchProviderSecretService,
} from '../search/index.js';
import { toSearchProviderConfigDto } from './dto.js';

export interface SearchProviderConfigRouteDeps {
  service: SearchProviderSecretService;
  auditRepo: AuditLogRepository;
}

const STATUSES = ['untested', 'ok', 'error'] as const;

/**
 * SearchProviderConfig API（顺序书 6.3 · 管理面）：
 * - POST /api/v1/search-provider-configs：provider(=tavily) + name + **api_key（仅写不返）** +
 *   default_max_results? + enabled? → 201；明文经 SecretStore.encrypt → `api_key_ciphertext`(BYTEA) 落库，
 *   key_ref=`tavily:sk_<id>`；响应 DTO 无任何 Key 形态；
 * - GET（list / :id）：DTO 不含 api_key / ciphertext；`?provider=` 过滤（缺省 tavily）；
 * - PATCH /:id：管理 `name / default_max_results / status / enabled`（软下 enabled=0）；**无 api_key 更新**
 *   （换 Key = 新建配置，Secret version 不可变）；
 * - POST /:id/test：连接测试（6.3 方案 A：**零真实搜索**——只验证 Secret 解密 / ref 格式 / enabled 门禁）。
 * 写操作记 AuditLog（before/after 用 DTO，无 Secret）。
 */
export function registerSearchProviderConfigRoutes(app: FastifyInstance, deps: SearchProviderConfigRouteDeps): void {
  app.post(
    '/api/v1/search-provider-configs',
    {
      schema: {
        body: {
          type: 'object',
          required: ['provider', 'name', 'api_key'],
          additionalProperties: false,
          properties: {
            provider: { type: 'string', enum: [...SEARCH_PROVIDER_PROVIDERS] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            api_key: { type: 'string', minLength: 1 },
            default_max_results: { type: 'integer', minimum: 1, maximum: 20 },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        provider: string;
        name: string;
        api_key: string;
        default_max_results?: number;
        enabled?: boolean | number;
      };
      const row = await deps.service.create({
        provider: body.provider as never,
        name: body.name,
        apiKey: body.api_key,
        defaultMaxResults: body.default_max_results,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'search_provider_config.create',
        targetType: 'search_provider_config',
        targetId: row.id,
        after: toSearchProviderConfigDto(row),
        requestId: req.id,
        ip: req.ip,
      });
      reply.code(201);
      return { search_provider_config: toSearchProviderConfigDto(row) };
    },
  );

  app.get('/api/v1/search-provider-configs', async (req) => {
    const provider = ((req.query as { provider?: string })?.provider ?? 'tavily').trim();
    if (provider === '') {
      throw new AppError('validation_error', { message: 'provider 不能为空' });
    }
    const rows = await deps.service.listByProvider(provider);
    return { search_provider_configs: rows.map(toSearchProviderConfigDto) };
  });

  app.get('/api/v1/search-provider-configs/:id', async (req) => {
    const { id } = req.params as { id: string };
    const row = await deps.service.findById(id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `search_provider_config not found: ${id}` });
    }
    return { search_provider_config: toSearchProviderConfigDto(row) };
  });

  app.patch(
    '/api/v1/search-provider-configs/:id',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            default_max_results: { type: 'integer', minimum: 1, maximum: 20 },
            status: { type: 'string', enum: [...STATUSES] },
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { name?: string; default_max_results?: number; status?: string; enabled?: boolean | number };
      const existing = await deps.service.findById(id);
      if (existing === undefined) {
        throw new AppError('not_found', { message: `search_provider_config not found: ${id}` });
      }
      const enabled =
        typeof body.enabled === 'boolean' ? body.enabled : body.enabled === undefined ? undefined : body.enabled === 1;
      const row = await deps.service.update(id, {
        name: body.name,
        defaultMaxResults: body.default_max_results,
        status: body.status as never,
        enabled,
      });
      await deps.auditRepo.create({
        actor: 'user',
        action: 'search_provider_config.update',
        targetType: 'search_provider_config',
        targetId: id,
        before: toSearchProviderConfigDto(existing),
        after: toSearchProviderConfigDto(row!),
        requestId: req.id,
        ip: req.ip,
      });
      reply.code(200);
      return { search_provider_config: toSearchProviderConfigDto(row!) };
    },
  );

  app.post('/api/v1/search-provider-configs/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { config, result } = await deps.service.testConnection(id);
    await deps.auditRepo.create({
      actor: 'user',
      action: 'search_provider_config.test',
      targetType: 'search_provider_config',
      targetId: id,
      after: { status: result.status, detail: result.detail },
      requestId: req.id,
      ip: req.ip,
    });
    reply.code(200);
    return {
      search_provider_config: toSearchProviderConfigDto(config),
      test: {
        status: result.status,
        detail: result.detail ?? null,
        tested_at: new Date().toISOString(),
      },
    };
  });
}
