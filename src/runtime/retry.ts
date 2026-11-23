/**
 * 收紧的 Provider 连接阶段重试策略（v0.1 规则，防重复扣费 / 重复生成，5.8 落地，5.9 GLM 复用）。
 *
 * 规则（严格窄于"无脑重试"）：
 * - **仅在"尚未产生任何 Provider 输出"且失败可判定为"请求未被上游接受"时**有限重试——
 *   可重试：HTTP **显式 429 / 5xx**（上游明确拒绝，未开始生成，不会重复扣费）；
 * - **不重试**：
 *   - 本地超时 / 连接中断（**无法判定请求是否已被上游接受** → 直接失败，不盲重试）；
 *   - 401 / 403（重试无意义）；
 *   - **一旦第一条 SSE / provider 事件出现，绝不自动重开 generation**
 *     （重试只发生在连接阶段——`postWithRetry` 在读取任何响应体之前完成）。
 *
 * 幂等语义：chat completions 为无状态 POST，重试同一请求体不会在 Provider
 * 侧产生重复持久化 / 幂等 key 需求；"重复扣费"风险由上述"只重试确定性未接受 + 次数上限"消除。
 *
 * 429 Retry-After（5.8 Review C）：
 * - HTTP 429 含 `Retry-After` header → **优先遵守该 header**（秒数 → ms，封顶 `maxRetryAfterMs`）；
 * - 否则使用 exponential backoff（`baseDelayMs * 2^(attempt-1)`，封顶 `maxDelayMs`）；
 * - 5xx 保持有限 exponential backoff（无 Retry-After 语义）。
 *
 * 默认参数（§13 #10 建议值 + Review C，供 Codex 确认）：
 * - maxRetries = 2（最多 3 次请求）；baseDelayMs = 500；maxDelayMs = 2000（500/1000/2000ms 退避）；
 * - maxRetryAfterMs = 30000（429 Retry-After 最大等待上限，防无限等待）。
 */

export interface RetryPolicy {
  /** 除首次外的最大额外重试次数（默认 2 → 最多 3 次请求）。 */
  maxRetries: number;
  /** 首次退避基数（ms）。 */
  baseDelayMs: number;
  /** 退避上限（ms）。 */
  maxDelayMs: number;
  /** 429 Retry-After 的最大等待上限（ms），缺省 30s（防无限等待）。 */
  maxRetryAfterMs?: number;
  /** 可选白名单：若指定，仅对 listed HTTP status 重试（如仅 429）。 */
  retryStatuses?: number[];
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 2000,
  maxRetryAfterMs: 30_000,
};

/** 是否可重试的上游状态（显式 429 / 5xx：请求未被接受，重试不会重复扣费）。 */
export function shouldRetryHttpStatus(status: number, policy?: RetryPolicy): boolean {
  if (policy?.retryStatuses) return policy.retryStatuses.includes(status);
  return status === 429 || status >= 500;
}

/** 第 attempt 次重试前的退避延时（指数，封顶 maxDelayMs）。 */
export function retryDelayMs(policy: RetryPolicy, attempt: number): number {
  const exp = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(exp, policy.maxDelayMs);
}

/** 解析 `Retry-After` header → 秒数；不支持/非法返回 undefined。 */
export function parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
  if (header === null || header === undefined) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  // 整数秒（常见形态）
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  // HTTP-date 形态（`<day>, DD Mon YYYY HH:MM:SS GMT`）
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.max(0, (date - Date.now()) / 1000);
  }
  return undefined;
}

/** 429 Retry-After 的延时（秒 → ms，封顶 maxRetryAfterMs）；header 缺失/非法返回 undefined（走 exponential）。 */
export function retryAfterDelayMs(
  header: string | null | undefined,
  maxRetryAfterMs: number,
): number | undefined {
  const seconds = parseRetryAfterSeconds(header);
  if (seconds === undefined) return undefined;
  return Math.min(seconds * 1000, maxRetryAfterMs);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
