import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authenticate } from '../../auth/authenticator.js';
import type { AppConfig } from '../../config/types.js';
import { AppError } from '../../errors/AppError.js';

/** 免认证端点（第三关 §2.1）：healthz / readyz / meta。 */
const EXEMPT_PATHS = new Set(['/healthz', '/readyz', '/meta']);

function requestPath(req: FastifyRequest): string {
  // routeOptions.url 为匹配到的路由模式（不含 query）
  const route = req.routeOptions?.url;
  if (route !== undefined) return route;
  const raw = req.url;
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

/**
 * 单用户 Bearer 认证（第三关 §2.1）：
 * 除豁免端点外全部要求 `Authorization: Bearer <AUTH_TOKEN>`；
 * 缺失/错误 → 401 authentication_error（恒定时间比较 + 轮换窗口）。
 */
export function applyAuth(app: FastifyInstance, config: AppConfig): void {
  app.addHook('onRequest', async (req: FastifyRequest) => {
    if (EXEMPT_PATHS.has(requestPath(req))) return;
    if (config.authToken === undefined) {
      throw new AppError('authentication_error', {
        message: 'AUTH_TOKEN is not configured',
        // 8.1（8-4）：信封完整性加法——代表路径自带 user_message（handler 仍兜底补 technical_details）。
        userMessage: '服务端未配置认证令牌',
      });
    }
    if (!authenticate(req.headers.authorization, { current: config.authToken, previous: config.authTokenPrevious })) {
      throw new AppError('authentication_error', {
        message: 'Invalid or missing bearer token',
        userMessage: '请先登录后再试',
      });
    }
  });
}
