/**
 * 4.9 External Runtime Protocol（第三关 §8.1–8.8 服务间协议，wire schema）。
 *
 * 边界（本关核心规则，见 §三/§四）：
 * - Message ID 归属：正式 `message_id` 由 Chat Backend 创建；External 只能拥有 `external_message_id`；
 *   message 事件一律携带 `external_message_id`；Adapter 映射本地 id，客户端只见本地 id。
 * - Model Context 归属：External 接收 ContextAssembler 产出的完整 Model Context
 *   （`system_prompt` + 因果顺序 `messages[]`），不自行抓聊天记录。
 * - Tool 执行归属：Tool Runtime 归主 Chat Backend；External 只发 `tool.call`，
 *   结果经 `POST /v1/tool-results` 回传。
 * - 本阶段 Mock 只消费 fixture 输入；正式 ContextAssembler 属后续关卡。
 *
 * 传输：HTTPS+JSON（本阶段 Mock = HTTP），streaming 用 SSE；认证 `Bearer <service_token>` +
 * `X-Service-Id`；透传 `X-Request-Id`；前缀 `<base_url>/v1/`；时间 ISO 8601。
 */

export type ExternalMessageRole = 'user' | 'assistant' | 'system' | 'tool';

/** 输入消息（ContextAssembler 产出，因果顺序）。`message_id` 为本地 canonical ID（Backend 所有）。 */
export interface ExternalInputMessage {
  role: ExternalMessageRole;
  content: string;
  /** 本地 canonical message_id（Backend 所有）；对 Runtime 而言是透明 key。 */
  message_id: string;
  is_trigger?: boolean;
  /** Authenticated Claude P transport only; transient bytes, never public snapshots. */
  images?: ExternalImageInput[];
}

export interface ExternalImageInput {
  type: 'image';
  source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg' | 'image/webp'; data: string };
}

export interface ExternalToolDeclaration {
  name: string;
  description?: string;
  parameters?: unknown;
}

/** `POST <base_url>/v1/generate` 请求（第三关 §8.2）。 */
export interface ExternalGenerateRequest {
  request_id: string;
  generation_id: string;
  conversation_id: string;
  agent_id: string;
  model: string;
  system_prompt: string;
  /** 完整 Model Context（因果顺序），非仅 trigger。 */
  messages: ExternalInputMessage[];
  /** 仅声明；执行由 Chat Backend 完成（§8.4）。 */
  tools?: ExternalToolDeclaration[];
  /** runtime 参数（如 temperature / max_tokens）；Mock 可读 mock_scenario / mock_fault（4.9 测试注入开关）。 */
  params?: Record<string, unknown>;
  stream: boolean;
}

/** Usage 原始快照（第三关 §7 / §8.2）；accuracy 标记 source/confidence。 */
export interface ExternalUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  total_tokens?: number | null;
  accuracy?: 'official' | 'estimated' | 'unavailable' | string;
  derived_fields?: string[];
  estimated_fields?: string[];
  cost_amount?: number | null;
  currency?: string | null;
  [k: string]: unknown;
}

/** `stream:false` → 200；只含 `external_message_id`，不含本地 message_id（第三关 §8.2）。 */
export interface ExternalGenerateResponse {
  external_message_id: string;
  content: string;
  usage: ExternalUsage;
  status: 'completed';
}

/** `POST /v1/tool-results`（第三关 §8.4）。 */
export interface ExternalToolResultRequest {
  generation_id: string;
  external_tool_call_id: string;
  status: 'completed' | 'failed';
  result?: unknown;
  error?: { code?: string; message?: string } | unknown;
}

export interface ExternalAbortRequest {
  generation_id: string;
}

export interface ExternalAbortResponse {
  generation_id: string;
  status: 'pending' | 'running' | 'completed' | 'aborted' | 'error';
}

/** `GET /v1/status?generation_id=` 每运行状态；`GET /v1/status` 为运行级状态。 */
export interface ExternalRunStatus {
  generation_id: string;
  status: 'pending' | 'running' | 'completed' | 'aborted' | 'error';
}

export interface ExternalRuntimeStatus {
  status: 'ok' | 'degraded' | 'error';
  service: string;
  version?: string;
  active_runs?: number;
}

/** `GET /v1/quota`（预留）：supported 或明确 unsupported（unsupported 不得判 Runtime 失败）。 */
export type ExternalQuota =
  | {
      supported: true;
      /** Legacy aggregate fields remain additive for existing External Runtimes. */
      available?: boolean; remaining?: number | null; limit?: number | null; reset_at?: string | null;
      /** Gate 7 canonical shape: vendor-defined windows; never assumes fixed 5h/7d buckets. */
      windows?: Array<Record<string, unknown>>; stale?: boolean; observedAt?: string; observed_at?: string; source?: string;
    }
  | { supported: false; reason?: string; stale?: boolean; observedAt?: string; observed_at?: string; source?: string };

// ── streaming 事件（第三关 §8.3 + abort 补充） ──────────────────────────

export type ExternalSseEventType =
  | 'started'
  | 'message.started'
  | 'text.delta'
  | 'reasoning.delta'
  | 'tool.observed'
  | 'context.compacted'
  | 'context.usage'
  | 'tool.call'
  | 'message.completed'
  | 'done'
  | 'error'
  | 'aborted';

export interface ExternalStartedEvent {
  generation_id: string;
  runtime_type?: string;
  provider?: string;
  model?: string;
  started_at?: string;
  /** Gate 7 service-internal control metadata; adapter consumes it and never forwards to public SSE. */
  cc_session_id?: string;
  process_id?: string;
}

export interface ExternalMessageStartedEvent {
  generation_id: string;
  /** External 只拥有 external_message_id（§8.1）。 */
  external_message_id: string;
  seq_in_generation?: number;
}

export interface ExternalTextDeltaEvent {
  generation_id: string;
  external_message_id: string;
  delta: string;
}

export interface ExternalMessageCompletedEvent {
  generation_id: string;
  external_message_id: string;
  role: string;
  content: string;
  seq?: number;
}

export interface ExternalToolCallEvent {
  generation_id: string;
  external_tool_call_id: string;
  tool_name: string;
  arguments?: unknown;
}

export interface ExternalDoneEvent {
  generation_id: string;
  status: 'completed';
  external_message_ids: string[];
  usage?: ExternalUsage;
}

export interface ExternalErrorEvent {
  generation_id: string;
  status: 'failed';
  error: { code?: string; message?: string };
  /** Service-internal allowlisted diagnostics; never forwarded to browser events. */
  diagnostic?: { failure_code?: string; exit_code?: number | null; signal?: string; result_subtype?: string };
}

export interface ExternalAbortedEvent {
  generation_id: string;
  status: 'aborted';
}

/** 解析后的 External SSE 事件（`event:` 名 + `data:` JSON 载荷）。 */
export interface ParsedExternalEvent {
  event: ExternalSseEventType;
  data: unknown;
}
