/**
 * 4.8 ChatEvent 事件协议（第三关 §6.2 / 第二关 §3.8）：
 * 9 种业务事件 + 1 种 ping 心跳（ping 非业务事件、不落库）。
 * 业务事件带每-Generation 单调递增 `seq`（即 SSE `id:`）。
 */

export const CHAT_EVENT_TYPES = [
  'generation.started',
  'message.started',
  'text.delta',
  'message.completed',
  'tool.started',
  'tool.completed',
  'generation.completed',
  'generation.aborted',
  'generation.error',
] as const;
export type ChatEventType = (typeof CHAT_EVENT_TYPES)[number];

/** 三终态唯一表达（正常完成 / 失败 / 用户中止）。 */
export const TERMINAL_EVENT_TYPES = ['generation.completed', 'generation.aborted', 'generation.error'] as const;
export type TerminalEventType = (typeof TERMINAL_EVENT_TYPES)[number];

export const PING_EVENT = 'ping' as const;

// ── 各业务事件 payload（字段与第三关 §6.2 事件表一致） ──────────────

export interface GenerationStartedPayload {
  generation_id: string;
  agent_id?: string | null;
  conversation_id: string;
  runtime_type?: string | null;
  provider?: string | null;
  model?: string | null;
  started_at: string; // ISO 8601
}

export interface MessageStartedPayload {
  generation_id: string;
  message_id: string;
  seq_in_generation: number;
}

export interface TextDeltaPayload {
  generation_id: string;
  message_id: string;
  delta: string;
}

export interface MessageCompletedPayload {
  generation_id: string;
  message_id: string;
  role: 'assistant';
  content: string;
  seq: number;
}

export interface ToolStartedPayload {
  generation_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments?: unknown;
  /** 6.1 加法：工具实现类别（builtin/mcp/external；缺省 builtin）——tool_call 行 tool_kind 列。 */
  tool_kind?: string;
  /** 6.1 加法：MCP 服务器归属（仅 mcp 工具）——tool_call 行 mcp_server_id 列。 */
  mcp_server_id?: string;
  /** 6.1 加法：同代幂等键（同一逻辑调用重复触发 → 不重复建行 / 不重复执行，返回原结果）。 */
  idempotency_key?: string;
}

export interface ToolCompletedPayload {
  generation_id: string;
  tool_call_id: string;
  tool_name: string;
  status: string;
  result?: unknown;
  error?: unknown;
}

export interface GenerationCompletedPayload {
  generation_id: string;
  status: 'completed';
  message_ids: string[];
  usage?: unknown;
  finished_at: string;
}

export interface GenerationAbortedPayload {
  generation_id: string;
  status: 'aborted';
  finished_at: string;
}

export interface GenerationErrorPayload {
  generation_id: string;
  status: 'failed';
  error: {
    code: string;
    message?: string;
    /** 8.1（8-4）：信封完整性加法——错误信封带本地化用户提示（缺省补，不改 code/message 语义）。 */
    user_message?: string;
    /** 8.1（8-4）：脱敏的调试细节（静态 / 从 pg 错误提取；Secret 零泄漏）。 */
    technical_details?: unknown;
  };
  finished_at: string;
}

export interface PingPayload {
  t: number;
}

/** 业务事件 → payload 映射。 */
export interface ChatEventPayloadMap {
  'generation.started': GenerationStartedPayload;
  'message.started': MessageStartedPayload;
  'text.delta': TextDeltaPayload;
  'message.completed': MessageCompletedPayload;
  'tool.started': ToolStartedPayload;
  'tool.completed': ToolCompletedPayload;
  'generation.completed': GenerationCompletedPayload;
  'generation.aborted': GenerationAbortedPayload;
  'generation.error': GenerationErrorPayload;
}

/** 统一 SSE 帧：业务事件带 `id`（seq）；ping 无 id（不推进客户端 Last-Event-ID）。 */
export interface SseFrame {
  id?: number;
  event: ChatEventType | typeof PING_EVENT;
  data: unknown;
}
