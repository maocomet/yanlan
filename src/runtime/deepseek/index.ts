/**
 * Gate 2b DeepSeek Runtime（第一等 Provider，官方 API 直连）。
 * 实现 ChatRuntime（src/runtime/interface.ts），经 RuntimeRegistry 注册为 `deepseek`。
 * 复用 5.8 模式：直接 fetch + OpenAI 兼容 SSE + 共享 retry/sse 基础设施（src/runtime/retry.ts、sse.ts）。
 */
export {
  DeepSeekRuntime,
  createDeepSeekRuntimeFromSnapshot,
  DEEPSEEK_DEFAULT_BASE_URL,
  modelSupportsReasoningParams,
} from './runtime.js';
export type {
  DeepSeekRuntimeOptions,
  DeepSeekSnapshotInput,
  DeepSeekRuntimeFactoryDeps,
} from './runtime.js';
export { normalizeDeepSeekUsage } from './usage.js';
export type { DeepSeekUsage, DeepSeekChatResponse, DeepSeekChatCompletionChunk } from './usage.js';
export {
  DeepSeekApiError,
  deepSeekStatusToKind,
  deepSeekStatusToEnvelopeCode,
  deepSeekHttpError,
  sanitizeDeepSeekText,
} from './errors.js';
