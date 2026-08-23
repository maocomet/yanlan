import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

/**
 * v0.2 Gate 6 §8.5：为 PWA 补齐后端 Cache-Control（Service Worker 不得缓存私有 API / 私密字节）。
 *
 * - 所有 `/api/` 响应（API JSON、SSE、认证、附件字节、Provider / MCP、偏好 / 同步）统一 `no-store`：
 *   不进入 Service Worker 与任何共享 / 公共缓存；浏览器也不做启发式缓存（认证/私密数据必须逐请求校验）。
 * - `/healthz` `/readyz` `/meta`（非 /api，健康探针）与 `/app` 前端外壳（ui.ts 各自处理）不在此覆盖。
 *
 * 实现为 `onSend` hook（在路由 handler 设置头之后、响应发出之前），路径匹配用
 * `req.routeOptions?.url`（匹配到的路由模式，不含 query）。
 */
export function applyCacheControl(app: FastifyInstance): void {
  app.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const route = req.routeOptions?.url ?? req.url;
    if (typeof route !== 'string') return payload;
    if (!route.startsWith('/api/')) return payload;
    // 路由已显式设置 Cache-Control（如附件 `private` / SSE `no-cache`）→ 保留（均满足「不入公共/共享缓存」）；
    // 其余 /api/ 响应（API JSON、认证、Provider、MCP、同步、偏好）统一 no-store。
    const existing = reply.getHeader('cache-control');
    if (existing === undefined) {
      reply.header('Cache-Control', 'no-store');
    }
    if (reply.getHeader('x-content-type-options') === undefined) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    return payload;
  });
}
