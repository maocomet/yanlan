import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../errors/AppError.js';
import { SlidingWindowRateLimiter } from '../../rate-limit/index.js';

/**
 * 8.0（8-2）rate limit 中间件：根作用域 `onRequest` hook（镜像 applyAuth 挂载，4.2）。
 *
 * 路由策略：
 * - **豁免**（不计数）：healthz / readyz / meta + SSE `GET /api/v1/generations/:generation_id/stream`
 *   （长连接单请求，不把连接打满当作突发刷量）；
 * - **关键写路径专属限流**（在全局之上更紧）：`POST /conversations/:id/messages`（含 batch）、
 *   `POST /conversations/:id/generations` + `POST /generations/:id/retry`、`POST /avatar-assets`；
 * - **全局限流**：其余全部请求（豁免外）。
 * 内部工具循环（executor→handler）非 HTTP，天然不经过限流器（8-2，测试证明）。
 *
 * 超限响应：`429 rate_limit` + `retry_after_seconds`（信封既有字段）+ user_message；
 * 不泄漏内部计数（8-2）。
 */

export interface RateLimitPolicy {
  enabled: boolean;
  globalPerMin: number;
  messagesPerMin: number;
  generationsPerMin: number;
  uploadPerHour: number;
  /** 测试可注入共享 limiter（跨 buildApp 隔离状态）。 */
  limiter?: SlidingWindowRateLimiter;
}

const EXEMPT_PATHS = new Set(['/healthz', '/readyz', '/meta']);
const SSE_STREAM_PATH = '/api/v1/generations/:generation_id/stream';
const AVATAR_ASSETS_PATH = '/api/v1/avatar-assets';
/** POST /conversations/:id/generations（创建 Generation）。 */
const GENERATIONS_RE = /^\/api\/v1\/conversations\/[^/]+\/generations$/;
/** POST /generations/:id/retry。 */
const RETRY_RE = /^\/api\/v1\/generations\/[^/]+\/retry$/;
/** POST /conversations/:id/messages（含 `::batch` 静态冒号字面量）。 */
const MESSAGES_RE = /^\/api\/v1\/conversations\/[^/]+\/messages(?:::.+)?$/;

type Bucket = 'exempt' | 'messages' | 'generations' | 'upload' | 'global';

function requestPath(req: FastifyRequest): string {
  // routeOptions.url 为匹配到的路由模式（不含 query；4.2 applyAuth 同款）。
  const route = req.routeOptions?.url;
  if (route !== undefined) return route;
  const raw = req.url;
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function classify(req: FastifyRequest): Bucket {
  const path = requestPath(req);
  if (EXEMPT_PATHS.has(path)) return 'exempt';
  // SSE 长连接 GET：豁免（8-2，不把连接视为突发刷量）。
  if (req.method === 'GET' && path === SSE_STREAM_PATH) return 'exempt';
  // 非写路径（GET/DELETE 等）只走全局桶。
  if (req.method !== 'POST') return 'global';
  if (path === AVATAR_ASSETS_PATH) return 'upload';
  if (GENERATIONS_RE.test(path) || RETRY_RE.test(path)) return 'generations';
  if (MESSAGES_RE.test(path)) return 'messages';
  return 'global';
}

export function applyRateLimit(app: FastifyInstance, policy: RateLimitPolicy): void {
  if (!policy.enabled) return;
  const limiter = policy.limiter ?? new SlidingWindowRateLimiter();

  app.addHook('onRequest', async (req: FastifyRequest) => {
    const bucket = classify(req);
    if (bucket === 'exempt') return;
    // key 按「客户端 + 限流维度」隔离（单用户自用 + 测试注入小阈值；不泄漏计数）。
    // 全局与专属桶用**不同 key**：`check()` 允许时会记录一次时间戳，同一 key 被 check 两次会双计
    // （全局先占一格导致专属桶提前满）。每个 key 每请求恰好 check 一次。
    const globalKey = `${req.ip}:global`;
    let retryAfterSeconds = 0;

    const rGlobal = limiter.check(globalKey, 60_000, policy.globalPerMin);
    if (!rGlobal.allowed && rGlobal.retryAfterSeconds !== undefined) {
      retryAfterSeconds = Math.max(retryAfterSeconds, rGlobal.retryAfterSeconds);
    }

    // 关键写路径专属（8-2：全局 + 关键写路径限流）——独立计数（不占全局槽之外的重复格）。
    if (bucket !== 'global') {
      const bucketKey = `${req.ip}:${bucket}`;
      const spec =
        bucket === 'messages'
          ? { windowMs: 60_000, limit: policy.messagesPerMin }
          : bucket === 'generations'
            ? { windowMs: 60_000, limit: policy.generationsPerMin }
            : { windowMs: 3_600_000, limit: policy.uploadPerHour };
      const rBucket = limiter.check(bucketKey, spec.windowMs, spec.limit);
      if (!rBucket.allowed && rBucket.retryAfterSeconds !== undefined) {
        retryAfterSeconds = Math.max(retryAfterSeconds, rBucket.retryAfterSeconds);
      }
    }

    if (retryAfterSeconds > 0) {
      throw new AppError('rate_limit', {
        message: '请求过于频繁，请稍后再试',
        userMessage: '请求过于频繁，请稍后再试',
        retryAfterSeconds,
      });
    }
  });
}
