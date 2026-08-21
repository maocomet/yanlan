/**
 * 5.0 Chat Runtime 核心层统一出口：接口 + canonical types + Registry + error 映射框架
 * + ExternalRuntimeChatRuntime（4.9 adapter 包装，注册为 external）。
 * 5.8：+ OpenRouter Runtime（第一个正式 Provider，注册为 openrouter）。
 * 5.9：+ GLM Runtime（第二个正式 Provider，注册为 glm；复用共享 retry/sse 基础设施）。
 *
 * 依赖方向：Chat Core（ContextAssembler / Generation 编排）只 import 本模块；
 * External 是 adapter（src/external/types.ts 依赖本文件并 re-export 保 4.9 兼容），
 * Chat Core 不得反向依赖 External。
 */
export * from './types.js';
export * from './errors.js';
export type { ChatRuntime, RuntimeStreamDeps } from './interface.js';
export { RuntimeRegistry, createDefaultRuntimeRegistry, RUNTIME_TYPES } from './registry.js';
export type { RuntimeType, ChatRuntimeFactory } from './registry.js';
export {
  ExternalRuntimeChatRuntime,
  createExternalRuntimeChatRuntimeFromConfig,
  FAKE_EXTERNAL_SERVICE_TOKEN,
} from './external-adapter-runtime.js';
export type { ExternalRuntimeChatRuntimeOptions } from './external-adapter-runtime.js';
export {
  MAX_TOOL_ROUNDS,
  ToolCallAccumulator,
  runToolRound,
  toolContextToWireMessages,
} from './tool-loop.js';
export type {
  ToolCallDeltaFragment,
  AccumulatedToolCall,
  ToolRoundDeps,
  ToolRoundOutcome,
} from './tool-loop.js';
export * from './openrouter/index.js';
export * from './glm/index.js';
export * from './deepseek/index.js';
