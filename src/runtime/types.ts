import type { ChatEventType, ChatEventPayloadMap } from '../events/types.js';

/**
 * 5.0 Chat Runtime canonical types（Chat Core 层统一契约）。
 *
 * Chat Runtime 是核心层；External 是 adapter（src/external/types.ts 依赖本文件并 re-export 保 4.9 兼容）。
 * Chat Core（ContextAssembler / Generation 编排 / 生命周期）只依赖本文件，不得反向依赖 External。
 * 与 wire 协议（src/external/protocol.ts）分离：Runtime 只见本地 canonical ID，不见 Provider/External
 * 原始协议细节。5.8 / 5.9 的 OpenRouter / GLM Runtime 直接消费/产出本文件类型。
 */

/** 稳定内部运行状态（施工提示词 §十三 五态）。 */
export type RuntimeRunStatus = 'pending' | 'running' | 'completed' | 'aborted' | 'error';

/**
 * Runtime 归一化事件输出目标：既有 9 个业务 ChatEvent（src/events/types.ts 单一事件结构）。
 * ping 属 transport，不由 Runtime 生成（施工提示词 §十）。
 * 5.4 编排将其接到 StreamEventWriter.write（appendNext）；本阶段用测试 capture sink 证明映射。
 */
export type AdapterEventSink = <T extends ChatEventType>(
  type: T,
  payload: ChatEventPayloadMap[T],
) => void | Promise<void>;

/** 输入：ContextAssembler 产出的完整 Model Context（因果顺序）。 */
export interface NormalizedInputMessage {
  /** 本地 canonical message_id（Backend 所有；透传至 wire `message_id`）。 */
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  isTrigger?: boolean;
}

/**
 * retry 工具结果重用上下文（6-6）：由父代 completed `tool_call` 行重建的助手工具上下文，
 * 注入子代模型请求（D3 确认通道：独立字段，**不扩展** `NormalizedInputMessage.role`）。
 * 按 call_seq 序展开为 `assistant tool_calls → tool 结果` 对；仅 completed 结果进入
 * （failed / cancelled 不入上下文，6.2 允许重新执行）。
 */
export type NormalizedToolContextMessage =
  | {
      role: 'assistant';
      /** 中间轮 assistant 文本（重建时通常无——中间 assistant tool_calls 消息不落 conversation message，§13 #9）。 */
      content?: string | null;
      toolCalls: Array<{
        /** 本地 canonical tool_call_id（Backend 所有）。 */
        toolCallId: string;
        toolName: string;
        arguments?: unknown;
      }>;
    }
  | {
      role: 'tool';
      /** 对应 assistant.toolCalls[i].toolCallId。 */
      toolCallId: string;
      /** 结果摘要（≤8KB，6-8）JSON 字符串；完整结果经 GET /tool-calls/:id 取。 */
      content: string;
    };

/** Tool 声明（仅声明；执行归 Chat Backend Tool Runtime，第六关）。与 wire ExternalToolDeclaration 同构。 */
export interface RuntimeToolDeclaration {
  name: string;
  description?: string;
  parameters?: unknown;
  /**
   * 6.5 内部元数据（**不进 Provider wire**——buildToolsField 只取 name/description/parameters，
   * 见 openrouter/glm runtime）：工具实现类别。MCP 工具为 'mcp'；内置（web_search）缺省（sink 按 builtin）。
   * 由 tool-set 从 `mcp_server.cached_tools` 归一化时附加，冻结进 `runtime_snapshot.tools`；
   * runToolRound 据此填充 `tool.started` 的 tool_kind / mcp_server_id，并传给 executor 做归属校验。
   */
  tool_kind?: 'builtin' | 'mcp';
  /** 6.5 内部元数据（不进 Provider wire）：MCP server 归属（仅 tool_kind='mcp'）。 */
  mcp_server_id?: string;
  /**
   * 8.0（8-3，只标注不门禁）：声明级只读标注——来自 MCP `annotations.readOnlyHint`（tools/list
   * 原样归一化）。**仅作声明**，执行器不据此门禁（8-3：Agent 工具集即权限边界 + ctx.agentId 贯通，
   * 不做 per-agent 权限矩阵）；与 tool_kind / mcp_server_id 同为内部元数据，不进 Provider wire。
   */
  read_only_hint?: boolean;
}

export interface NormalizedGenerateRequest {
  requestId?: string;
  /** 本地 canonical generation_id（Backend 所有）。 */
  generationId: string;
  conversationId: string;
  agentId: string;
  model: string;
  systemPrompt: string;
  messages: NormalizedInputMessage[];
  tools?: RuntimeToolDeclaration[];
  /**
   * 6.1：retry 工具结果重用上下文（6-6）——子代 Generation 由父代 completed `tool_call` 行重建，
   * 沿 parent 链按 call_seq 序展开。仅 retry child 且祖先有 completed 工具时存在。
   * 与 `tools`（工具**声明**，6.2 从 `snapshot.tools` 组装）不同——本字段是工具**执行结果上下文**（数据）。
   */
  toolContext?: NormalizedToolContextMessage[];
  /** runtime 参数（透传至 wire `params`；Mock 可读 mock_scenario / mock_fault，4.9 测试开关）。 */
  params?: Record<string, unknown>;
  stream?: boolean;
}

/** 归一化 Usage（§十四）：accuracy 标记 source/confidence；unavailable 不伪造成 0。 */
export interface NormalizedUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  accuracy: 'official' | 'estimated' | 'unavailable';
  derivedFields?: string[];
  estimatedFields?: string[];
  costAmount?: number | null;
  currency?: string | null;
  [k: string]: unknown;
}

/** 归一化 Quota（§十五）：supported 或明确 unsupported；unsupported 不得判 Runtime 失败。 */
export interface NormalizedQuota {
  supported: boolean;
  available?: boolean;
  remaining?: number | null;
  limit?: number | null;
  resetAt?: string | null;
  reason?: string;
}

/** `stream:false` generate 的归一化结果。 */
export interface NormalizedGenerateResult {
  status: 'completed';
  /** Provider/External 原始 id（仅作 mapping / 外部追踪）。 */
  externalMessageId: string;
  /** 本地 canonical message_id（Runtime/Adapter 代表 Backend 分配；Provider/External 只拥有 external id）。 */
  messageId: string;
  content: string;
  usage: NormalizedUsage;
}

/** Tool 调用（Runtime/Adapter 分配给本地 canonical tool_call_id，映射 external id）。 */
export interface NormalizedToolCall {
  toolCallId: string;
  externalToolCallId: string;
  toolName: string;
  arguments?: unknown;
  /** 6.1：同代幂等键（应用层去重，D2；缺省不去重）。tool-loop 决定是否提供。 */
  idempotencyKey?: string;
  /**
   * 6.5 内部元数据（声明来源，runToolRound 从冻结 `req.tools` 解析后填充；executor 消费做归属校验）：
   * 工具实现类别。MCP 工具为 'mcp'——用于"声明了但 registry 未注册（server 删除/未水合/冲突）→ mcp_error
   * 而非 tool_not_found"（6-5 / 确认 7）。
   */
  toolKind?: string;
  /** 6.5 内部元数据：声明冻结的 MCP server 归属（仅 MCP 工具）；executor 校验与 handler 归属一致，不一致 → mcp_error。 */
  mcpServerId?: string;
}

export interface NormalizedToolResult {
  status: 'completed' | 'failed';
  result?: unknown;
  error?: { code?: string; message?: string };
}

/**
 * Tool 执行上下文（6.0 · §15 施工前确认 ③：`execute` 加法扩展的第二可选参）。
 * Runtime 传 `deps.signal` 为 `ctx.signal` 实现 abort 贯通（5.5 契约延伸到工具执行）；
 * 5.0 既有单参调用（如 External adapter 的 tool 闭环）向后兼容，无需改动。
 */
export interface ToolExecContext {
  /** generation-scoped 本地取消信号（已在工具开始前 aborted → executor 不调用 handler）。 */
  signal?: AbortSignal;
  /** 执行归属 Agent（Agent 工具集即权限边界 6-2；追溯用）。 */
  agentId?: string;
}

/** Tool 执行桥接（§七）：Backend 侧 Tool Runtime / Mock Executor。 */
export interface ToolExecutor {
  execute(toolCall: NormalizedToolCall, ctx?: ToolExecContext): Promise<NormalizedToolResult> | NormalizedToolResult;
}

/** `stream()` 返回的归一化运行结果。 */
export interface StreamResult {
  status: 'completed' | 'aborted' | 'error';
  /** 本地 message_ids（全部气泡）。 */
  messageIds: string[];
  usage?: NormalizedUsage | null;
  error?: { code: string; message: string } | null;
}

/** 运行级健康状态（canonical；External status 经 adapter 归一化为 camelCase）。 */
export interface RuntimeHealthStatus {
  status: 'ok' | 'degraded' | 'error';
  service: string;
  version?: string;
  activeRuns?: number;
}
