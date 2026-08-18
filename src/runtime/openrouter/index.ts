/**
 * 5.8 OpenRouter Runtime（第一个正式 Provider）。
 * 实现 ChatRuntime（src/runtime/interface.ts），经 RuntimeRegistry 注册为 `openrouter`。
 */
export { OpenRouterRuntime, createOpenRouterRuntimeFromSnapshot, OPENROUTER_DEFAULT_BASE_URL } from './runtime.js';
export type { OpenRouterRuntimeOptions, OpenRouterSnapshotInput, OpenRouterRuntimeFactoryDeps } from './runtime.js';
export { OpenRouterSseParser, OPENROUTER_DONE } from './sse.js';
export type { OpenRouterSseFrame } from './sse.js';
export { normalizeOpenRouterUsage } from './usage.js';
export type { OpenRouterUsage, OpenRouterChatResponse, OpenRouterChatCompletionChunk } from './usage.js';
export {
  OpenRouterApiError,
  openRouterStatusToKind,
  openRouterStatusToEnvelopeCode,
  openRouterHttpError,
  sanitizeOpenRouterText,
} from './errors.js';
export {
  DEFAULT_RETRY_POLICY,
  shouldRetryHttpStatus,
  retryDelayMs,
  parseRetryAfterSeconds,
  retryAfterDelayMs,
  sleep,
} from './retry.js';
export type { RetryPolicy } from './retry.js';
export { parseCacheConfig, buildCacheControl, shouldSendSessionId, deriveSessionId } from './cache.js';
export type { PromptCacheConfig, PromptCacheMode } from './cache.js';
