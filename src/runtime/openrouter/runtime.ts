import {compactToolboxWire} from '../../toolbox/core.js';
import{completionDiagnostics,type CompletionDiagnostics}from'../completion-diagnostics.js';
import type{MaintenanceRoundDiagnostic}from'../../events/types.js';
import{sumRoundUsage}from'../usage-total.js';
import {chatTransport} from '../chat-transport.js';
import{assertWireBudget}from'../../context/wire-budget.js';
import { renderTimedModelContent } from '../../context/message-time.js';
import { ulid } from '../../types/ulid.js';
import { ChatRuntimeError, mapProviderError } from '../errors.js';
import type { ChatRuntime } from '../interface.js';
import type { RuntimeStreamDeps } from '../interface.js';
import { buildCacheControl, deriveSessionId, parseCacheConfig, shouldSendSessionId } from './cache.js';
import type {
  AdapterEventSink,
  NormalizedContentPart,
  NormalizedGenerateRequest,
  NormalizedGenerateResult,
  NormalizedInputMessage,
  NormalizedUsage,
  RuntimeHealthStatus,
  RuntimeRunStatus,
  StreamResult,
} from '../types.js';
import { audioWireFormat, dataUrlToBase64 } from '../wire.js';
import {
  OpenRouterApiError,
  openRouterStatusToEnvelopeCode,
  openRouterStatusToKind,
  sanitizeOpenRouterText,
} from './errors.js';
import {
  DEFAULT_RETRY_POLICY,
  retryAfterDelayMs,
  retryDelayMs,
  shouldRetryHttpStatus,
  sleep,
  type RetryPolicy,
} from './retry.js';
import { OPENROUTER_DONE, OpenRouterSseParser, type OpenRouterSseFrame } from './sse.js';
import {
  MAX_TOOL_ROUNDS,
  ToolCallAccumulator,
  runToolRound,
  toolContextToWireMessages,
  type AccumulatedToolCall,
} from '../tool-loop.js';
import {
  normalizeOpenRouterUsage,
  type OpenRouterChatCompletionChunk,
  type OpenRouterChatResponse,
  type OpenRouterUsage,
} from './usage.js';
import {
  normalizeProviderBaseUrl,
  providerEndpoint,
  PROVIDER_CANONICAL_BASE_URLS,
  type ProviderEndpointPolicy,
} from '../../provider-endpoint-policy.js';

/** OpenRouter 默认 base_url（与 5.7 连接测试常量一致）。 */
export const OPENROUTER_DEFAULT_BASE_URL = PROVIDER_CANONICAL_BASE_URLS.openrouter;

/** 从 chunk.error 对象提取错误文本（脱敏在调用方）；无则 undefined。 */
function midStreamErrorText(errorObj: unknown): string | undefined {
  if (typeof errorObj !== 'object' || errorObj === null) return undefined;
  const m = (errorObj as { message?: unknown }).message;
  return typeof m === 'string' && m !== '' ? m : undefined;
}

/** OpenRouterRuntime 构造选项。 */
export interface OpenRouterRuntimeOptions {
  runtimeIdentity?: 'openrouter' | 'openai-compatible';
  /** Provider API Key（真实 Secret；仅构造时持有，绝不落库 / 日志 / 错误体）。 */
  apiKey: string;
  /** base_url（兼容含/不含尾部斜杠）；缺省 OPENROUTER_DEFAULT_BASE_URL。 */
  baseUrl?: string;
  /** 缺省模型（可被 NormalizedGenerateRequest.model 覆盖）。 */
  model?: string;
  /** 缺省参数（可被请求覆盖；标准字段 model/messages/stream 恒优先）。 */
  params?: Record<string, unknown>;
  /** 连接 / 首字节超时（ms），缺省 30s。 */
  connectTimeoutMs?: number;
  /** 测试注入 fetch；缺省 global fetch。 */
  fetchImpl?: typeof fetch;
  /** 连接阶段重试策略（§13 #10）；缺省 DEFAULT_RETRY_POLICY。 */
  retry?: RetryPolicy;
  /** 五态变化回调（status 测试）。 */
  onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;
  /** 流式请求是否请求 usage chunk（stream_options.include_usage）；缺省 true。 */
  streamIncludeUsage?: boolean;
  /** Review D：稳定 session routing key（OpenRouter 顶层 `session_id`）；缺省不发送。 */
  sessionId?: string;
}

/** 工厂输入：Generation `runtime_snapshot` 的结构子集（**不 import chat 层**，避免 runtime→chat 反向依赖）。 */
export interface OpenRouterSnapshotInput {
  runtime_type?: string;
  model: string;
  params?: Record<string, unknown>;
  base_url?: string | null;
  key_ref?: string | null;
  /** Review D：冻结的 conversation_id（最小稳定执行字段；sticky routing session key 派生用）。 */
  conversation_id?: string | null;
}

export interface OpenRouterRuntimeFactoryDeps {
  /** 按 snapshot 冻结的 key_ref 解析 API Key（fail-closed；非法/已撤销 → 抛错）。 */
  resolveApiKey: (ref: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  retry?: RetryPolicy;
  onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;
  endpointPolicy?: ProviderEndpointPolicy;
}

/**
 * 由 Generation runtime_snapshot 构造 OpenRouterRuntime（**fail-closed**）：
 * - runtime_type 必须为 openrouter；key_ref 缺失 / resolveApiKey 失败 → ChatRuntimeError
 *   'runtime_unavailable'（信封 provider_unconfigured，500），不构造 runtime、零 outbound；
 * - 只冻结 snapshot 内的非 Secret 值（base_url / model / params）+ key_ref（不存明文）；
 *   不按 snapshot 中的 id 重读 mutable config（5.3 快照语义）。
 */
export async function createOpenRouterRuntimeFromSnapshot(
  snapshot: OpenRouterSnapshotInput,
  deps: OpenRouterRuntimeFactoryDeps,
): Promise<OpenRouterRuntime> {
  if (snapshot.runtime_type !== undefined && snapshot.runtime_type !== 'openrouter') {
    throw new ChatRuntimeError(
      'runtime_unavailable',
      `OpenRouter runtime cannot serve runtime_type "${snapshot.runtime_type}"`,
    );
  }
  const keyRef = snapshot.key_ref ?? '';
  if (keyRef === '') {
    throw new ChatRuntimeError('runtime_unavailable', 'OpenRouter runtime requires key_ref in generation runtime_snapshot');
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeProviderBaseUrl('openrouter', snapshot.base_url, deps.endpointPolicy);
  } catch (err) {
    throw new ChatRuntimeError('runtime_unavailable', 'OpenRouter endpoint policy rejected snapshot', { cause: err });
  }
  let apiKey: string;
  try {
    apiKey = await deps.resolveApiKey(keyRef);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'unknown error';
    throw new ChatRuntimeError('runtime_unavailable', `cannot resolve OpenRouter API key from snapshot (${detail})`, {
      cause: err,
    });
  }
  return new OpenRouterRuntime({
    apiKey,
    baseUrl,
    model: snapshot.model,
    params: snapshot.params,
    // Review D：sticky routing session key 从冻结的 conversation_id 派生（snapshot-only，不重读 mutable）。
    sessionId: snapshot.conversation_id != null ? deriveSessionId(snapshot.conversation_id) : undefined,
    fetchImpl: deps.fetchImpl,
    connectTimeoutMs: deps.connectTimeoutMs,
    retry: deps.retry,
    onRunStatusChange: deps.onRunStatusChange,
  });
}

/** 一次 stream() 的可变上下文（abort() 经 activeCtx 标记）。 */
interface StreamContext {
  generationId: string;
  req: NormalizedGenerateRequest;
  sink: AdapterEventSink;
  messageIds: string[];
  usage: NormalizedUsage | null;
  error: { code: string; message: string } | null;
  terminal: 'completed' | 'aborted' | 'error' | null;
  startedEmitted: boolean;
  abortRequested: boolean;
  mark: (status: RuntimeRunStatus) => void;
}

/** 流式读取的可变状态（跨帧、跨轮累积）。cost 在 usage.cost 内（Review A）。 */
interface StreamState {
  finishReason?:string|null;
  streamDone?:boolean;
  reasoningCharacters?:number;
  messageId?: string;
  content: string;
  usage?: OpenRouterUsage;
}

/** 单轮读取结果（6.2）：本轮是否以工具调用结束 + 累积完成的工具调用。 */
interface OpenRouterRoundResult {
  shouldCallTools: boolean;
  toolCalls: AccumulatedToolCall[];
}

/**
 * OpenRouter Runtime（5.8 · 第一个正式 Provider，顺序书 §5.8）。
 *
 * 实现方式（§13 #9 建议）：**直接 fetch**（无新增 SDK 依赖，与 4.9 Adapter 同法）。
 *
 * ChatRuntime 契约：
 * - `stream()`：连接阶段失败（流未建立）→ 返回 `StreamResult{status:'error'}`（不抛），
 *   由生命周期 sink 补齐 generation.error 终态；SSE 建立后 → 产出 9 业务 ChatEvent +
 *   唯一终态（completed / aborted / error，经 sink）。
 * - `generate()` / `abort()` / `status()` / `usage()`：失败抛 ChatRuntimeError（已脱敏）。
 *
 * 5.5 Review 信号契约：`stream()` 必须消费 `deps.signal`——进入时已 aborted 不得创建新 outbound；
 * 流中 aborted → 中断读取并产出唯一 `generation.aborted`。
 */
export class OpenRouterRuntime implements ChatRuntime {
  readonly runtimeType: 'openrouter' | 'openai-compatible';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model?: string;
  private readonly params: Record<string, unknown>;
  private readonly connectTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly retry: RetryPolicy;
  /** 429 Retry-After 的最大等待上限（ms）（Review C）。 */
  private readonly maxRetryAfterMs: number;
  private readonly streamIncludeUsage: boolean;
  /** Review D：稳定 session routing key（OpenRouter 顶层 `session_id`）。 */
  private readonly sessionId?: string;
  private readonly onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;

  /** 当前活动流的本地取消控制器（signal 触发 / abort() 触发）。 */
  private abortController: AbortController | null = null;
  /** 当前活动流上下文（abort() 标记 abortRequested）。 */
  private activeCtx: StreamContext | null = null;

  constructor(options: OpenRouterRuntimeOptions) {
    const apiKey = options.apiKey.trim();
    if (apiKey === '') {
      throw new ChatRuntimeError('runtime_unavailable', 'OpenRouter apiKey 为空');
    }
    this.runtimeType = options.runtimeIdentity ?? 'openrouter';
    this.apiKey = apiKey;
    // Low-level constructor receives an already-trusted endpoint. Production uses the snapshot factory above.
    this.baseUrl = (options.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.model = options.model;
    this.params = options.params ?? {};
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    this.fetchImpl = chatTransport(options.fetchImpl ?? fetch,options.params);
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
    this.maxRetryAfterMs = this.retry.maxRetryAfterMs ?? DEFAULT_RETRY_POLICY.maxRetryAfterMs ?? 30_000;
    this.streamIncludeUsage = options.streamIncludeUsage ?? true;
    this.sessionId = options.sessionId;
    this.onRunStatusChange = options.onRunStatusChange;
  }

  // ── 请求构造 ─────────────────────────────────────────────────────

  private headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` };
  }

  /** System Prompt 以 `system` 角色进入 messages 首条（第三关 §6.8 ⑦ system 角色传递）。 */
  private buildMessages(req: NormalizedGenerateRequest): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: req.systemPrompt }];
    for (const m of req.messages){messages.push(this.buildWireMessage(m));if(m.historyAfter)messages.push(...toolContextToWireMessages(m.historyAfter));}
    // 6.2：retry 子代工具结果上下文（6.1 `request.toolContext` 通道）追加到 messages 末尾——
    // 复用父代 completed 工具结果回灌模型（6-6）；无则跳过（5.x 行为不变）。
    if (req.toolContext !== undefined && req.toolContext.length > 0) {
      messages.push(...toolContextToWireMessages(req.toolContext));
    }
    return messages;
  }

  /**
   * 单条消息 → OpenRouter wire message（Gate 4b §5.3 官方多模态 content parts 映射）。
   * 纯文本（parts 缺省/空）→ `{ role, content: string }`（完全向后兼容）；
   * 附件消息 → `{ role, content: Array<content part> }`：
   * - text → `{ type:'text', text }`；derived_text → `{ type:'text', text }`（派生文本降级，显式标记见 SSE）；
   * - image → `{ type:'image_url', image_url:{ url: <dataUrl> } }`；
   * - file（PDF/文档）→ `{ type:'file', file:{ filename, file_data: <dataUrl> } }`；
   * - audio → `{ type:'input_audio', input_audio:{ data: <base64>, format } }`（官方格式映射）。
   * image/file/audio 缺 dataUrl（wire 内容未解析）→ 快速失败（**不伪造 wire、不静默丢弃**）。
   */
  private buildWireMessage(m: NormalizedInputMessage): Record<string, unknown> {
    const timedContent = renderTimedModelContent(m.content, m.timeContext);
    if (m.parts === undefined || m.parts.length === 0) {
      return { role: m.role, content: timedContent };
    }
    const content: Array<Record<string, unknown>> = [];
    if (timedContent !== '') content.push({ type: 'text', text: timedContent });
    for (const p of m.parts) content.push(this.buildWirePart(p));
    return { role: m.role, content };
  }

  /** 单 content part → OpenRouter wire part（缺 dataUrl → ChatRuntimeError，快速失败）。 */
  private buildWirePart(p: NormalizedContentPart): Record<string, unknown> {
    switch (p.type) {
      case 'derived_text':
        // 派生文本降级（PDF 提取 / 音频转写）：作为普通 text part 进上下文。
        return { type: 'text', text: p.text };
      case 'image': {
        if (p.dataUrl === undefined) throw this.missingWireContent(p, 'image_url');
        return { type: 'image_url', image_url: { url: p.dataUrl } };
      }
      case 'file': {
        if (p.dataUrl === undefined) throw this.missingWireContent(p, 'file');
        return { type: 'file', file: { filename: p.filename, file_data: p.dataUrl } };
      }
      case 'audio': {
        if (p.dataUrl === undefined) throw this.missingWireContent(p, 'input_audio');
        const format = audioWireFormat(p.mimeType);
        if (format === undefined) throw this.missingWireContent(p, 'input_audio');
        return { type: 'input_audio', input_audio: { data: dataUrlToBase64(p.dataUrl), format } };
      }
      default:
        // text part 不进 parts（见 NormalizedInputMessage 注释）；防御性直通。
        return { type: 'text', text: (p as { text?: string }).text ?? '' };
    }
  }

  /** 附件 part 缺 wire 内容（dataUrl 未由生命周期解析）→ 清楚错误（不伪造、不静默丢弃）。 */
  private missingWireContent(p: NormalizedContentPart, wireKind: string): ChatRuntimeError {
    return new ChatRuntimeError(
      'provider_error',
      `attachment ${p.type} part (${wireKind}) has no wire content (dataUrl missing): attachment ${'attachmentId' in p ? p.attachmentId : '?'}`,
    );
  }

  /**
   * 6.2：`req.tools`（来自 snapshot.tools 冻结声明）→ OpenAI 兼容 wire `tools[]`。
   * 空 / undefined → 返回 undefined（buildBody 不注入 tools 字段，wire 与 5.x 完全一致，能力门禁关闭走旧路径）。
   * description / parameters 缺省不发（最小声明；GLM 对未知/缺省参数校验严格，同构处理）。
   */
  private buildToolsField(req: NormalizedGenerateRequest): Array<Record<string, unknown>> | undefined {
    const tools = req.tools;
    if (tools === undefined || tools.length === 0) return undefined;
    // 6.5 B1：Provider wire 不允许两个同名 declaration（tool-set 已按 name 去重；此处双保险）。
    const seen = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const t of tools) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      const fn: Record<string, unknown> = { name: t.name };
      if (t.description !== undefined) fn.description = t.description;
      if (t.parameters !== undefined) fn.parameters = t.parameters;
      out.push({ type: 'function', function: fn });
    }
    return out.length > 0 ? out : undefined;
  }

  private buildBody(
    req: NormalizedGenerateRequest,
    stream: boolean,
    opts: { messages?: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>> } = {},
  ): Record<string, unknown> {
    // Review D：`cache` 是本地配置字段（snapshot.params.cache），**不发送给 Provider**；只映射为官方参数。
    const params: Record<string, unknown> = { ...this.params };
    for(const key of ['cache','api_mode','history_recovery_tools','context_window_tokens','context_window_mode','allow_non_stream_fallback','memory_recall','generation_timeout_ms'])delete params[key];
    for(const key of ['max_tokens','max_completion_tokens','max_output_tokens'])if(params[key]===null)delete params[key];
    // Local output reserve is not a normal-chat API ceiling. Maintenance has its own explicit policy.
    if(req.maintenanceTask&&req.outputTokenReserve!==undefined&&params.max_tokens===undefined&&params.max_completion_tokens===undefined&&params.max_output_tokens===undefined)params.max_tokens=req.outputTokenReserve;
    if(params.max_completion_tokens!==undefined){delete params.max_tokens;delete params.max_output_tokens;}
    if(this.params.api_mode!=='responses'&&params.max_output_tokens!==undefined){params.max_tokens=params.max_output_tokens;delete params.max_output_tokens;}
    if(this.params.api_mode==='responses'&&params.max_output_tokens!==undefined)delete params.max_tokens;
    const boundedMessages=opts.messages??this.buildMessages(req);
    assertWireBudget(boundedMessages,req.contextTokenBudget);
    const body: Record<string, unknown> = {
      ...params,
      model: req.model || this.model,
      messages: boundedMessages,
      stream,
    };
    // 6.2：工具声明仅显式注入（stream 路径 opts.tools；非流 generate 不注入，保持 5.x 行为）。
    if (opts.tools !== undefined) body.tools = opts.tools;
    if (stream && this.streamIncludeUsage) {
      body.stream_options = { include_usage: true };
    }
    // Review D：Prompt Cache（cache.mode 能力门禁，Cache Review）：
    // - 未启用 → 请求与现有完全一致（无 cache_control / session_id）；
    // - explicit → 官方 cache_control + ttl（仅当该模型官方支持显式 1h TTL，由调用方声明）；
    // - prompt-cache → 官方 cache_control（无伪造 ttl）；
    // - implicit（缺省）→ 不发送 cache_control（隐式缓存自动生效）；
    // - unsupported → 无任何缓存参数（含 session_id）。
    // session_id（sticky routing）仅 unsupported 不发送。
    const cache = parseCacheConfig(this.params);
    if (cache !== undefined) {
      const cacheControl = buildCacheControl(cache);
      if (cacheControl !== undefined) body.cache_control = cacheControl;
      if (shouldSendSessionId(cache) && this.sessionId !== undefined) body.session_id = this.sessionId;
    }
    return body;
  }

  /**
   * 连接阶段 POST + 有限重试（仅显式 429/5xx；连接/超时/已中止不重试）。返回 res（!ok 也不抛，调用方判定）。
   * 注意：fetch 直接用 `controller.signal`（**不**经内层 controller 转发）——这样 abort 联动在响应头
   * 到达后仍保持（读取阶段 abort 可中断 body reader，5.5 契约）。
   */
  private async postWithRetry(body: Record<string, unknown>, controller: AbortController): Promise<Response> {
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await this.openChatStream(body, controller);
      } catch (err) {
        // 本地超时 / 连接中断 / 已中止：无法判定请求是否被上游接受 → 不盲重试，直接抛
        throw err;
      }
      if (res.ok || !shouldRetryHttpStatus(res.status, this.retry) || attempt >= this.retry.maxRetries) {
        return res;
      }
      // 显式 429 / 5xx 且未达上限 → 退避重试（请求未被接受，不会重复扣费；幂等语义见 retry.ts）
      // Review C：429 含 Retry-After → 优先遵守（封顶 maxRetryAfterMs）；否则 exponential backoff。
      attempt += 1;
      const delay = this.retryDelayFor(res, attempt);
      await sleep(delay, controller.signal);
      if (controller.signal.aborted) {
        const e = new Error('aborted during retry backoff');
        e.name = 'AbortError';
        throw e;
      }
    }
  }

  /** 第 attempt 次重试的延时：429 有 Retry-After → 遵守（封顶）；否则 exponential backoff（5xx 同）。 */
  private retryDelayFor(res: Response, attempt: number): number {
    if (res.status === 429) {
      const retryAfter = retryAfterDelayMs(res.headers.get('retry-after'), this.maxRetryAfterMs);
      if (retryAfter !== undefined) return retryAfter;
    }
    return retryDelayMs(this.retry, attempt);
  }

  /** 带连接/首字节超时的 POST（超时即 abort 调用方 controller；响应头到达后清除超时定时器）。 */
  private async openChatStream(body: Record<string, unknown>, controller: AbortController): Promise<Response> {
    const timer = this.connectTimeoutMs>0?setTimeout(() => controller.abort(), this.connectTimeoutMs):undefined;
    try {
      return await this.fetchImpl(providerEndpoint(this.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
    } finally {
      if(timer)clearTimeout(timer);
    }
  }

  /** 读响应体（最佳努力）并构造 OpenRouterApiError（消息已脱敏）。 */
  private async apiErrorFromResponse(res: Response): Promise<OpenRouterApiError> {
    let raw = '';
    try {
      raw = await res.text();
    } catch {
      /* ignore */
    }
    let message = `OpenRouter API 返回 HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string };
      const m = parsed?.error?.message ?? parsed?.message;
      if (typeof m === 'string' && m !== '') message = m;
    } catch {
      /* not json */
    }
    return new OpenRouterApiError(res.status, this.sanitize(message));
  }

  // ── ChatRuntime 实现 ─────────────────────────────────────────────

  /** 非流生成（stream:false）：POST → JSON → NormalizedGenerateResult；可选经 sink 映射完整事件序列。 */
  async generate(req: NormalizedGenerateRequest, deps?: { sink?: AdapterEventSink }): Promise<NormalizedGenerateResult> {
    const controller = new AbortController();
    const body = this.buildBody(req, false);
    let res: Response;
    try {
      res = await this.postWithRetry(body, controller);
    } catch (err) {
      throw this.connectErrorToChatRuntimeError(err);
    }
    if (!res.ok) {
      const apiErr = await this.apiErrorFromResponse(res);
      throw new ChatRuntimeError(openRouterStatusToKind(apiErr.status), apiErr.message, { cause: apiErr });
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new ChatRuntimeError('invalid_runtime_response', 'OpenRouter 响应不是合法 JSON');
    }
    const parsed = data as Partial<OpenRouterChatResponse>;
    const publicFields = parsed.choices?.[0]?.message as { reasoning_content?: unknown; reasoning?: unknown } | undefined;
    const publicValue = publicFields?.reasoning_content ?? publicFields?.reasoning;
    const reasoning = typeof publicValue === 'string' ? publicValue.slice(0, 262144) : '';
    const content = parsed.choices?.[0]?.message?.content ?? '';
    const usage = normalizeOpenRouterUsage(parsed.usage);
    // Backend 分配本地 canonical message_id（OpenRouter 只拥有外部 completion id）。
    const localMessageId = ulid();

    if (deps?.sink !== undefined) {
      const g = req.generationId;
      await deps.sink('generation.started', {
        generation_id: g,
        agent_id: req.agentId,
        conversation_id: req.conversationId,
        runtime_type: this.runtimeType,
        provider: this.runtimeType,
        model: req.model,
        started_at: new Date().toISOString(),
      });
      await deps.sink('message.started', { generation_id: g, message_id: localMessageId, seq_in_generation: 1 });
      if (reasoning) await deps.sink('reasoning.delta', { generation_id: g, message_id: localMessageId, delta: reasoning });
      if (content !== '') {
        await deps.sink('text.delta', { generation_id: g, message_id: localMessageId, delta: content });
      }
      await deps.sink('message.completed', {
        generation_id: g,
        message_id: localMessageId,
        role: 'assistant',
        content,
        seq: 1,
      });
      await deps.sink('generation.completed', {
        generation_id: g,
        status: 'completed',
        message_ids: [localMessageId],
        usage,
        finished_at: new Date().toISOString(),
      });
    }

    return {
      status: 'completed',
      externalMessageId: parsed.id ?? '',
      messageId: localMessageId,
      content,
      ...(reasoning ? { reasoning } : {}),
      usage,
    };
  }

  /**
   * 流式生成（主链路）：OpenRouter SSE → 9 业务 ChatEvent（经 sink）。
   * 连接阶段失败（unreachable / timeout / 非 2xx 重试耗尽）→ StreamResult{status:'error'}（不抛，
   * 生命周期补齐 generation.error）；流中失败 / 中止 → 经 sink 产出唯一终态。
   *
   * 6.2 工具循环（§6.2）：一次 `stream()` 内可多轮 POST——
   * - 请求注入 `tools`（来自 `req.tools`，即 snapshot.tools 冻结声明；能力门禁关闭 / 空 → 不注入，走 5.x 路径）；
   * - 每轮 `readRound` 累积 `delta.tool_calls` 分片；`finish_reason='tool_calls'` → `runToolRound`
   *   执行工具（`tool.started` → executor → `tool.completed`）→ assistant+tool 消息对追加 → 同代 re-POST；
   * - 普通API最多50次模型响应/49批工具，最后一次只生成答复，超限明确tool_round_limit并保留结果；维护独立24；
   * - abort 贯通：工具执行期 signal 取消 → executor 归一化 failed + `tool_error`，本轮后**不 re-POST**，
   *   产出唯一 `generation.aborted`（6.1 已把 running 行 cancelled 同事务）。
   */
  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
    const generationId = req.generationId;
    const ctx: StreamContext = {
      generationId,
      req,
      sink: deps.sink,
      messageIds: [],
      usage: null,
      error: null,
      terminal: null,
      startedEmitted: false,
      abortRequested: false,
      mark: (s) => this.onRunStatusChange?.(generationId, s),
    };
    ctx.mark('pending');

    // 5.5 Review：消费 generation-scoped 本地取消 signal——进入时已 aborted 不得创建新 outbound。
    const onSignalAbort = (): void => {
      ctx.abortRequested = true;
      this.abortController?.abort();
    };
    if (deps.signal !== undefined) {
      if (deps.signal.aborted) {
        return { status: 'aborted', messageIds: [], usage: null, error: null };
      }
      deps.signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    const controller = new AbortController();
    this.abortController = controller;
    this.activeCtx = ctx;

    // 6.2：工具循环状态（跨轮累积）。单 assistant 消息累积（§13 #10）：text.delta 与工具交错
    // 追加到同一 messageId；中间 tool_calls 消息不进 conversation message（§13 #9）。
    const state: StreamState = { content: '' };
    const baseMessages = this.buildMessages(req);
    const toolsField = this.buildToolsField(req);
    let messages = baseMessages;
    const responseLimit=req.maintenanceTask?24:req.backgroundReading||req.backgroundWakeup?12:MAX_TOOL_ROUNDS;
    let rounds = 0,toolBatches=0,executedCalls=0;
    let currentRoundRecorded=true;
    const diagnose=()=>completionDiagnostics(this.params,req.outputTokenReserve,state,rounds,toolBatches,executedCalls,ctx.usage);
    const roundUsages:NormalizedUsage[]=[];
    const maintenanceRounds:MaintenanceRoundDiagnostic[]=[];

    try {
      for (;;) {
        const body = this.buildBody(req, true, { messages, tools: toolsField });
        if (responseLimit===MAX_TOOL_ROUNDS && toolBatches >= MAX_TOOL_ROUNDS - 1 && toolsField) body.tool_choice = 'none';
        let res: Response;
        try {
          res = await this.postWithRetry(body, controller);
        } catch (err) {
          ctx.mark('error');
          // 连接阶段失败（流未建立 / re-POST 失败）→ 归一化 StreamResult，生命周期补齐 generation.error。
          if (ctx.abortRequested) {
            return { status: 'aborted', messageIds: [...ctx.messageIds], usage: ctx.usage, error: null };
          }
          return { status: 'error', messageIds: [...ctx.messageIds], usage: ctx.usage, error: this.connectErrorEnvelope(err) };
        }
        if (!res.ok) {
          const apiErr = await this.apiErrorFromResponse(res);
          if (ctx.abortRequested) {
            return { status: 'aborted', messageIds: [...ctx.messageIds], usage: ctx.usage, error: null };
          }
          return {
            status: 'error',
            messageIds: [],
            usage: null,
            error: { code: openRouterStatusToEnvelopeCode(apiErr.status), message: apiErr.message },
          };
        }
        state.usage=undefined;state.finishReason=null;state.streamDone=false;currentRoundRecorded=false;const previousBodyLength=state.content.length;
        const round = await this.readRound(res, ctx, state);
        roundUsages.push(normalizeOpenRouterUsage(state.usage));currentRoundRecorded=true;
        if(req.maintenanceTask){const u=normalizeOpenRouterUsage(state.usage);maintenanceRounds.push({finish_reason:state.finishReason??null,output_tokens:typeof u.outputTokens==='number'?u.outputTokens:null,reasoning_tokens:typeof u.reasoningTokens==='number'?u.reasoningTokens:null,body_characters:Math.max(0,state.content.length-previousBodyLength),tool_call_count:round.toolCalls.length});}
        ctx.usage=sumRoundUsage(roundUsages);
        if (ctx.terminal !== null) break; // 轮中已产出终态（mid-stream error / 读取中断 → abort/error）
        if(ctx.abortRequested||Boolean(deps.signal?.aborted)){await this.emitAborted(ctx);break;}
        rounds += 1;
        const wantsTools = round.shouldCallTools && round.toolCalls.length > 0;
        if(!req.maintenanceTask&&wantsTools&&rounds>=responseLimit){await this.emitError(ctx,'tool_round_limit','工具轮次已达上限，已完成的结果已保留；请明确继续下一步',diagnose());break;}
        if (wantsTools && rounds < responseLimit && !ctx.abortRequested && deps.signal?.aborted !== true) {
          // 纯工具轮（无文本）时 generation.started 尚未发射——先补发，保证 generation.started 先于 tool 事件。
          await this.emitGenerationStarted(ctx);
          const outcome = await runToolRound(round.toolCalls, {
            generationId,
            agentId: req.agentId,
            sink: ctx.sink,
            toolExecutor: deps.toolExecutor,
            signal: deps.signal,
            // 6.5：冻结声明（snapshot.tools）传入，runToolRound 据此填充 tool_kind / mcp_server_id。
            tools: req.tools,
            maintenanceTask: req.maintenanceTask,
          });
          // 工具执行期 signal 取消 → 不 re-POST，产出唯一 generation.aborted（6.1 已同事务 cancelled 行）。
          // 注：await 后信号可能已变为 aborted，TS 对 `deps.signal?.aborted` 已按外层 if 收窄为 false，
          // 用 `Boolean(...)` 重新求值（运行时求值，非收窄语义）。
          if (ctx.abortRequested || Boolean(deps.signal?.aborted) || outcome.aborted) {
            await this.emitAborted(ctx);
            break;
          }
          toolBatches++;executedCalls+=outcome.messages.length/2;
          if(outcome.maintenanceFinished)break; // Actual finish result is durable; no paid acknowledgement POST.
          messages = compactToolboxWire([...messages, ...outcome.messages]);
          continue;
        }
        if(!req.maintenanceTask&&!ctx.abortRequested){
         if(state.finishReason==='network_error')await this.emitError(ctx,'stream_interrupted','模型服务报告网络中断；已有内容已保留',diagnose());
         else if(state.finishReason==='model_context_window_exceeded')await this.emitError(ctx,'context_budget_exceeded','模型服务报告上下文窗口不足；已有记录已保留',diagnose());
         else if(['content_filter','sensitive'].includes(state.finishReason??''))await this.emitError(ctx,'provider_error','模型服务未完成此次回复；已有内容已保留',diagnose());
         else if(['length','max_tokens'].includes(state.finishReason??''))await this.emitError(ctx,'model_output_exhausted','模型输出额度不足，回复未完成；已有内容已保留',diagnose());
         else if(!state.content.trim()&&!executedCalls&&!((req.backgroundReading||req.backgroundWakeup)&&state.finishReason==='stop'))await this.emitError(ctx,'empty_response',state.finishReason==='stop'?'模型正常结束但没有返回正文或工具调用':'模型没有返回可见回复，结束原因未知',diagnose());
        }
        break; // 最终轮（非工具 / 循环上限触达 / abort 已发生）
      }
    } catch (error) {
      if(!currentRoundRecorded){roundUsages.push(normalizeOpenRouterUsage(state.usage));ctx.usage=sumRoundUsage(roundUsages);}
      if (ctx.terminal === null) {
        if (ctx.abortRequested) {
          await this.emitAborted(ctx);
        } else if(error instanceof Error&&error.message.startsWith('context_budget_exceeded:')){
          await this.emitError(ctx,'context_budget_exceeded','模型输入超过本轮预算，请调整上下文窗口或缩小结果；原文件及工具历史仍保留');
        } else if(error instanceof ChatRuntimeError){
          await this.emitError(ctx,mapProviderError(error).code,this.sanitize(error.message),req.maintenanceTask?undefined:diagnose());
        } else {
          await this.emitError(ctx, 'stream_interrupted', this.sanitize('OpenRouter 流读取中断'),req.maintenanceTask?undefined:diagnose());
        }
      }
    } finally {
      this.clearActive(deps.signal, onSignalAbort);
    }

    // 正常完成（最终轮 / 工具轮后最终轮 / 循环上限触达）：单消息累积 + usage（最后成功轮覆盖，6.2 已知限制）。
    if (ctx.terminal === null) {
      if (state.messageId === undefined) {
        state.messageId = await this.emitMessageStart(ctx);
      }
      const messageId = state.messageId;
      await ctx.sink('message.completed', {
        generation_id: ctx.generationId,
        message_id: messageId,
        role: 'assistant',
        content: state.content,
        seq: 1,
      });
      ctx.messageIds.push(messageId);
      ctx.usage = sumRoundUsage(roundUsages);
      await ctx.sink('generation.completed', {
        generation_id: ctx.generationId,
        status: 'completed',
        ...(!req.maintenanceTask?{completion_diagnostics:diagnose()}:{}),
        ...(req.maintenanceTask?{maintenance_diagnostics:{version:1 as const,output_limit:req.outputTokenReserve??null,rounds:maintenanceRounds}}:{}),
        message_ids: [messageId],
        usage: ctx.usage,
        finished_at: new Date().toISOString(),
      });
      ctx.terminal = 'completed';
    }

    const status: 'completed' | 'aborted' | 'error' = ctx.terminal ?? 'error';
    ctx.mark(status);
    return { status, messageIds: [...ctx.messageIds], usage: ctx.usage, error: ctx.error };
  }

  /** 中止运行（幂等，本地取消）：标记当前流 abortRequested + 中断读取；返回当前活动态。 */
  async abort(generationId: string): Promise<RuntimeRunStatus> {
    const ctx = this.activeCtx;
    if (ctx !== null && ctx.generationId === generationId) {
      ctx.abortRequested = true;
      this.abortController?.abort();
      return 'aborted';
    }
    // 无活动流：无法确认当前态（DB terminal CAS 为真源）。防御返回 'error'，不误报。
    return 'error';
  }

  /** 运行级健康状态：配置存在即 ok（不发起网络探测）。 */
  async status(): Promise<RuntimeHealthStatus> {
    return { status: 'ok', service: this.runtimeType };
  }

  /** 运行级 usage 查询：无独立端点；per-generation usage 在 stream/generate 结果中。返回 unavailable（不伪造）。 */
  async usage(): Promise<NormalizedUsage> {
    return { inputTokens: null, outputTokens: null, totalTokens: null, accuracy: 'unavailable' };
  }

  // ── 内部 ─────────────────────────────────────────────────────────

  /** 清理活动流状态（幂等；finally 用）。 */
  private clearActive(signal: AbortSignal | undefined, onSignalAbort: () => void): void {
    if (signal !== undefined) signal.removeEventListener('abort', onSignalAbort);
    this.abortController = null;
    this.activeCtx = null;
  }

  /** 连接阶段失败 → 稳定错误信封（含 401 → provider_unconfigured；连接/超时 → timeout）。 */
  private connectErrorEnvelope(err: unknown): { code: string; message: string } {
    if (err instanceof OpenRouterApiError) {
      return { code: openRouterStatusToEnvelopeCode(err.status), message: this.sanitize(err.message) };
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return { code: 'timeout', message: this.sanitize('连接 OpenRouter 超时或已取消') };
    }
    const mapped = mapProviderError(err);
    return { code: 'timeout', message: this.sanitize(mapped.message) };
  }

  /** 连接阶段失败 → ChatRuntimeError（generate() 抛出；连接/超时 → timeout kind）。 */
  private connectErrorToChatRuntimeError(err: unknown): ChatRuntimeError {
    if (err instanceof OpenRouterApiError) {
      return new ChatRuntimeError(openRouterStatusToKind(err.status), this.sanitize(err.message), { cause: err });
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return new ChatRuntimeError('timeout', this.sanitize('连接 OpenRouter 超时或已取消'), { cause: err });
    }
    return new ChatRuntimeError('timeout', this.sanitize('连接 OpenRouter 失败'), { cause: err });
  }

  private async emitAborted(ctx: StreamContext): Promise<void> {
    ctx.terminal = 'aborted';
    await ctx.sink('generation.aborted', {
      generation_id: ctx.generationId,
      status: 'aborted',
      finished_at: new Date().toISOString(),
    });
  }

  private async emitError(ctx: StreamContext, code: string, message: string,diagnostic?:CompletionDiagnostics): Promise<void> {
    ctx.error = { code, message };
    ctx.terminal = 'error';
    await ctx.sink('generation.error', {
      generation_id: ctx.generationId,
      status: 'failed',
      error: { code, message },
      ...(diagnostic?{completion_diagnostics:diagnostic}:{}),
      ...(ctx.usage?{usage:ctx.usage}:{}),
      finished_at: new Date().toISOString(),
    });
  }

  /** 发射 generation.started（幂等，仅一次；mark running）。工具轮需在 tool 事件前补发。 */
  private async emitGenerationStarted(ctx: StreamContext): Promise<void> {
    ctx.mark('running');
    if (!ctx.startedEmitted) {
      ctx.startedEmitted = true;
      await ctx.sink('generation.started', {
        generation_id: ctx.generationId,
        agent_id: ctx.req.agentId,
        conversation_id: ctx.req.conversationId,
        runtime_type: this.runtimeType,
        provider: this.runtimeType,
        model: ctx.req.model,
        started_at: new Date().toISOString(),
      });
    }
  }

  /** 首个内容增量时发射 message.started（前置 generation.started）；返回本地 canonical message_id。 */
  private async emitMessageStart(ctx: StreamContext): Promise<string> {
    await this.emitGenerationStarted(ctx);
    const mid = ulid();
    await ctx.sink('message.started', { generation_id: ctx.generationId, message_id: mid, seq_in_generation: 1 });
    return mid;
  }

  /**
   * 处理一帧 SSE（单轮内）；返回 true 表示提前结束（[DONE] / 已终态 / mid-stream error）。
   * 6.2：累积 `delta.tool_calls` 分片；`finish_reason='tool_calls'` → 标记工具轮（继续读到 [DONE]
   * 释放连接，不在此终态）。
   */
  private async processRoundFrame(
    frame: OpenRouterSseFrame,
    ctx: StreamContext,
    state: StreamState,
    accumulator: ToolCallAccumulator,
    markToolRound: () => void,
  ): Promise<boolean> {
    if (frame.data === OPENROUTER_DONE) {state.streamDone=true;return true;}
    let chunk: OpenRouterChatCompletionChunk;
    try {
      chunk = JSON.parse(frame.data) as OpenRouterChatCompletionChunk;
    } catch {
      throw new OpenRouterApiError(0, 'OpenRouter SSE 帧不是合法 JSON');
    }
    // Review B：mid-stream Provider error——流已建立后错误以普通 data: JSON 返回（chunk.error 显式存在）。
    // 一旦收到 → 立即终态 error；已产出 delta 保留（经 sink 已持久化）；不重试；后续 [DONE] 不得完成。
    if (chunk.error != null) {
      const code = this.midStreamErrorCode(chunk.error);
      const message = this.sanitize(midStreamErrorText(chunk.error) ?? 'OpenRouter 流中 Provider 错误');
      await this.emitError(ctx, code, message);
      return true;
    }
    const choice = chunk.choices?.[0];
    if(typeof choice?.finish_reason==='string')state.finishReason=['stop','length','tool_calls','content_filter','error','max_tokens','sensitive','model_context_window_exceeded','network_error'].includes(choice.finish_reason)?choice.finish_reason:'unknown';
    const publicReasoning = (choice?.delta as { reasoning_content?: unknown; reasoning?: unknown } | undefined);
    const reasoning = publicReasoning?.reasoning_content ?? publicReasoning?.reasoning;
    if (typeof reasoning === 'string' && reasoning !== '') {
      state.reasoningCharacters=(state.reasoningCharacters??0)+reasoning.length;
      if (state.messageId === undefined) state.messageId = await this.emitMessageStart(ctx);
      for(let offset=0;offset<(ctx.req.maintenanceTask?Math.min(32768,reasoning.length):reasoning.length);offset+=32768)await ctx.sink('reasoning.delta', { generation_id: ctx.generationId, message_id: state.messageId, delta: reasoning.slice(offset,offset+32768) });
    }
    const deltaContent = choice?.delta?.content;
    if (typeof deltaContent === 'string' && deltaContent !== '') {
      if (state.messageId === undefined) {
        state.messageId = await this.emitMessageStart(ctx);
      }
      state.content += deltaContent;
      await ctx.sink('text.delta', { generation_id: ctx.generationId, message_id: state.messageId, delta: deltaContent });
    }
    // 6.2：累积流式 delta.tool_calls 分片（OpenAI 兼容；按 index，工具轮结束后执行）。
    const toolCallDeltas = choice?.delta?.tool_calls;
    if (Array.isArray(toolCallDeltas)) {
      for (const tc of toolCallDeltas) {
        if (tc !== null && typeof tc === 'object' && typeof tc.index === 'number') {
          accumulator.push(tc.index, {
            id: tc.id,
            type: tc.type,
            name: tc.function?.name,
            arguments: tc.function?.arguments,
          });
        }
      }
    }
    // Review A：cost 位于 usage.cost（非 chunk 顶层）；usage 整块透传供归一化。
    if (chunk.usage !== undefined) state.usage = chunk.usage;
    if(!ctx.req.maintenanceTask&&['network_error','model_context_window_exceeded','content_filter','sensitive','max_tokens'].includes(String(choice?.finish_reason)))return true;
    // 6.2：finish_reason='tool_calls' → 本轮以工具调用结束（标记；继续读到 [DONE] 释放连接）。
    if (choice?.finish_reason === 'tool_calls') {
      markToolRound();
      return false;
    }
    // 无 error 对象但 finish_reason='error'（防御）：视为 Provider 流错误。
    if (choice?.finish_reason === 'error' && ctx.terminal === null) {
      await this.emitError(ctx, 'provider_error', this.sanitize('OpenRouter 流以 finish_reason=error 结束'));
      return true;
    }
    return false;
  }

  /**
   * mid-stream chunk.error → 稳定 code（Review B）：
   * - error.code 为数值（HTTP 状态）→ 按 openRouterStatusToEnvelopeCode 映射（429 → rate_limit 等）；
   * - 否则按 error.metadata.error_type 稳定分类（OpenRouter 当前稳定 error_type；不穷举）；
   * - 兜底 provider_error。
   */
  private midStreamErrorCode(errorObj: unknown): string {
    const e = errorObj as { code?: unknown; metadata?: { error_type?: unknown } };
    if (typeof e.code === 'number' && Number.isFinite(e.code) && e.code > 0) {
      return openRouterStatusToEnvelopeCode(e.code);
    }
    const errorType = typeof e.metadata?.error_type === 'string' ? e.metadata.error_type : '';
    switch (errorType) {
      case 'rate_limit_exceeded':
      case 'insufficient_quota':
        return 'rate_limit';
      case 'invalid_api_key':
        return 'provider_unconfigured';
      default:
        return 'provider_error';
    }
  }

  /**
   * 读取单轮 SSE 响应体至轮界（[DONE] / mid-stream error / 已终态），累积文本（经 sink 发 text.delta）
   * 与 tool_calls 分片。**不做终态合成**（message.completed / generation.completed 由 stream() 在循环后统一处理，
   * 以支持跨轮单消息累积）。返回本轮是否以工具调用结束 + 完整工具调用列表。
   */
  private async readRound(res: Response, ctx: StreamContext, state: StreamState): Promise<OpenRouterRoundResult> {
    const body = res.body;
    if (body === null) {
      throw new OpenRouterApiError(0, 'OpenRouter 流式响应无 body');
    }
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parser = new OpenRouterSseParser();
    const accumulator = new ToolCallAccumulator();
    let shouldCallTools = false;

    const consume = async (frame: OpenRouterSseFrame): Promise<boolean> => {
      if (ctx.terminal !== null) return true;
      return this.processRoundFrame(frame, ctx, state, accumulator, () => {
        shouldCallTools = true;
      });
    };

    let done = false;
    for (;;) {
      const { done: readerDone, value } = await reader.read();
      if (readerDone) break;
      for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
        if (await consume(frame)) {
          done = true;
          break;
        }
      }
      if (done) break;
    }
    if (!done) {
      for (const frame of parser.finish()) {
        if (await consume(frame)) break;
      }
    }
    if(ctx.terminal===null&&!state.streamDone&&!state.finishReason)throw new ChatRuntimeError('stream_interrupted','Provider stream ended without a completion marker');
    return { shouldCallTools, toolCalls: accumulator.complete() };
  }

  /** 文本脱敏：剥离 API Key 明文 + 常见密钥形态 + stack。 */
  private sanitize(text: string): string {
    return sanitizeOpenRouterText(this.apiKey, text);
  }
}
