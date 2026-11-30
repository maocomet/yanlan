import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authenticate } from '../../auth/authenticator.js';
import type { DeviceSessionService } from '../../auth/device-session.js';
import { appSessionToken } from '../../auth/session-cookie.js';
import type { AppConfig } from '../../config/types.js';
import { AppError } from '../../errors/AppError.js';

/** 免认证端点（第三关 §2.1）：healthz / readyz / meta。 */
const EXEMPT_PATHS = new Set(['/healthz', '/readyz', '/meta']);

/**
 * v0.2 Gate 6 §8.3：公开认证端点（未登录即可访问）：
 * setup（首次建账号）/ login / refresh / logout / recover（一次性恢复码）。
 * 其余端点仍全部要求有效 Bearer（AUTH_TOKEN）或设备会话 cookie。
 */
const PUBLIC_AUTH_PATHS = new Set([
  '/api/v1/auth/status',
  '/api/v1/auth/setup',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/logout',
  '/api/v1/auth/recover',
  // Uses a separate device-scoped renewal secret, validated by its route; never anonymous.
  '/api/v1/android-push/refresh',
  // Uses a separate device-scoped screen usage secret, validated by its route; never anonymous.
  '/api/v1/android-screen-usage/sync',
  '/api/v1/android-screen-usage/revoke',
]);

function isExempt(path: string): boolean {
  return (
    EXEMPT_PATHS.has(path) ||
    path === '/app' ||
    path.startsWith('/app/') ||
    PUBLIC_AUTH_PATHS.has(path) ||
    path === '/api/v1/mcp-oauth/callback' ||
    path === '/api/v1/mcp-oauth/complete'
  );
}

function requestPath(req: FastifyRequest): string {
  // routeOptions.url 为匹配到的路由模式（不含 query）
  const route = req.routeOptions?.url;
  if (route !== undefined) return route;
  const raw = req.url;
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

export interface AuthPluginDeps {
  /** v0.2 Gate 6 §8.3：设备会话服务。提供时 cookie `yanlan_session` 经 device_session 表校验。 */
  sessionService?: DeviceSessionService;
}

/**
 * 单用户认证（第三关 §2.1 + v0.2 Gate 6 §8.3）：
 * - 除豁免端点外全部要求身份；通过任一即放行：
 *   ① `Authorization: Bearer <AUTH_TOKEN>`（旧版 API 客户端 / 兼容路径；cookie 曾存 AUTH_TOKEN 的旧 UI）；
 *   ② 设备会话 cookie `yanlan_session`（Gate 6 登录签发，token 哈希查 device_session；有效 → 装饰
 *      `request.deviceSession`，供需会话端点读取）。
 * - 恒定时间比较 + 轮换窗口；缺失/错误 → 401 authentication_error。
 */
export function applyAuth(app: FastifyInstance, config: AppConfig, deps: AuthPluginDeps = {}): void {
  // 装饰：device session（auth 门禁校验通过时由 hook 写入；缺省 null 保持类型安全）。
  app.decorateRequest('deviceSession', null);

  app.addHook('onRequest', async (req: FastifyRequest) => {
    if (isExempt(requestPath(req))) return;

    const cookieToken = appSessionToken(req);
    // 区分「无任何凭证」与「cookie 已失效/撤销/过期」——后者返回 session_invalid，
    // 客户端据此提示「登录已失效，请重新登录」而非笼统的「请先登录」。
    const hadCredentials = req.headers.authorization !== undefined || cookieToken !== undefined;

    // ① Bearer（或旧版 cookie=AUTH_TOKEN 兼容）。
    if (config.authToken !== undefined) {
      const authorization = req.headers.authorization ?? (cookieToken === undefined ? undefined : `Bearer ${cookieToken}`);
      if (authenticate(authorization, { current: config.authToken, previous: config.authTokenPrevious })) {
        return;
      }
    }

    // ② Gate 6 设备会话（cookie token 哈希查 device_session；未撤销 + 未过期）。
    if (cookieToken !== undefined && deps.sessionService !== undefined) {
      const session = await deps.sessionService.validateToken(cookieToken);
      if (session !== undefined) {
        (req as unknown as { deviceSession: unknown }).deviceSession = session;
        return;
      }
    }

    if (config.authToken === undefined && deps.sessionService === undefined) {
      throw new AppError('authentication_error', {
        message: 'AUTH_TOKEN is not configured',
        userMessage: '服务端未配置认证令牌',
      });
    }
    if (hadCredentials && cookieToken !== undefined) {
      // 提交了 cookie 但设备会话无效（撤销/过期/不存在）→ 明确 401 session_invalid。
      throw new AppError('session_invalid', {
        message: 'session cookie invalid, revoked or expired',
        userMessage: '登录已失效，请重新登录',
      });
    }
    throw new AppError('authentication_error', {
      message: 'Invalid or missing bearer token',
      userMessage: '请先登录后再试',
    });
  });
}
