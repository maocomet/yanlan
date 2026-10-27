import type { FastifyRequest } from 'fastify';

/**
 * v0.2 Gate 6 §8.3：会话 cookie 共享辅助。
 * - cookie 名 `yanlan_session`（与用户 `ui.ts` 的 APP_SESSION_COOKIE 一致，避免前端双 cookie）；
 * - HttpOnly + Secure + SameSite=Strict（CSRF 纵深：同源 JS 读不到、跨站请求不携带）；
 * - 长期 token **不进 localStorage**，只存在于 HttpOnly cookie。
 */

export const APP_SESSION_COOKIE = 'yanlan_session';

/** 从 Cookie 头解析指定 cookie（手动解析，避免新增 @fastify/cookie 依赖）。 */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 从请求取会话 cookie token（原始 token；auth 层据此查哈希）。 */
export function appSessionToken(req: FastifyRequest): string | undefined {
  return cookieValue(req.headers.cookie, APP_SESSION_COOKIE);
}

/**
 * 构造 Set-Cookie 值。
 * - `secure`：production 强制 Secure；local/dev（http）可关闭（COOKIE_SECURE=false）避免本地调试被拒；
 * - `maxAgeSeconds` 缺省 → 会话 cookie（关闭浏览器即失效）；显式 0 → 立即过期（登出清 cookie）。
 */
export function sessionCookieValue(
  token: string,
  opts: { maxAgeSeconds?: number; secure: boolean; httpOnly?: boolean },
): string {
  const parts = [
    `${APP_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    opts.httpOnly === false ? '' : 'HttpOnly',
    opts.secure ? 'Secure' : '',
    'SameSite=Strict',
  ].filter((s) => s !== '');
  if (opts.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.floor(opts.maxAgeSeconds)}`);
  return parts.join('; ');
}
