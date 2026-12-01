import { ccMessageImages, validateCcImages } from '../cc-worker/input.js';
import { ulid } from '../types/ulid.js';
import { ExternalRuntimeError, type RuntimeErrorKind } from './errors.js';
import type {
  ExternalAbortResponse,
  ExternalDoneEvent,
  ExternalErrorEvent,
  ExternalGenerateRequest,
  ExternalGenerateResponse,
  ExternalInputMessage,
  ExternalMessageCompletedEvent,
  ExternalMessageStartedEvent,
  ExternalQuota,
  ExternalRunStatus,
  ExternalRuntimeStatus,
  ExternalStartedEvent,
  ExternalTextDeltaEvent,
  ExternalToolCallEvent,
  ExternalToolResultRequest,
  ExternalUsage,
} from './protocol.js';
import { SseStreamParser, type ParsedSseFrame } from './sse-parser.js';
import { messageTextContent } from './types.js';
import { renderTimedModelContent } from '../context/message-time.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedGenerateResult,
  NormalizedQuota,
  NormalizedToolResult,
  NormalizedUsage,
  RuntimeRunStatus,
  StreamResult,
  ToolExecutor,
} from './types.js';

/**
 * 4.9 ExternalRuntimeAdapter（施工提示词 §九）：Yanlan Backend 的协议客户端。
 *
 * 职责：
 * - 调 External Runtime Protocol（HTTP / streaming）
 * - 输入转换（ContextAssembler 产出的完整 Model Context → wire `messages[]`）
 * - Runtime event → 9 个规范化 ChatEvent（src/events/types.ts 单一事件结构）
 * - local ↔ external ID 映射（本地 canonical ID 属 Backend；external id 只作 mapping）
 * - tool request ↔ Backend Tool executor 桥接（§七）
 * - abort / status / usage / quota
 * - Runtime error 规范化（§十六 五类）
 *
 * 不负责：ContextAssembler / Trigger 选择 / Message DB 正式持久化 / Generation 编排 /
 * Repository 组合 / SSE route / Idempotency / Provider 选择。
 */

export interface ExternalRuntimeAdapterOptions {
  /** 服务根地址（协议前缀 `/v1` 由 adapter 拼接）；兼容含/不含 `/v1` 两种写法。 */
  baseUrl: string;
  /** 服务间 Bearer token（4.9 为 fake；生产经 SecretStore 解析，5/6 关）。 */
  serviceToken: string;
  serviceId?: string;
  /** 非流请求超时（ms），默认 10000。 */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** 五态变化回调（status 测试）。 */
  onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;
  /** Service-internal lifecycle metadata hook. Never forwarded to the browser event sink. */
  onControl?: (event: ExternalRuntimeControlEvent) => void | Promise<void>;
}

export type ExternalRuntimeControlEvent =
  | {type:'context.usage-unavailable';generationId:string}
  | {type:'context.usage';generationId:string;inputTokens:number;outputTokens:number}
  | {type:'context.compacted';generationId:string}
  | { type: 'session.captured'; generationId: string; sessionId: string; processId?: string }
  | { type: 'terminal'; generationId: string; status: 'completed' | 'failed' | 'aborted'; errorCode?: string; internalErrorCode?: string };

/** 流上下文（一次 stream() 调用的可变状态；abort() 经 activeCtx 标记）。 */
interface StreamContext {
  generationId: string;
  req: NormalizedGenerateRequest;
  sink: AdapterEventSink;
  toolExecutor?: ToolExecutor;
  /** external_message_id → 本地 canonical message_id。 */
  messageMap: Map<string, string>;
  /** external_tool_call_id → 本地 canonical tool_call_id。 */
  toolCallMap: Map<string, string>;
  observedCompleted:Set<string>;
  messageIds: string[];
  usage: NormalizedUsage | null;
  error: { code: string; message: string } | null;
  internalErrorCode?: string;
  terminal: 'completed' | 'aborted' | 'error' | null;
  startedEmitted: boolean;
  abortRequested: boolean;
  mark: (status: RuntimeRunStatus) => void;
}

const RUNTIME_KNOWN_CODES: ReadonlySet<string> = new Set([
  'provider_error',
  'provider_overloaded',
  'timeout',
  'stream_interrupted',
  'mcp_error',
  'tool_error',
  'search_error',
  'external_runtime_error',
  'rate_limit',
]);

function normalizeRuntimeCode(code: string | undefined): string {
  return code !== undefined && RUNTIME_KNOWN_CODES.has(code) ? code : 'external_runtime_error';
}

function normalizeUsage(u: ExternalUsage | undefined): NormalizedUsage {
  if (u === undefined) {
    return { accuracy: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null };
  }
  const accuracy = u.accuracy === 'official' || u.accuracy === 'estimated' ? u.accuracy : 'unavailable';
  return {
    inputTokens: u.input_tokens ?? null,
    outputTokens: u.output_tokens ?? null,
    cacheReadTokens: typeof u.cache_read_tokens === "number" && Number.isSafeInteger(u.cache_read_tokens) && u.cache_read_tokens >= 0 ? u.cache_read_tokens : null,
    totalTokens: u.total_tokens ?? null,
    accuracy,
    derivedFields: u.derived_fields ?? [],
    estimatedFields: u.estimated_fields ?? [],
    costAmount: u.cost_amount ?? null,
    currency: u.currency ?? null,
  };
}

function normalizeQuota(q: ExternalQuota): NormalizedQuota {
  if (q.supported === true) {
    return {
      supported: true,
      ...(q.available === undefined ? {} : { available: q.available }),
      ...(q.remaining === undefined ? {} : { remaining: q.remaining ?? null }),
      ...(q.limit === undefined ? {} : { limit: q.limit ?? null }),
      ...(q.reset_at === undefined ? {} : { resetAt: q.reset_at ?? null }),
      ...(q.windows === undefined ? {} : { windows: q.windows }),
      stale: q.stale ?? false,
      observedAt: q.observedAt ?? q.observed_at,
      source: q.source,
    };
  }
  return {
    supported: false, reason: q.reason, stale: q.stale ?? false,
    observedAt: q.observedAt ?? q.observed_at, source: q.source,
  };
}

function normalizeRunStatus(s: string): RuntimeRunStatus {
  return s === 'pending' || s === 'running' || s === 'completed' || s === 'aborted' || s === 'error' ? s : 'error';
}

function toExternalRequest(req: NormalizedGenerateRequest, stream: boolean, localWorker: boolean): ExternalGenerateRequest {
  const nativeCc = req.params?.adapter === 'claude-code';
  const ccMode = (req.params?.cc_session as { mode?: string } | undefined)?.mode;
  const hasNativeSession = nativeCc && (ccMode === 'resume' || ccMode === 'fork');
  const appendToSession = localWorker && hasNativeSession;
  // The Claude Worker only consumes triggers on resume/fork. Keep the full frozen snapshot in the backend.
  const selected = appendToSession ? req.messages.filter(message => message.isTrigger === true) : req.messages;
  const messages: ExternalInputMessage[] = selected.flatMap((m) => [{
    role: m.role,
    // Text derivatives remain text; only the trusted Claude adapter receives native images.
    content: renderTimedModelContent(messageTextContent(m), m.timeContext),
    ...(nativeCc && (!hasNativeSession || m.isTrigger === true) ? { images: ccMessageImages(m) } : {}),
    message_id: m.messageId,
    is_trigger: m.isTrigger,
  } as ExternalInputMessage,...(appendToSession ? [] : m.historyAfter ?? []).map((piece,index)=>({
    role:piece.role,content:piece.role==='tool'?JSON.stringify({historical:true,tool_call_id:piece.toolCallId,result:piece.content}):JSON.stringify({historical:true,content:piece.content??'',tool_calls:piece.toolCalls}),
    message_id:m.messageId+':history:'+index,is_trigger:false,
  } as ExternalInputMessage))]);
  for(const [index,piece] of (appendToSession ? [] : req.toolContext ?? []).entries())messages.push({role:piece.role,content:JSON.stringify(piece),message_id:'retry-tool:'+index,is_trigger:false});
  if (nativeCc) validateCcImages(messages.flatMap(message => message.images ?? []));
  return {
    request_id: req.requestId ?? ulid(),
    generation_id: req.generationId,
    conversation_id: req.conversationId,
    agent_id: req.agentId,
    model: req.model,
    system_prompt: req.systemPrompt,
    messages,
    tools: req.tools?.map(tool=>{const wire={...tool};delete wire.skill_catalog;delete wire.toolbox_catalog;return wire;}),
    params: req.params,
    stream,
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export class ExternalRuntimeAdapter {
  private readonly baseUrl: string;
  private readonly serviceToken: string;
  private readonly serviceId?: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly onRunStatusChange?: (generationId: string, status: RuntimeRunStatus) => void;
  private readonly onControl?: (event: ExternalRuntimeControlEvent) => void | Promise<void>;

  /** 当前活动流的 abort 控制器（abort() 可中断流式读取）。 */
  private abortController: AbortController | null = null;
  /** 当前活动流上下文（abort() 标记 abortRequested）。 */
  private activeCtx: StreamContext | null = null;

  constructor(options: ExternalRuntimeAdapterOptions) {
    // 兼容 `http://host:port/v1`（Mock baseUrl）与 `http://host:port` 两种写法；端点路径固定 `/v1/...`
    this.baseUrl = options.baseUrl.replace(/\/$/, '').replace(/\/v1$/, '');
    this.serviceToken = options.serviceToken;
    this.serviceId = options.serviceId;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.onRunStatusChange = options.onRunStatusChange;
    this.onControl = options.onControl;
  }

  private headers(requestId?: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.serviceToken}`,
      ...(this.serviceId !== undefined ? { 'X-Service-Id': this.serviceId } : {}),
      ...(requestId !== undefined ? { 'X-Request-Id': requestId } : {}),
      ...extra,
    };
  }

  /** 通用请求（非流）：带超时；连接失败归一化为 runtime_unavailable / runtime_timeout。 */
  private async fetchWithTimeout(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });
    } catch (err) {
      if (isAbortError(err)) {
        throw new ExternalRuntimeError('runtime_timeout', `external runtime request timed out after ${timeoutMs}ms (${path})`, {
          cause: err,
        });
      }
      throw new ExternalRuntimeError('runtime_unavailable', `cannot reach external runtime at ${this.baseUrl}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 打开流式 generate 连接：连接阶段超时；成功后进入长读。 */
  private async openStream(path: string, body: ExternalGenerateRequest): Promise<Response> {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const timer = setTimeout(() => this.abortController?.abort(), this.requestTimeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.headers(body.request_id),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (isAbortError(err)) {
        throw new ExternalRuntimeError('runtime_timeout', `external runtime stream connect timed out (${path})`, { cause: err });
      }
      throw new ExternalRuntimeError('runtime_unavailable', `cannot reach external runtime at ${this.baseUrl}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 逐事件读取 SSE 响应体；`handle` 返回 true 表示提前结束。 */
  private async readSseStream(res: Response, handle: (e: ParsedSseFrame) => Promise<boolean>): Promise<void> {
    const body = res.body;
    if (body === null) {
      throw new ExternalRuntimeError('invalid_runtime_response', 'streaming response has no body');
    }
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const parser = new SseStreamParser();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const e of parser.push(decoder.decode(value, { stream: true }))) {
          if (await handle(e)) return;
        }
      }
      for (const e of parser.finish()) {
        if (await handle(e)) return;
      }
    } catch (err) {
      if (err instanceof ExternalRuntimeError) throw err;
      if (isAbortError(err)) {
        throw new ExternalRuntimeError('runtime_aborted', 'stream aborted', { cause: err });
      }
      throw err;
    }
  }

  /** 非 2xx 响应 → 归一化 ExternalRuntimeError（读错误体 + 脱敏）。 */
  private async normalizeHttpError(res: Response, endpoint: string): Promise<ExternalRuntimeError> {
    let raw = '';
    try {
      raw = await res.text();
    } catch {
      /* ignore */
    }
    let parsed: { error?: { code?: string; message?: string } } | null = null;
    try {
      parsed = JSON.parse(raw) as { error?: { code?: string; message?: string } };
    } catch {
      /* not json */
    }
    const code = normalizeRuntimeCode(parsed?.error?.code);
    const message = this.sanitize(parsed?.error?.message ?? `external runtime ${endpoint} failed with HTTP ${res.status}`);
    const kind: RuntimeErrorKind = code === 'provider_overloaded' ? 'runtime_overloaded'
      : res.status === 504 || code === 'timeout' ? 'runtime_timeout' : 'runtime_error';
    return new ExternalRuntimeError(kind, message, {
      technicalDetails: { http_status: res.status, endpoint },
    });
  }

  // ── 公共 API ───────────────────────────────────────────────────────────

  /** GET /v1/status：运行级状态（ok / degraded / error）。 */
  async status(): Promise<ExternalRuntimeStatus> {
    const resp = await this.fetchWithTimeout('/v1/status', { method: 'GET', headers: this.headers() }, this.requestTimeoutMs);
    if (!resp.ok) throw await this.normalizeHttpError(resp, 'status');
    return (await resp.json()) as ExternalRuntimeStatus;
  }

  /** GET /v1/status?generation_id=：单运行五态。 */
  async runStatus(generationId: string): Promise<RuntimeRunStatus> {
    const resp = await this.fetchWithTimeout(
      `/v1/status?generation_id=${encodeURIComponent(generationId)}`,
      { method: 'GET', headers: this.headers() },
      this.requestTimeoutMs,
    );
    if (!resp.ok) {
      if (resp.status === 404) {
        throw new ExternalRuntimeError('runtime_error', `generation ${generationId} not found on external runtime`);
      }
      throw await this.normalizeHttpError(resp, 'status');
    }
    const data = (await resp.json()) as ExternalRunStatus;
    return normalizeRunStatus(data.status);
  }

  /** GET /v1/usage：provider/runtime 原始 usage（accuracy 标记来源）。 */
  async usage(): Promise<NormalizedUsage> {
    const resp = await this.fetchWithTimeout('/v1/usage', { method: 'GET', headers: this.headers() }, this.requestTimeoutMs);
    if (!resp.ok) throw await this.normalizeHttpError(resp, 'usage');
    const data = (await resp.json()) as { usage?: ExternalUsage };
    return normalizeUsage(data.usage);
  }

  /** GET /v1/quota（预留）：supported 或明确 unsupported（unsupported 不判失败）。 */
  async quota(): Promise<NormalizedQuota> {
    const resp = await this.fetchWithTimeout('/v1/quota', { method: 'GET', headers: this.headers() }, this.requestTimeoutMs);
    if (!resp.ok) throw await this.normalizeHttpError(resp, 'quota');
    const data = (await resp.json()) as ExternalQuota;
    return normalizeQuota(data);
  }

  /** `stream:false` generate：返回归一化结果；可选经 sink 映射为完整 9 事件序列。 */
  async generate(req: NormalizedGenerateRequest, deps?: { sink?: AdapterEventSink }): Promise<NormalizedGenerateResult> {
    const wire = toExternalRequest(req, false, this.baseUrl.startsWith('http+unix://'));
    const resp = await this.fetchWithTimeout(
      '/v1/generate',
      { method: 'POST', headers: this.headers(req.requestId), body: JSON.stringify(wire) },
      this.requestTimeoutMs,
    );
    if (!resp.ok) throw await this.normalizeHttpError(resp, 'generate');

    const ct = resp.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) {
      throw new ExternalRuntimeError('invalid_runtime_response', 'generate response is not JSON');
    }
    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      throw new ExternalRuntimeError('invalid_runtime_response', 'generate response body is not valid JSON');
    }
    const parsed = data as Partial<ExternalGenerateResponse>;
    if (typeof parsed.external_message_id !== 'string' || typeof parsed.content !== 'string' || parsed.status !== 'completed') {
      throw new ExternalRuntimeError('invalid_runtime_response', 'generate response missing required fields');
    }

    const usage = normalizeUsage(parsed.usage);
    // Backend 分配本地 canonical message_id（§8.1：External 只拥有 external_message_id）
    const localMessageId = ulid();

    if (deps?.sink !== undefined) {
      const g = req.generationId;
      await deps.sink('generation.started', {
        generation_id: g,
        agent_id: req.agentId,
        conversation_id: req.conversationId,
        runtime_type: 'external',
        provider: 'external',
        model: req.model,
        started_at: this.now().toISOString(),
      });
      await deps.sink('message.started', { generation_id: g, message_id: localMessageId, seq_in_generation: 1 });
      await deps.sink('text.delta', { generation_id: g, message_id: localMessageId, delta: parsed.content });
      await deps.sink('message.completed', {
        generation_id: g,
        message_id: localMessageId,
        role: 'assistant',
        content: parsed.content,
        seq: 1,
      });
      await deps.sink('generation.completed', {
        generation_id: g,
        status: 'completed',
        message_ids: [localMessageId],
        usage,
        finished_at: this.now().toISOString(),
      });
    }

    return {
      status: 'completed',
      externalMessageId: parsed.external_message_id,
      messageId: localMessageId,
      content: parsed.content,
      usage,
    };
  }

  /**
   * 本地取消（不经远程 POST /abort）：标记 activeCtx.abortRequested + 中断本地读取。
   * 供 5.5 Review generation-scoped cancellation 使用——executor 传入的外部 signal 触发时
   * 行为与 `abort()` 的本地部分一致（流侧读到中断 → 产出唯一 `generation.aborted`）。
   */
  private cancelLocal(): void {
    if (this.activeCtx !== null) this.activeCtx.abortRequested = true;
    this.abortController?.abort();
  }

  /** POST /v1/abort（幂等）：中止运行，返回当前五态。 */
  async abort(generationId: string): Promise<RuntimeRunStatus> {
    const resp = await this.fetchWithTimeout(
      '/v1/abort',
      { method: 'POST', headers: this.headers(), body: JSON.stringify({ generation_id: generationId }) },
      this.requestTimeoutMs,
    );
    if (!resp.ok) {
      if (resp.status === 404) {
        throw new ExternalRuntimeError('runtime_error', `generation ${generationId} not found on external runtime`);
      }
      throw await this.normalizeHttpError(resp, 'abort');
    }
    const data = (await resp.json()) as ExternalAbortResponse;
    const status = normalizeRunStatus(data.status);
    if (this.activeCtx !== null && this.activeCtx.generationId === generationId) {
      this.activeCtx.abortRequested = true;
    }
    if (status === 'pending' || status === 'running' || status === 'aborted') {
      // 流侧未完成：中断本地读取，保证不出现双终态（§十二）
      this.abortController?.abort();
    }
    return status;
  }

  /**
   * 流式 generate：规范化 External SSE → 9 个 ChatEvent（经 sink），
   * tool.call → Backend Tool executor → POST /v1/tool-results → 继续生成。
   * 返回归一化运行结果（completed / aborted / error，终态唯一）。
   * 连接阶段失败（unreachable / timeout / 非 2xx）→ 抛 ExternalRuntimeError（无事件，流未建立）。
   */
  async stream(
    req: NormalizedGenerateRequest,
    deps: { sink: AdapterEventSink; toolExecutor?: ToolExecutor; signal?: AbortSignal },
  ): Promise<StreamResult> {
    const generationId = req.generationId;
    const ctx: StreamContext = {
      generationId,
      req,
      sink: deps.sink,
      toolExecutor: deps.toolExecutor,
      messageMap: new Map(),
      toolCallMap: new Map(),
      observedCompleted:new Set(),
      messageIds: [],
      usage: null,
      error: null,
      terminal: null,
      startedEmitted: false,
      abortRequested: false,
      mark: (s) => this.onRunStatusChange?.(generationId, s),
    };
    ctx.mark('pending');

    // 5.5 Review：消费 generation-scoped 本地取消 signal。
    // - signal 在进入时已 aborted（abort CAS 赢于真正 outbound 之前）→ **不得创建新运行**，直接 aborted；
    // - 流中 signal aborted → cancelLocal（标记 abortRequested + 中断本地读取 → 唯一 generation.aborted）。
    const onSignalAbort = (): void => this.cancelLocal();
    if (deps.signal !== undefined) {
      if (deps.signal.aborted) {
        await this.onControl?.({ type: 'terminal', generationId, status: 'aborted' });
        return { status: 'aborted', messageIds: [], usage: null, error: null };
      }
      deps.signal.addEventListener('abort', onSignalAbort, { once: true });
    }
    this.activeCtx = ctx;

    let res: Response;
    try {
      res = await this.openStream('/v1/generate', toExternalRequest(req, true, this.baseUrl.startsWith('http+unix://')));
    } catch (err) {
      ctx.mark('error');
      await this.onControl?.({
        type: 'terminal', generationId, status: 'failed',
        errorCode: err instanceof ExternalRuntimeError ? err.code : 'runtime_unavailable',
      });
      if (deps.signal !== undefined) deps.signal.removeEventListener('abort', onSignalAbort);
      this.activeCtx = null;
      throw err; // 流未建立（runtime_unavailable / runtime_timeout）→ 抛规范化错误
    }

    try {
      if (!res.ok) throw await this.normalizeHttpError(res, 'generate');
      await this.readSseStream(res, async (e) => {
        if (ctx.terminal !== null) return true;
        try {
          await this.handleStreamEvent(e, ctx);
        } catch (err) {
          if (err instanceof ExternalRuntimeError && ctx.terminal === null) {
            // malformed 事件 / tool 回传失败等 → generation.error（无 Secret）
            await this.emitGenerationError(ctx, err.code, this.sanitize(err.message));
          } else {
            throw err;
          }
        }
        if (ctx.terminal !== null) {
          this.abortController?.abort();
          return true;
        }
        return false;
      });
    } catch (err) {
      if (ctx.terminal === null) {
        if (ctx.abortRequested) {
          await this.emitGenerationAborted(ctx);
        } else if (err instanceof ExternalRuntimeError) {
          await this.emitGenerationError(ctx, err.code, this.sanitize(err.message));
        } else {
          await this.emitGenerationError(ctx, 'stream_interrupted', 'stream interrupted');
        }
      }
    } finally {
      if (deps.signal !== undefined) deps.signal.removeEventListener('abort', onSignalAbort);
      this.abortController = null;
      this.activeCtx = null;
    }

    // EOF 无终态（正常关闭但缺 done/aborted/error）→ 防御性合成
    if (ctx.terminal === null) {
      if (ctx.abortRequested) {
        await this.emitGenerationAborted(ctx);
      } else {
        await this.emitGenerationError(ctx, 'stream_interrupted', 'stream ended without terminal event');
      }
    }

    const terminalStatus: 'completed' | 'aborted' | 'error' = ctx.terminal ?? 'error';
    ctx.mark(terminalStatus);
    await this.onControl?.({
      type: 'terminal', generationId,
      status: terminalStatus === 'error' ? 'failed' : terminalStatus,
      ...(terminalStatus === 'error' && ctx.error?.code !== undefined ? { errorCode: ctx.error.code } : {}),
      ...(terminalStatus === 'error' && ctx.internalErrorCode !== undefined ? { internalErrorCode: ctx.internalErrorCode } : {}),
    });
    return { status: terminalStatus, messageIds: [...ctx.messageIds], usage: ctx.usage, error: ctx.error };
  }

  // ── 事件规范化 ─────────────────────────────────────────────────────────

  private async emitGenerationAborted(ctx: StreamContext): Promise<void> {
    ctx.terminal = 'aborted';
    await ctx.sink('generation.aborted', { generation_id: ctx.generationId, status: 'aborted', finished_at: this.now().toISOString() });
  }

  private async emitGenerationError(ctx: StreamContext, code: string, message: string): Promise<void> {
    ctx.error = { code, message };
    ctx.terminal = 'error';
    await ctx.sink('generation.error', {
      generation_id: ctx.generationId,
      status: 'failed',
      error: { code, message },
      finished_at: this.now().toISOString(),
    });
  }

  /** external_message_id → 本地 canonical message_id（首次见到时分配）。 */
  private mapMessage(externalId: string, ctx: StreamContext): string {
    const existing = ctx.messageMap.get(externalId);
    if (existing !== undefined) return existing;
    const local = ulid();
    ctx.messageMap.set(externalId, local);
    return local;
  }

  private async handleStreamEvent(e: ParsedSseFrame, ctx: StreamContext): Promise<void> {
    let data: unknown;
    try {
      data = e.data === '' ? {} : JSON.parse(e.data);
    } catch {
      throw new ExternalRuntimeError('invalid_runtime_response', `external event "${e.event}" has invalid JSON payload`);
    }
    const g = ctx.generationId;
    switch (e.event as string) {
      case 'started': {
        if (ctx.startedEmitted) break;
        ctx.startedEmitted = true;
        const d = data as Partial<ExternalStartedEvent>;
        if (typeof d.cc_session_id === 'string' && this.onControl !== undefined) {
          await this.onControl({
            type: 'session.captured', generationId: g, sessionId: d.cc_session_id,
            ...(typeof d.process_id === 'string' ? { processId: d.process_id } : {}),
          });
        }
        ctx.mark('running');
        await ctx.sink('generation.started', {
          generation_id: g,
          agent_id: ctx.req.agentId,
          conversation_id: ctx.req.conversationId,
          runtime_type: 'external',
          provider: d.provider ?? 'external',
          model: ctx.req.model,
          started_at: this.now().toISOString(),
        });
        break;
      }
      case 'message.started': {
        const d = data as Partial<ExternalMessageStartedEvent>;
        if (typeof d.external_message_id !== 'string') {
          throw new ExternalRuntimeError('invalid_runtime_response', 'message.started missing external_message_id');
        }
        const local = this.mapMessage(d.external_message_id, ctx);
        await ctx.sink('message.started', {
          generation_id: g,
          message_id: local,
          seq_in_generation: d.seq_in_generation ?? ctx.messageIds.length + 1,
        });
        break;
      }
      case 'reasoning.delta': {
        const d = data as { external_message_id?: unknown; delta?: unknown };
        if (typeof d.external_message_id !== 'string' || typeof d.delta !== 'string') throw new ExternalRuntimeError('invalid_runtime_response', 'invalid public reasoning event');
        const local = this.mapMessage(d.external_message_id, ctx);
        await ctx.sink('reasoning.delta', { generation_id: g, message_id: local, delta: d.delta.slice(0, 32768) });
        break;
      }
      case 'text.delta': {
        const d = data as Partial<ExternalTextDeltaEvent>;
        if (typeof d.external_message_id !== 'string' || typeof d.delta !== 'string') {
          throw new ExternalRuntimeError('invalid_runtime_response', 'text.delta missing external_message_id or delta');
        }
        const local = this.mapMessage(d.external_message_id, ctx);
        await ctx.sink('text.delta', { generation_id: g, message_id: local, delta: d.delta });
        break;
      }
      case 'message.completed': {
        const d = data as Partial<ExternalMessageCompletedEvent>;
        if (typeof d.external_message_id !== 'string' || typeof d.content !== 'string') {
          throw new ExternalRuntimeError('invalid_runtime_response', 'message.completed missing external_message_id or content');
        }
        const local = this.mapMessage(d.external_message_id, ctx);
        if (!ctx.messageIds.includes(local)) ctx.messageIds.push(local);
        await ctx.sink('message.completed', {
          generation_id: g,
          message_id: local,
          role: 'assistant',
          content: d.content,
          seq: d.seq ?? ctx.messageIds.length,
        });
        break;
      }
      case 'context.compacted': {
        await this.onControl?.({type:'context.compacted',generationId:g});break;
      }
      case 'context.usage': {
        const d=data as Record<string,unknown>;
        if(d.source==='unavailable')await this.onControl?.({type:'context.usage-unavailable',generationId:g});
        if(d.source==='claude-message-usage'&&Number.isSafeInteger(d.input_tokens)&&Number(d.input_tokens)>0&&Number.isSafeInteger(d.output_tokens)&&Number(d.output_tokens)>=0&&Number.isSafeInteger(Number(d.input_tokens)+Number(d.output_tokens)))await this.onControl?.({type:'context.usage',generationId:g,inputTokens:Number(d.input_tokens),outputTokens:Number(d.output_tokens)});
        break;
      }
      case 'tool.observed': {
        // Native CLI has ALREADY executed these. Persist observations, never call the executor.
        const d=data as Record<string,unknown>,externalId=d.external_tool_call_id;
        if(typeof externalId!=='string')break;
        if(d.phase==='started'&&typeof d.tool_name==='string'&&!ctx.toolCallMap.has(externalId)){
          const id=ulid();ctx.toolCallMap.set(externalId,id);
          await ctx.sink('tool.started',{generation_id:g,tool_call_id:id,tool_name:d.tool_name,tool_kind:'external',arguments:d.arguments,idempotency_key:'cli-observed:'+externalId});
        }else if(d.phase==='completed'&&ctx.toolCallMap.has(externalId)&&!ctx.observedCompleted.has(externalId)){
          ctx.observedCompleted.add(externalId);
          await ctx.sink('tool.completed',{generation_id:g,tool_call_id:ctx.toolCallMap.get(externalId)!,tool_name:typeof d.tool_name==='string'?d.tool_name:'native_cli_tool',status:d.is_error===true?'failed':'completed',...(d.is_error===true?{error:d.result}:{result:d.result})});
        }break;
      }
      case 'tool.call': {
        const d = data as Partial<ExternalToolCallEvent>;
        if (typeof d.external_tool_call_id !== 'string' || typeof d.tool_name !== 'string') {
          throw new ExternalRuntimeError('invalid_runtime_response', 'tool.call missing external_tool_call_id or tool_name');
        }
        await this.handleToolCall({ externalToolCallId: d.external_tool_call_id, toolName: d.tool_name, args: d.arguments }, ctx);
        break;
      }
      case 'done': {
        const d = data as Partial<ExternalDoneEvent>;
        ctx.usage = normalizeUsage(d.usage);
        await ctx.sink('generation.completed', {
          generation_id: g,
          status: 'completed',
          message_ids: [...ctx.messageIds],
          usage: ctx.usage,
          finished_at: this.now().toISOString(),
        });
        ctx.terminal = 'completed';
        break;
      }
      case 'aborted': {
        await this.emitGenerationAborted(ctx);
        break;
      }
      case 'error': {
        const d = data as Partial<ExternalErrorEvent>;
        const code = normalizeRuntimeCode(d.error?.code);
        const message = this.sanitize(d.error?.message ?? 'external runtime error');
        ctx.internalErrorCode = normalizeInternalFailureCode(d.diagnostic?.failure_code);
        await this.emitGenerationError(ctx, code, message);
        break;
      }
      default:
        throw new ExternalRuntimeError('invalid_runtime_response', `unknown external event type: ${e.event}`);
    }
  }

  private async handleToolCall(
    call: { externalToolCallId: string; toolName: string; args?: unknown },
    ctx: StreamContext,
  ): Promise<void> {
    const g = ctx.generationId;
    const localToolCallId = ulid();
    ctx.toolCallMap.set(call.externalToolCallId, localToolCallId);
    const declaration = ctx.req.tools?.find(tool => tool.name === call.toolName);

    await ctx.sink('tool.started', {
      generation_id: g,
      tool_call_id: localToolCallId,
      tool_name: call.toolName,
      arguments: call.args,
      ...(declaration?.tool_kind ? { tool_kind: declaration.tool_kind } : {}),
      ...(declaration?.mcp_server_id ? { mcp_server_id: declaration.mcp_server_id } : {}),
    });

    let result: NormalizedToolResult;
    if (ctx.toolExecutor !== undefined) {
      try {
        result = await ctx.toolExecutor.execute({
          toolCallId: localToolCallId,
          externalToolCallId: call.externalToolCallId,
          toolName: call.toolName,
          arguments: call.args,
          toolKind: declaration?.tool_kind,
          mcpServerId: declaration?.mcp_server_id,
        }, {
          agentId: ctx.req.agentId,
          generationId: g,
          conversationId: ctx.req.conversationId,
          interactive: true,
        });
      } catch {
        result = { status: 'failed', error: { code: 'tool_error', message: 'tool executor threw' } };
      }
    } else {
      result = { status: 'failed', error: { code: 'tool_error', message: 'no tool executor configured' } };
    }

    await ctx.sink('tool.completed', {
      generation_id: g,
      tool_call_id: localToolCallId,
      tool_name: call.toolName,
      status: result.status,
      ...(result.status === 'completed' ? { result: result.result } : { error: result.error }),
    });

    // tool 闭环：POST /v1/tool-results 回传（第三关 §8.4）
    const body: ExternalToolResultRequest = {
      generation_id: g,
      external_tool_call_id: call.externalToolCallId,
      status: result.status,
      ...(result.status === 'completed' ? { result: result.result } : { error: result.error }),
    };
    try {
      const resp = await this.fetchWithTimeout(
        '/v1/tool-results',
        { method: 'POST', headers: this.headers(ctx.req.requestId), body: JSON.stringify(body) },
        this.requestTimeoutMs,
      );
      if (!resp.ok) throw await this.normalizeHttpError(resp, 'tool-results');
    } catch (err) {
      // 无法回传 → 以 generation.error 终态中断（不出现双终态）
      if (ctx.terminal !== null) return;
      const message = err instanceof ExternalRuntimeError ? err.message : 'failed to deliver tool result to external runtime';
      await this.emitGenerationError(ctx, 'external_runtime_error', this.sanitize(message));
      this.abortController?.abort();
    }
  }

  /** 错误文本脱敏：剥离 service token / 常见凭证字段 / stack trace。 */
  private sanitize(text: string): string {
    let out = text;
    if (this.serviceToken !== '') {
      out = out.split(this.serviceToken).join('[REDACTED]');
    }
    out = out.replace(/(authorization\s*:\s*)[^\s,;]+/gi, '$1[REDACTED]');
    out = out.replace(/(bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
    out = out.replace(/(api[_-]?key\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
    out = out.replace(/(password\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
    out = out.replace(/(token\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
    out = out.replace(/(secret\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
    // 不泄漏内部 stack（`at ... file.ts:line` 行整体替换）
    out = out
      .split('\n')
      .map((line) => (/\.(ts|js):\d+/.test(line) && line.includes(' at ') ? '[REDACTED STACK]' : line))
      .join('\n');
    return out;
  }
}

const INTERNAL_FAILURE_CODES: ReadonlySet<string> = new Set([
  'result_error', 'process_exit_nonzero', 'spawn_error', 'protocol_parse_error',
  'invalid_completed_session', 'first_byte_timeout', 'idle_timeout', 'run_timeout',
  'aborted', 'authentication', 'rate_limit', 'upstream_unavailable',
  'mcp_initialization', 'cli_configuration', 'unknown',
]);

function normalizeInternalFailureCode(code: string | undefined): string | undefined {
  return code !== undefined && INTERNAL_FAILURE_CODES.has(code) ? code : undefined;
}
