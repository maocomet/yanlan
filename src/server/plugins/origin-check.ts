import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../errors/AppError.js';

/**
 * v0.2 Gate 6 §8.3：Origin/CSRF 防护（SameSite=Strict 之外的第二道防线）。
 *
 * 对 **非 GET** 的 `/api/` 请求：
 * - `Origin` 头存在 → 解析为 `scheme://host`，`host` 必须等于请求 `Host` 头（同源）；
 *   不匹配 / 无法解析（如 `Origin: null`）→ 403 `forbidden`；
 * - `Sec-Fetch-Site: cross-site` → 403（浏览器显式声明跨站）；
 * - 无 `Origin`（curl / 非浏览器 API 客户端）→ 放行（无浏览器 CSRF 面）。
 *
 * 与 SameSite=Strict cookie 纵深互补：即使浏览器不发送跨站 cookie，这里也显式拒绝跨站写请求。
 */

function requestPath(req: FastifyRequest): string {
  const route = req.routeOptions?.url;
  if (route !== undefined) return route;
  const raw = req.url;
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function originMatchesHost(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true; // 非浏览器客户端 → 放行
  if (host === undefined) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // `Origin: null` 等无法解析 → 拒绝
  }
  return parsed.host === host;
}

export function applyOriginCheck(app: FastifyInstance): void {
  app.addHook('onRequest', async (req: FastifyRequest) => {
    const path = requestPath(req);
    if (!path.startsWith('/api/')) return;
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;

    const secFetchSite = req.headers['sec-fetch-site'];
    if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') {
      throw new AppError('forbidden', {
        message: 'cross-site state-changing request rejected',
        userMessage: '跨站写请求已被拒绝',
      });
    }
    if (!originMatchesHost(req.headers.origin, req.headers.host)) {
      throw new AppError('forbidden', {
        message: 'origin does not match request host',
        userMessage: '请求来源不合法',
      });
    }
  });
}
