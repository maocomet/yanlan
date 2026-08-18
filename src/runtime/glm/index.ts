/**
 * 5.9 GLM Runtime（第二个正式 Provider，智谱 BigModel v4）。
 * 实现 ChatRuntime（src/runtime/interface.ts），经 RuntimeRegistry 注册为 `glm`。
 * 复用 5.8 模式：直接 fetch + OpenAI 兼容 SSE + 共享 retry/sse 基础设施（src/runtime/retry.ts、sse.ts）。
 */
export { GlmRuntime, createGlmRuntimeFromSnapshot, GLM_DEFAULT_BASE_URL } from './runtime.js';
export type { GlmRuntimeOptions, GlmSnapshotInput, GlmRuntimeFactoryDeps } from './runtime.js';
export { normalizeGlmUsage } from './usage.js';
export type { GlmUsage, GlmChatResponse, GlmChatCompletionChunk } from './usage.js';
export {
  GlmApiError,
  glmStatusToKind,
  glmStatusToEnvelopeCode,
  glmHttpError,
  sanitizeGlmText,
} from './errors.js';
