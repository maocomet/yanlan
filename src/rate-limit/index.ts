/**
 * 8.0 rate limit 领域层统一出口：零依赖内存滑动窗口（8-2，§16 确认 §13 ①：无 Redis）。
 * 被 `src/server/plugins/rate-limit.ts`（根作用域 onRequest hook）消费。
 */
export { SlidingWindowRateLimiter } from './sliding-window.js';
export type { RateLimitCheckResult } from './sliding-window.js';
