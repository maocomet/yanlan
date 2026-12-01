import type{SafeDiagnostic}from'../errors/diagnostic.js';
import type{CompletionDiagnostics}from'../runtime/completion-diagnostics.js';
/**
 * 4.8 ChatEvent 事件协议（第三关 §6.2 / 第二关 §3.8）：
 * 9 种业务事件 + 1 种 ping 心跳（ping 非业务事件、不落库）。
 * 业务事件带每-Generation 单调递增 `seq`（即 SSE `id:`）。
 */

export const CHAT_EVENT_TYPES = [
  'generation.started',
  'message.started',
  'text.delta',
  'reasoning.delta',
  'message.completed',
  'tool.started',
  'tool.completed',
  'tool.approval_required',
  'generation.completed',
  'generation.aborted',
  'generation.error',
] as const;
export type ChatEventType = (typeof CHAT_EVENT_TYPES)[number];

/** 三终态唯一表达（正常完成 / 失败 / 用户中止）。 */
export const TERMINAL_EVENT_TYPES = ['generation.completed', 'generation.aborted', 'generation.error'] as const;
export type TerminalEventType = (typeof TERMINAL_EVENT_TYPES)[number];

export const PING_EVENT = 'ping' as const;

/** v0.2 Gate 6 §8.4：全局 `sync.updated` 失效通知（非 generation-scoped，不入 CHAT_EVENT_TYPES）。 */
export const SYNC_UPDATED_EVENT = 'sync.updated' as const;

// ── 各业务事件 payload（字段与第三关 §6.2 事件表一致） ──────────────

/**
 * v0.2 Gate 4b §5.4：SSE 附件元数据（**只发元数据与状态，绝不发二进制/base64**；字节始终经
 * 受鉴权 `GET /attachments/:id/content` 读取）。附加在 `generation.started.input_attachments`
 * （向后兼容加法字段——旧前端不认识时忽略，不改坏 event id / replay）。
 */
export interface AttachmentMetadataDto {
  attachment_id: string;
  /** 展示名（original_name，已清洗；纯附件消息前端卡片展示用）。 */
  filename: string;
  mime_type: string;
  /** 资源类别（image / pdf / audio / document / other / file）。 */
  kind: string;
  /** 原生发送 / 派生文本降级（derived_text → 前端可提示"已提取文本"；不冒充原生能力）。 */
  processing_mode: 'native' | 'derived_text' | 'placeholder';
  /** 受鉴权内容端点相对路径（不含字节）。 */
  content_url: string;
  /** 附件字节数（attachment_asset.size_bytes）。 */
  size_bytes?: number;
  sha256?: string;
}

export interface GenerationStartedPayload {
  generation_id: string;
  agent_id?: string | null;
  conversation_id: string;
  runtime_type?: string | null;
  provider?: string | null;
  model?: string | null;
  started_at: string; // ISO 8601
  /**
   * v0.2 Gate 4b §5.4：本代输入附件元数据（additive 字段；纯文本 Generation 缺省）。
   * 只含元数据（含 content_url），**不含 base64/字节**；旧前端可忽略。
   */
  input_attachments?: AttachmentMetadataDto[];
}

export interface MessageStartedPayload {
  generation_id: string;
  message_id: string;
  seq_in_generation: number;
}

export interface TextDeltaPayload {
  segments?:import('../tts/protocol.js').VoiceSegment[];
  content?:string;
  generation_id: string;
  message_id: string;
  delta: string;
}

export interface MessageCompletedPayload {
  segments?:import('../tts/protocol.js').VoiceSegment[];
  sticker_segments?:import('../stickers/parser.js').MessageStickerSegment[];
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
  /** Private wire result, stripped before SSE publication. */
  model_result?:string;
  generation_id: string;
  tool_call_id: string;
  tool_name: string;
  status: string;
  result?: unknown;
  error?: unknown;
}

/** Gate 7.5 + MCP Form Elicitation: safe, generation-scoped prompt for one-shot approval. */
export type ToolApprovalRequiredPayload =
  | {
      kind?: 'avatar';
      generation_id: string;
      agent_id: string;
      approval_id: string;
      tool_name: 'set_my_avatar';
      expires_at: string;
      avatar: {
        avatar_asset_id: string;
        original_name: string;
        content_url: string;
      };
    }
  | {
      kind: 'mcp_elicitation';
      generation_id: string;
      conversation_id?: string;
      agent_id: string;
      approval_id: string;
      server_id: string;
      server_title: string;
      tool_name: string;
      message: string;
      question: string;
      options: Array<{ value: string; label: string; kind: 'allow_once' | 'deny' | 'persistent' }>;
      expires_at: string;
    };

export interface MaintenanceRoundDiagnostic {
  finish_reason:string|null; output_tokens:number|null; reasoning_tokens:number|null;
  body_characters:number; tool_call_count:number;
}
export interface MaintenanceDiagnostics {
 version:1;output_limit:number|null;rounds:MaintenanceRoundDiagnostic[];
}

export interface GenerationCompletedPayload {
  completion_diagnostics?:CompletionDiagnostics;
  /** Maintenance only: bounded counts/reasons, never content or arguments. */
  maintenance_diagnostics?:MaintenanceDiagnostics;
  generation_id: string;
  status: 'completed';
  message_ids: string[];
  usage?: unknown;
  finished_at: string;
}

export interface GenerationAbortedPayload {
  generation_id: string;
  status: 'aborted';
  usage?: unknown;
  finished_at: string;
}

export interface GenerationErrorPayload {
  diagnostic?:SafeDiagnostic;
  completion_diagnostics?:CompletionDiagnostics;
  usage?:unknown;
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
  'reasoning.delta': TextDeltaPayload;
  'message.completed': MessageCompletedPayload;
  'tool.started': ToolStartedPayload;
  'tool.completed': ToolCompletedPayload;
  'tool.approval_required': ToolApprovalRequiredPayload;
  'generation.completed': GenerationCompletedPayload;
  'generation.aborted': GenerationAbortedPayload;
  'generation.error': GenerationErrorPayload;
}

/** 统一 SSE 帧：业务事件带 `id`（seq）；ping 无 id（不推进客户端 Last-Event-ID）。 */
export interface SseFrame {
  id?: number;
  event: ChatEventType | typeof PING_EVENT | typeof SYNC_UPDATED_EVENT;
  data: unknown;
}
