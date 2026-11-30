/**
 * 6.0 Tool Runtime 领域类型（第六关顺序书 §6.0 / 任务书第六关「统一 Tool Runtime」）。
 *
 * 职责：定义 Backend 侧统一 Tool 执行的领域原语——ToolRegistry 的 handler 契约、
 * 工具集（tool-set）与摘要（summarize）的输入输出、已人工确认的配置常量与持久化目标形状。
 *
 * 依赖方向：本层可 import runtime canonical types（ToolExecutor / NormalizedToolCall 桥，
 * 6.2 装配进 `RuntimeStreamDeps.toolExecutor`）；**不反向依赖 External / Provider 协议**。
 *
 * 与 5.0 canonical 类型的关系：
 * - `ToolResult` 与 `NormalizedToolResult` **结构同构**（status + result/error），
 *   executor 直接把 handler 的 ToolResult 作为 NormalizedToolResult 返回，零转换；
 * - `ToolExecContext`（5.0 桥的 execute 第二参）确认形状在 `src/runtime/types.ts`。
 *
 * 施工确认（2026-08-18 人工）：
 * - 历史max_tool_rounds = 5；当前普通API稳定性优化为12次模型响应/11批工具；
 * - normalized tool result 最大 8KB（§13 #6 摘要截断阈值，人工最终确认 8KB）；
 * - tool_call 保存形状 = arguments_json / result_json / normalized_result（6.1 持久化目标）。
 */

/** 工具实现类别：builtin（内置，如 web_search）/ mcp（MCP Server 工具）。 */
export const TOOL_KINDS = ['builtin', 'mcp'] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/** 普通API最多49批工具＋1次最终答复（50次响应）；维护任务独立24，不影响Claude P。 */
export const MAX_TOOL_ROUNDS = 50;

/** 单工具默认超时（ms）：§12 #2 候选 30s，本关先落默认（可经 executor 选项覆盖）。 */
export const TOOL_TIMEOUT_DEFAULT_MS = 30_000;

/** normalized tool result 最大字节数（人工确认 8KB；§13 #6 摘要截断阈值）。 */
export const TOOL_RESULT_MAX_BYTES = 8 * 1024;

/**
 * tool 级稳定错误码（6-5：工具失败/超时 → `tool_error`；MCP 断开 → `mcp_error`；
 * 搜索失败 → `search_error`）。`tool_not_found` 为 registry 未注册的明确错误（6.0）。
 * 这些码与 `RUNTIME_STABLE_CODES`（runtime/errors.ts）中的 tool_error/mcp_error/search_error
 * 同名同义——tool 级错误信封在工具域内定义，Provider 域稳定码扩充使 mapProviderError 也能识别。
 */
export const TOOL_STABLE_CODES = ['tool_error', 'mcp_error', 'search_error', 'tool_not_found'] as const;
export type ToolStableCode = (typeof TOOL_STABLE_CODES)[number];

/** 工具调用输入（handler 第一参；`arguments` 为模型下发 tool call 的实参，JSON-safe）。 */
export interface ToolRequest {
  toolName: string;
  arguments?: unknown;
}

/** tool 级错误信封（Secret 一律脱敏后进入 message）。 */
export interface ToolError {
  code?: string;
  message?: string;
}

/** handler 返回（结构同构于 `NormalizedToolResult`，见文件头说明）。 */
export interface ToolResult {
  status: 'completed' | 'failed';
  result?: unknown;
  error?: ToolError;
}

/**
 * ToolHandler 执行上下文（6.0 ToolRegistry handler 契约）：
 * - `signal`：generation-scoped 本地取消信号（5.5 契约贯通到工具执行，§13 #3）；
 * - `toolCallId`：本地 canonical tool_call_id（6.1 行持久化用）；
 * - `agentId`：执行归属 Agent（Agent 工具集即权限边界 6-2）；
 * - `mcpServerId`：仅 mcp 工具（注册时绑定；builtin 无）；
 * - `timeoutMs`：本工具超时预算（缺省 TOOL_TIMEOUT_DEFAULT_MS）。
 */
export interface ToolHandlerContext {
  signal?: AbortSignal;
  toolCallId: string;
  agentId?: string;
  mcpServerId?: string;
  timeoutMs?: number;
  generationId?: string;
  conversationId?: string;
  interactive?: boolean;
  pauseTimeout?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** ToolRegistry handler：`(req, ctx) => ToolResult`（同步/异步均可）。 */
export type ToolHandler = (req: ToolRequest, ctx: ToolHandlerContext) => ToolResult | Promise<ToolResult>;

/**
 * tool_call 持久化目标形状（人工确认：arguments_json / result_json / normalized_result）。
 * 本阶段只定类型不写库（持久化归 6.1；`tool_call` 既有 `arguments` / `result` jsonb 列映射见 6.1）。
 * - `argumentsJson`：模型下发 tool call 的原始实参（JSON-safe）；
 * - `resultJson`：工具执行返回的**完整原始结果**（不截断，供 GET /tool-calls/:id 全量取）；
 * - `normalizedResult`：经 `summarizeToolResult` 归一化（≤8KB）的结果，供 SSE 摘要 / 模型回灌。
 */
export interface ToolCallPersistence {
  argumentsJson: unknown;
  resultJson: unknown;
  normalizedResult: unknown;
}
