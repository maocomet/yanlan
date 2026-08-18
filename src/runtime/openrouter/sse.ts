/**
 * OpenRouter（OpenAI 兼容）SSE 解析器（5.8）。
 *
 * 5.9 起实现已上移为 Chat Runtime 共享基础设施（src/runtime/sse.ts，OpenRouter / GLM 复用）；
 * 本文件保持 5.8 公开 API（`OpenRouterSseParser` / `OPENROUTER_DONE` / `OpenRouterSseFrame`）不变，
 * 仅 re-export 共享实现，避免破坏既有导入与 4.8 契约测试。
 */
export { SseParser as OpenRouterSseParser, SSE_DONE as OPENROUTER_DONE } from '../sse.js';
export type { SseFrame as OpenRouterSseFrame } from '../sse.js';
