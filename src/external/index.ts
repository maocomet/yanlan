/**
 * 4.9 External Runtime：协议 + Mock + Adapter（施工提示词 §一~§二十）。
 *
 * 边界：本阶段只完成 External Runtime Protocol + Mock + Adapter Contract，
 * 不实现 ContextAssembler / Trigger 选择 / Message DB 正式持久化 / Generation 编排。
 */
export * from './protocol.js';
export * from './errors.js';
export * from './types.js';
export { SseStreamParser } from './sse-parser.js';
export type { ParsedSseFrame } from './sse-parser.js';
export { ExternalRuntimeAdapter } from './adapter.js';
export type { ExternalRuntimeAdapterOptions } from './adapter.js';
export { createMockExternalRuntime } from './mock-runtime.js';
export type { MockExternalRuntimeServer, MockRun, MockRuntimeOptions, MockScenario, MockFault } from './mock-runtime.js';
