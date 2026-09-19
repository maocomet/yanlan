import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { redactSensitive } from '../log/redact.js';
import { hashRequestBody } from './hash.js';
import type { IdempotencyService } from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** 幂等上下文：仅在命中幂等路由且带 Idempotency-Key 时存在。 */
    idem?: IdemContext;
    /** 幂等路由 handler 创建的 resource id（onSend 落库用）。 */
    idemResourceId?: string;
  }
  interface FastifyContextConfig {
    /** 标记该 POST 路由启用 Idempotency-Key 基础设施（4.7）。 */
    idempotent?: boolean;
    /** 幂等记录 resource_type（创建的资源类型，第三关 §5.23）。 */
    resourceType?: string;
  }
}

export interface IdemContext {
  scope: string;
  key: string;
  requestHash: string;
  /** true = 本次为重放（不落新记录）；false = 新 key（onSend 落库）。 */
  replayed: boolean;
}

export interface IdempotencyDeps {
  service: IdempotencyService;
}

/**
 * Idempotency-Key 基础设施（第三关 §2.3）：
 * 对标记 `config.idempotent = true` 的 POST 路由生效（本阶段 fixture 路由使用）。
 * - 带 `Idempotency-Key` 头 → 判重：同 hash 重放原 status + 原 response_snapshot；不同 hash → 409；
 * - 新 key → 放行 handler；onSend 捕获成功响应（脱敏后）落库。
 * - 不带 Idempotency-Key → 正常执行（幂等可选，与第三关 §2.3 一致）。
 *
 * **scope 语义（5.6 Review A/B）**：必须包含**实际资源 id**（而非路由模板）——否则不同
 * parent/conversation 用同一 `Idempotency-Key` 会在 preHandler 跨资源 replay。用实际请求路径
 * （去 query）作幂等空间命名空间：
 * - 同资源 + 同 key + 同 body → 重放原响应（replay 先于 handler/active 检查）；
 * - 不同资源 + 同 key → 独立幂等空间（各自创建，不互相 replay）；
 * - 同资源 + 同 key + 不同 body → 409 conflict。
 */
export function applyIdempotency(app: FastifyInstance, deps: IdempotencyDeps): void {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== 'POST') return;
    if (req.routeOptions?.config.idempotent !== true) return;

    const header = req.headers['idempotency-key'];
    if (typeof header !== 'string' || header.trim() === '') return;

    // 实际请求路径（不含 query）而非 `req.routeOptions.url`（路由模板）——模板会把不同资源
    // 合并到同一 scope（如所有 retry 共享 `POST /api/v1/generations/:generation_id/retry`）。
    const path = req.url.split('?')[0] ?? req.url;
    const scope = `${req.method} ${path}`;
    const requestHash = hashRequestBody(req.body);
    const result = await deps.service.evaluate(scope, header, requestHash);

    if (result.kind === 'replay') {
      req.idem = { scope, key: header, requestHash, replayed: true };
      // Fastify async hooks 必须 return reply 才会切断 promise chain；仅 send 后 return void
      // 仍可能继续执行 handler，造成幂等响应已重放但业务写入被重复触发。
      return reply.code(result.status).send(result.snapshot ?? {});
    }
    if (result.kind === 'conflict') {
      throw new AppError('conflict', {
        message: 'Idempotency-Key 已用于不同请求体（request_hash 不一致）',
        userMessage: '幂等键冲突：同一 Idempotency-Key 使用了不同请求体',
      });
    }
    req.idem = { scope, key: header, requestHash, replayed: false };
  });

  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const idem = req.idem;
    if (idem === undefined || idem.replayed) return payload;
    // 仅记录成功响应（2xx）；错误经 error handler 处理，不落幂等记录
    if (reply.statusCode < 200 || reply.statusCode >= 300) return payload;

    let body: unknown = null;
    if (typeof payload === 'string') {
      try {
        body = JSON.parse(payload) as unknown;
      } catch {
        body = null;
      }
    } else {
      body = payload;
    }
    // 响应快照入库前统一脱敏（Secret 不入 idempotency_record，第三关 §2.8）
    const redacted = redactSensitive(body);

    const resourceType = typeof req.routeOptions?.config.resourceType === 'string' ? req.routeOptions.config.resourceType : 'resource';
    const resourceId = req.idemResourceId ?? '';

    await deps.service.record({
      scope: idem.scope,
      key: idem.key,
      requestHash: idem.requestHash,
      resourceType,
      resourceId,
      status: reply.statusCode,
      snapshot: redacted,
    });
    // 防止 onSend 被多次触发重复落库
    req.idem = undefined;
    return payload;
  });
}
