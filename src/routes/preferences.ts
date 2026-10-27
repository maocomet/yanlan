import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { UserPreferencesRepository } from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import { currentUserId } from './session-guard.js';

/**
 * v0.2 Gate 6 §8.4：`me/preferences` 共享偏好（主题 / 背景 / 字体 / 可见模型 / Spark 开关等）。
 * - GET：返回 data + version + etag（`v<N>`）；响应头 `ETag` 供乐观并发。
 * - PUT：body `{ data, merge? }` + `If-Match: "v<N>"`（或 body `version`）；
 *   - 版本不匹配 → 409 `version_conflict`（另一设备已更新，需重拉再改）；
 *   - `merge=true` → 深合并（localStorage 一次性迁移用，失败可重试不丢本地值）；
 *   - 成功 → version+1，返回新 etag。
 * - 冲突策略（§8.4）：偏好按 version 防覆盖（If-Match）；删除走 tombstone（本表无删除，全量替换语义）。
 */

export interface PreferencesRouteDeps {
  prefsRepo: UserPreferencesRepository;
  /** v0.2 Gate 6 §8.4：偏好变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const m = /^"v(\d+)"$/.exec(header.trim());
  return m === null ? undefined : Number(m[1]);
}

export function registerPreferencesRoutes(app: FastifyInstance, deps: PreferencesRouteDeps): void {
  app.get('/api/v1/me/preferences', async (req, reply) => {
    const userId = currentUserId(req);
    if (userId === undefined) {
      throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
    }
    const row = await deps.prefsRepo.getByUser(userId);
    const prefs = row === undefined ? null : { version: row.version, etag: `v${row.version}`, data: row.data, updated_at: row.updatedAt.toISOString() };
    if (prefs !== null) reply.header('ETag', prefs.etag);
    return { preferences: prefs };
  });

  app.put(
    '/api/v1/me/preferences',
    {
      schema: {
        body: {
          type: 'object',
          required: ['data'],
          additionalProperties: false,
          properties: {
            data: { type: 'object' },
            merge: { type: 'boolean' },
            version: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = currentUserId(req);
      if (userId === undefined) {
        throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
      }
      const body = req.body as { data: Record<string, unknown>; merge?: boolean; version?: number };
      const expectedVersion = parseIfMatch(req.headers['if-match'] as string | undefined) ?? body.version;

      const existing = await deps.prefsRepo.getByUser(userId);
      // 首次写入：无既有行 → 直接创建 v1（无需版本；合并无从谈起）。
      if (existing === undefined) {
        const created = await deps.prefsRepo.createFirst(userId, body.data);
        if (created === 'conflict') {
          // 并发首次创建：另一请求已建行 → 409 version_conflict + 当前版本（Codex 复审 P2）。
          const fresh = await deps.prefsRepo.getByUser(userId);
          if (fresh !== undefined) reply.header('ETag', `v${fresh.version}`);
          throw new AppError('version_conflict', {
            message: 'preferences already initialized by concurrent request',
            userMessage: '设置已初始化，请刷新后再改',
          });
        }
        const etag = `v${created.version}`;
        reply.header('ETag', etag);
        deps.syncNotifier?.bump();
        return { preferences: { version: created.version, etag, data: created.data, updated_at: created.updatedAt.toISOString() } };
      }

      // 强制版本：既有行更新必须携带 If-Match / version（防覆盖）。
      if (expectedVersion === undefined) {
        reply.header('ETag', `v${existing.version}`);
        throw new AppError('version_conflict', {
          message: `preferences update requires If-Match/version; current version ${existing.version}`,
          userMessage: '请携带当前版本号再修改设置',
        });
      }

      // merge 基准 = 当前读取的服务端数据（若并发写入版本已推进，下方原子 CAS 会失败 → 409，客户端重拉）。
      let data = body.data;
      if (body.merge === true) {
        data = deepMerge(existing.data as Record<string, unknown>, body.data);
      }
      const saved = await deps.prefsRepo.putAtomic(userId, data, expectedVersion);
      if (saved === undefined) {
        const fresh = await deps.prefsRepo.getByUser(userId);
        if (fresh !== undefined) reply.header('ETag', `v${fresh.version}`);
        throw new AppError('version_conflict', {
          message: `preferences version mismatch: expected ${expectedVersion}, current ${fresh?.version ?? 'none'}`,
          userMessage: '设置已在另一设备更新，请刷新后再改',
        });
      }
      const etag = `v${saved.version}`;
      reply.header('ETag', etag);
      deps.syncNotifier?.bump();
      return { preferences: { version: saved.version, etag, data: saved.data, updated_at: saved.updatedAt.toISOString() } };
    },
  );
}

/** 深合并（仅纯对象递归合并；数组 / 标量取新值覆盖）。 */
function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    const existing = out[k];
    if (isPlainObject(existing) && isPlainObject(v)) {
      out[k] = deepMerge(existing as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
