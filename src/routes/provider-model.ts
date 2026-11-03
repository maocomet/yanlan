import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import {
  type AuditLogRepository,
  type ProviderConnectionRow,
} from '../repository/index.js';
import {
  discoveryErrorToAppError,
  ModelDiscoveryError,
  toProviderModelDto,
  type NormalizedProviderModel,
  type ProviderModelDiscoveryService,
} from '../provider-model/index.js';
import type { ProviderConnectionSecretService } from '../secret/index.js';

/**
 * Provider 模型发现 API（v0.2 Gate 1 §2.2 API 契约）：
 * - `GET /api/v1/provider-connections/:id/models`：读缓存模型列表 → 200 `{ models, fetched_at, stale, next_cursor }`。
 *   **不触发上游副作用**（仅缓存过期 / 无缓存时隐式刷新，TTL 见 MODEL_DISCOVERY_TTL_SECONDS）；不返 Key；
 * - `POST /api/v1/provider-connections/:id/models:refresh`：显式刷新 → 200 `{ models, refreshed_at, stale }`；
 *   记审计日志；同一 connection 并发刷新合并（single-flight，单上游请求）。
 *
 * 访问边界：列表只返回当前用户可访问的 connection——不存在 → 404、禁用 → `provider_unconfigured`
 * （沿用项目 fail-closed 错误信封，与 `resolveApiKeyByRefOrThrow` / 发现服务一致）。
 * Secret 边界：模型 DTO 不含 Key / ciphertext / raw_metadata；刷新失败保留 last-good 缓存返回 stale=true。
 */
export function registerProviderModelRoutes(app: FastifyInstance, deps: ProviderModelRouteDeps): void {
  app.get('/api/v1/provider-connections/:id/models', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = req.query as { limit?: unknown; cursor?: unknown };
    const limit = parseLimit(query.limit);
    const cursor = parseCursor(query.cursor);
    await requireAccessibleConnection(deps, id);
    const result = await runDiscovery(() => deps.service.getModels(id));
    const { items, next_cursor } = paginateModels(result.models, limit, cursor);
    const fetchedAt = result.fetchedAt?.toISOString() ?? null;
    reply.code(200);
    return {
      models: items.map((m) => toProviderModelDto(m, fetchedAt)),
      fetched_at: fetchedAt,
      stale: result.stale,
      ...(result.refreshError !== undefined ? { refresh_error: toRefreshError(result.refreshError) } : {}),
      next_cursor,
    };
  });

  app.post('/api/v1/provider-connections/:id/models:refresh', async (req, reply) => {
    const { id } = req.params as { id: string };
    await requireAccessibleConnection(deps, id);
    // single-flight：同一 connection 并发 refresh 合并为一次上游请求（服务层保证）。
    const result = await runDiscovery(() => deps.service.refresh(id));
    await deps.auditRepo.create({
      actor: 'user',
      action: 'provider_connection.models_refresh',
      targetType: 'provider_connection',
      targetId: id,
      // after 只记数量 / 时间 / 状态，绝不落模型明细（模型明细不含 Key，但审计最小化避免膨胀）。
      after: {
        models_count: result.models.length,
        fetched_at: result.fetchedAt?.toISOString() ?? null,
        stale: result.stale,
        ...(result.refreshError !== undefined ? { refresh_error_kind: result.refreshError.kind } : {}),
      },
      requestId: req.id,
      ip: req.ip,
    });
    const fetchedAt = result.fetchedAt?.toISOString() ?? null;
    reply.code(200);
    return {
      models: result.models.slice(0, PROVIDER_MODELS_MAX_LIMIT).map((m) => toProviderModelDto(m, fetchedAt)),
      refreshed_at: fetchedAt,
      stale: result.stale,
      ...(result.refreshError !== undefined ? { refresh_error: toRefreshError(result.refreshError) } : {}),
    };
  });
}

export interface ProviderModelRouteDeps {
  service: ProviderModelDiscoveryService;
  providerConnectionService: ProviderConnectionSecretService;
  auditRepo: AuditLogRepository;
}

/** 模型列表安全上限（任务书 §2.2：默认全量但 5000 条硬上限 + cursor/limit）。 */
export const PROVIDER_MODELS_MAX_LIMIT = 5000;

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === '') return PROVIDER_MODELS_MAX_LIMIT;
  if (typeof raw !== 'string') {
    throw new AppError('validation_error', { message: 'limit 必须为正整数' });
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new AppError('validation_error', { message: 'limit 必须为正整数' });
  }
  return Math.min(n, PROVIDER_MODELS_MAX_LIMIT);
}

function parseCursor(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 500) {
    throw new AppError('validation_error', { message: 'cursor 非法' });
  }
  return raw;
}

/**
 * keyset 分页：模型已按 model_id 升序（仓库 orderBy asc），cursor = 上一页最后一条 model_id。
 * cursor 不在当前列表（上游变动 / 模型删除）→ 从头重新分页（幂等可接受，不报错）。
 */
function paginateModels(
  models: NormalizedProviderModel[],
  limit: number,
  cursor?: string,
): { items: NormalizedProviderModel[]; next_cursor: string | null } {
  let start = 0;
  if (cursor !== undefined) {
    const idx = models.findIndex((m) => m.id === cursor);
    if (idx !== -1) start = idx + 1;
  }
  const items = models.slice(start, start + limit);
  const next_cursor = start + limit < models.length ? items.at(-1)?.id ?? null : null;
  return { items, next_cursor };
}

/** ModelDiscoveryError → 统一错误信封（仅 401/403 → 凭据错误；429/timeout/5xx → 可重试语义）。 */
async function runDiscovery<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ModelDiscoveryError) throw discoveryErrorToAppError(err);
    throw err;
  }
}

/** 访问边界：connection 必须存在且 enabled（禁用 → 沿用项目 fail-closed `provider_unconfigured`）。 */
async function requireAccessibleConnection(
  deps: ProviderModelRouteDeps,
  id: string,
): Promise<ProviderConnectionRow> {
  const conn = await deps.providerConnectionService.findById(id);
  if (conn === undefined) {
    throw new AppError('not_found', { message: `provider_connection not found: ${id}` });
  }
  if (conn.enabled === 0) {
    throw new AppError('provider_unconfigured', {
      message: `provider_connection ${id} 已禁用（凭证已撤销，fail-closed）`,
      userMessage: '该 Provider 连接已被禁用，请重新启用后刷新模型',
    });
  }
  return conn;
}

/** 刷新失败描述（脱敏，仅 kind + message；不含 Key / 请求体）。 */
function toRefreshError(err: ModelDiscoveryError): { kind: string; message: string } {
  return { kind: err.kind, message: err.message };
}
