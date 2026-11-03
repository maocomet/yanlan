import type { FastifyRequest } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { DeviceSessionRow } from '../repository/index.js';

/**
 * v0.2 Gate 6 §8.3：需会话端点的 guard。全局 auth 门禁（applyAuth）在 device-session
 * 校验通过时把 `request.deviceSession` 装饰为当前 DeviceSessionRow；此处统一取用并映射
 * `session_invalid`（撤销 / 过期 / 未登录 → 401，不泄漏具体原因）。
 */
export interface SessionRequest extends FastifyRequest {
  /** Fastify decorateRequest 的运行时缺省值是 null；校验成功后才替换为真实 row。 */
  deviceSession?: DeviceSessionRow | null;
}

export function requireSession(req: FastifyRequest): DeviceSessionRow {
  const session = optionalSession(req);
  if (session === undefined) {
    throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
  }
  return session;
}

/** 可选：当前会话（无会话返回 undefined，供 sync bootstrap 标记 is_current）。 */
export function optionalSession(req: FastifyRequest): DeviceSessionRow | undefined {
  return (req as SessionRequest).deviceSession ?? undefined;
}

/** 取当前会话所属 user_id（需会话端点）；无会话 → undefined。 */
export function currentUserId(req: FastifyRequest): string | undefined {
  return optionalSession(req)?.userId;
}
