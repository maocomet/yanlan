/**
 * 5.8 收紧的重试策略（v0.1 规则，防重复扣费 / 重复生成，顺序书 §5.8 + §13 #10）。
 *
 * 规则（严格窄于"无脑重试"）：
 * - **仅在"尚未产生任何 Provider 输出"且失败可判定为"请求未被上游接受"时**有限重试——
 *   可重试：HTTP **显式 429 / 5xx**（上游明确拒绝，未开始生成，不会重复扣费）；
 * - **不重试**：
 *   - 本地超时 / 连接中断（**无法判定请求是否已被上游接受** → 直接失败，不盲重试）；
 *   - 401 / 403（重试无意义）；
 *   - **一旦第一条 SSE / provider 事件出现，绝不自动重开 generation**
 *     （重试只发生在连接阶段——`postWithRetry` 在读取任何响应体之前完成，见 runtime.ts）。
 *
 * 幂等语义：OpenRouter chat completions 为无状态 POST，重试同一请求体不会在 Provider
 * 侧产生重复持久化 / 幂等 key 需求；"重复扣费"风险由上述"只重试确定性未接受 + 次数上限"消除。
 *
 * 默认参数（§13 #10 建议值，供 Codex 确认）：
 * - maxRetries = 2（最多 3 次请求）；baseDelayMs = 500；maxDelayMs = 2000（500/1000/2000ms 退避）。
 */

export interface RetryPolicy {
  /** 除首次外的最大额外重试次数（默认 2 → 最多 3 次请求）。 */
  maxRetries: number;
  /** 首次退避基数（ms）。 */
  baseDelayMs: number;
  /** 退避上限（ms）。 */
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 };

/** 是否可重试的上游状态（显式 429 / 5xx：请求未被接受，重试不会重复扣费）。 */
export function shouldRetryHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** 第 attempt 次重试前的退避延时（指数，封顶 maxDelayMs）。 */
export function retryDelayMs(policy: RetryPolicy, attempt: number): number {
  const exp = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(exp, policy.maxDelayMs);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
