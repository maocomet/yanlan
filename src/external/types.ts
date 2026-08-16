import type { ChatEventType, ChatEventPayloadMap } from '../events/types.js';
import type { ExternalToolDeclaration } from './protocol.js';

/**
 * 4.9 Backend 侧归一化类型（Adapter 与未来 Chat Core / ContextAssembler 之间的契约）。
 * 与 wire 协议（protocol.ts）分离：Backend 只见本地 canonical ID，不见 External 原始协议细节。
 */

/** 稳定内部运行状态（施工提示词 §十三 五态）。 */
export type RuntimeRunStatus = 'pending' | 'running' | 'completed' | 'aborted' | 'error';

/**
 * Adapter 输出归一化事件目标：既有 9 个业务 ChatEvent（src/events/types.ts 单一事件结构）。
 * ping 属 transport，不由 External Runtime 生成（施工提示词 §十）。
 * 未来编排可将其接到 StreamEventWriter.write（appendNext），4.9 用测试 capture sink 证明映射。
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

export interface NormalizedGenerateRequest {
  requestId?: string;
  /** 本地 canonical generation_id（Backend 所有）。 */
  generationId: string;
  conversationId: string;
  agentId: string;
  model: string;
  systemPrompt: string;
  messages: NormalizedInputMessage[];
  tools?: ExternalToolDeclaration[];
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
  /** External 原始 id（仅作 mapping / 外部追踪）。 */
  externalMessageId: string;
  /** 本地 canonical message_id（Adapter 代表 Backend 分配；External 只拥有 external id）。 */
  messageId: string;
  content: string;
  usage: NormalizedUsage;
}

/** Tool 调用（Adapter 分配给本地 canonical tool_call_id，映射 external id）。 */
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
