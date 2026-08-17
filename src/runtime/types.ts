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

/** Tool 声明（仅声明；执行归 Chat Backend Tool Runtime，第六关）。与 wire ExternalToolDeclaration 同构。 */
export interface RuntimeToolDeclaration {
  name: string;
  description?: string;
  parameters?: unknown;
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
}

export interface NormalizedToolResult {
  status: 'completed' | 'failed';
  result?: unknown;
  error?: { code?: string; message?: string };
}

/** Tool 执行桥接（§七）：Backend 侧 Tool Runtime / Mock Executor。 */
export interface ToolExecutor {
  execute(toolCall: NormalizedToolCall): Promise<NormalizedToolResult> | NormalizedToolResult;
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
