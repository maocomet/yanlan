/**
 * 6.0 Tool Runtime 领域层统一出口（第六关）：ToolRegistry / 统一 ToolExecutor /
 * Agent Tool 集解析 / 大 result 摘要原语。
 *
 * 依赖方向：本层可 import runtime canonical types（ToolExecutor / NormalizedToolCall /
 * RuntimeToolDeclaration 桥）；Chat Core / Runtime 通过 `RuntimeStreamDeps.toolExecutor`
 * （6.2 装配统一实现）与 `snapshot.tools`（6.0 冻结）消费本层；**不反向依赖 External /
 * Provider 协议**。
 */
export * from './types.js';
export { ToolRegistry } from './registry.js';
export type { RegisteredTool, RegisterOptions } from './registry.js';
export { UnifiedToolExecutor } from './executor.js';
export type { UnifiedToolExecutorOptions } from './executor.js';
export { summarizeToolResult } from './summarize.js';
export type { ToolResultSummary, SummarizeToolResultOptions } from './summarize.js';
export { resolveAgentTools, toRuntimeToolDeclaration, extractCachedTools, computeConflictedToolNames } from './tool-set.js';
export type { AgentToolSetResolverDeps } from './tool-set.js';
export { IdempotentToolExecutor } from './idempotent-executor.js';
export type { IdempotentToolExecutorOptions, StoredToolResult } from './idempotent-executor.js';
export { WEB_SEARCH_TOOL_DECLARATION, BUILTIN_RESERVED_TOOL_NAMES, createWebSearchHandler } from './web-search.js';
export type { WebSearchConfigHandle, WebSearchToolDeps } from './web-search.js';
export {
  LIST_AVATAR_GALLERY_TOOL_NAME,
  SET_MY_AVATAR_TOOL_NAME,
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
  LIST_AVATAR_GALLERY_LIMIT,
  createListAvatarGalleryHandler,
  createSetMyAvatarHandler,
} from './avatar-tools.js';
export type { ListAvatarGalleryItem, ListAvatarGalleryResult } from './avatar-tools.js';
