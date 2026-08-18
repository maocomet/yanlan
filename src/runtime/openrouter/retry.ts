/**
 * 5.8 收紧的重试策略（v0.1 规则，防重复扣费 / 重复生成，顺序书 §5.8 + §13 #10 + Review C）。
 *
 * 5.9 起实现已上移为 Chat Runtime 共享基础设施（src/runtime/retry.ts，OpenRouter / GLM 复用）；
 * 本文件保持 5.8 公开 API（`RetryPolicy` / `DEFAULT_RETRY_POLICY` / 各函数）不变，
 * 仅 re-export 共享实现，避免破坏既有导入与契约测试。
 */
export {
  DEFAULT_RETRY_POLICY,
  shouldRetryHttpStatus,
  retryDelayMs,
  parseRetryAfterSeconds,
  retryAfterDelayMs,
  sleep,
} from '../retry.js';
export type { RetryPolicy } from '../retry.js';
