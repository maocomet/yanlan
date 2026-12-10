import { markFirstPersistedText, markSendDispatch, startSendPhase, timeSendPhase } from '../diagnostics/send-latency.js';
import {artifactAuditArguments} from '../artifacts/tools.js';
import {toolboxHistory} from '../toolbox/core.js';
import{captureDiagnostic,safeDiagnostic}from'../errors/diagnostic.js';
import{safeCompletionDiagnostics}from'../runtime/completion-diagnostics.js';
import{modelToolResult,freezeToolTranscript}from'../context/tool-transcript.js';
import {withMemoryReference} from '../context/memory-reference.js';
import { sql } from 'drizzle-orm';
import { buildPartsFromFrozenLinks } from '../context/index.js';
import type {
  AttachmentMetadataDto,
  ChatEventPayloadMap,
  ChatEventType,
  GenerationAbortedPayload,
  GenerationCompletedPayload,
  GenerationErrorPayload,
  GenerationStartedPayload,
  MessageCompletedPayload,
  MessageStartedPayload,
  TextDeltaPayload,
  ToolCompletedPayload,
  ToolApprovalRequiredPayload,
  ToolStartedPayload,
} from '../events/types.js';
import { isPgForeignKeyViolation } from '../db/pg-errors.js';
import { ACTIVE_GENERATION_STATUSES, type GenerationStatus } from '../repository/generation.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  ToolCallRepository,
  type AttachmentAssetRepository,
  type GenerationAttachmentLinkRepository,
  type GenerationRow,
  type GenerationUsageNew,
  type MessageRow,
} from '../repository/index.js';
import { redactDeep } from '../secret/redact.js';
import { envelopeDefaultsFor } from '../errors/envelope.js';
import { mapProviderError } from '../runtime/errors.js';
import type { ChatRuntime } from '../runtime/interface.js';
import type { RuntimeRegistry } from '../runtime/registry.js';
import type {
  AdapterEventSink,
  NormalizedContentPart,
  NormalizedGenerateRequest,
  NormalizedInputMessage,
  NormalizedToolContextMessage,
  NormalizedUsage,
  StreamResult,
  ToolExecutor,
} from '../runtime/types.js';
import { GenerationEventBus } from '../sse/live-bus.js';
import { DeltaCoalescer } from '../sse/stream-writer.js';
import { summarizeToolResult } from '../tools/summarize.js';
import type { ToolKind } from '../tools/types.js';
import { ulid } from '../types/ulid.js';
import type { TransactionManager } from '../db/db.js';
import type { SecretStore } from '../secret/SecretStore.js';
import { GenerationRunRegistry } from './run-registry.js';
import type { RuntimeSnapshot } from './types.js';
import type { BridgeGenerationRegistry } from '../mcp-bridge/generation-registry.js';

/**
 * 5.4 Generation 生命周期编排（顺序书 §5.4）：pending → running → streaming → 终态。
 *
 * 职责：
 * - 读取已创建 Generation 快照（**不重读当前消息 / 不重读 mutable config**，
 *   用 `generation_message_link` 的 `content_snapshot` + `runtime_snapshot` 冻结值）；
 * - 组装 `NormalizedGenerateRequest`（system_prompt + messages[] 因果顺序）；
 * - 经 RuntimeRegistry（snapshot 感知 factory）解析 runtime → `stream(req, { sink })`；
 * - 状态迁移 + terminal CAS（`casTerminal`）guard：终态只允许一方胜出，不产生双终态；
 * - assistant 消息落库 + output link + `generation_usage` 落库，与对应 `generation_event`
 *   同 DB transaction（原子一致性：事件已发时状态必已落库）；
 * - 启动恢复（orphan Generation）→ failed / stream_interrupted，释放 active 锁，
 *   Trigger 保持未回答，绝不向 Provider 重复发起已开始过的请求。
 */

export interface LifecycleLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  /**
   * 8.1（增量⑤）：pino child logger 绑定——`app.log.child({ generation_id, agent_id,
   * conversation_id })`，使 lifecycle 日志行可按 generation_id 结构化过滤。
   * 缺省（测试 stub / 无 child 的 logger）→ 原 logger 原样使用（父行保留，格式不破坏）。
   */
  child?: (bindings: Record<string, unknown>) => Partial<LifecycleLogger>;
}

export interface GenerationLifecycleDeps {
  voice?:import('../tts/service.js').VoiceService;
  call?:import('../call/service.js').CallService;
  stickers?:import('../stickers/service.js').StickerService;
  beforePrepare?:(generationId:string)=>Promise<void>;
  beforeExecute?:(generationId:string)=>Promise<void>;
  onCompletedInTransaction?:(client:import('../db/db.js').DbClient,generationId:string)=>Promise<void>;
  tx: TransactionManager;
  generationRepo: GenerationRepository;
  linkRepo: GenerationMessageLinkRepository;
  messageRepo: MessageRepository;
  usageRepo: GenerationUsageRepository;
  eventRepo: GenerationEventRepository;
  bus: GenerationEventBus;
  registry: RuntimeRegistry;
  secretStore: SecretStore;
  /**
   * 5.5 Review A/B：generation-scoped run control。executor 在真正 outbound 前注册，
   * abort 经同一实例取消；**必须与 GenerationAbortService 共享同一 registry**。
   */
  runRegistry: GenerationRunRegistry;
  /** Gate 7: mirror boot-recovered terminal state into CC audit/binding tables. */
  onOrphanRecovered?: (generationId: string) => Promise<void>;
  onRunTerminated?: (generationId:string,status:'completed'|'failed'|'aborted',errorCode?:string)=>Promise<void>;
  /**
   * 6.1 ToolCallRepository（tool_call 行生命周期 / retry 工具结果上下文）。
   * 缺省未提供 → tool 事件保持 5.x 透传持久化（不写行）、retry child 不带工具上下文
   * （测试/未装配场景向后兼容）；生产 composition root（app.ts）始终注入。
   */
  toolCallRepo?: ToolCallRepository;
  /**
   * 6.2 统一 ToolExecutor（6-1 桥）：传入 `runtime.stream` 的 `RuntimeStreamDeps.toolExecutor`，
   * 使 OpenRouter / GLM / External Runtime 的工具调用经 Backend 统一 Tool Runtime 执行
   * （tool_call 行生命周期仍归 6.1 sink）。缺省未提供 → runtime 侧按"未装配"处理
   * （工具执行返回 tool_error，fail-closed；5.x 无工具路径零影响）。
   */
  toolExecutor?: ToolExecutor;
  /** Gate 7 R2: active Generation capability registry consumed only by the private Unix-socket MCP Bridge. */
  bridgeRegistry?: BridgeGenerationRegistry;
  /**
   * Gate 4a：`generation_attachment_link`（每 Generation 附件快照）。提供时按冻结
   * `snapshot.content_part` 重建消息附件 parts（历史快照不被当前附件状态/软删悄悄改写，
   * retry 复用同一快照）；未提供 → 纯文本请求（5.x 行为不变）。
   */
  attachmentLinkRepo?: Pick<GenerationAttachmentLinkRepository, 'listByGeneration'>;
  /**
   * Gate 4a：附件资源存在性校验（历史快照与磁盘一致）。提供时执行期校验冻结 parts 引用的
   * attachment_asset 仍存在；资源已物理缺失 → `attachment_integrity_error`（不向上游发请求）。
   * 未提供 → 跳过校验（防御性；FK restrict 下正常路径不会物理缺失）。
   */
  assetRepo?: Pick<AttachmentAssetRepository, 'listByIds'>;
  /**
   * Gate 4b：附件字节 → data URL 解析回调（image/file/audio 出站 wire 映射需要真实字节）。
   * 提供时：执行期把冻结 parts 引用的附件字节临时编码为 data URL，瞬态挂到 part.dataUrl
   * （仅内存请求体，**不落库 / 日志 / SSE**）；字节缺失（磁盘文件丢失）→ `attachment_integrity_error`。
   * 未提供 → image/file/audio part 保持 attachmentId-only（runtime 对无 wire 内容快速失败——不伪造）。
   */
  loadAttachmentDataUrl?: (attachmentId: string) => Promise<string>;
  /** v0.2 Gate 6 §8.4：Generation 产出消息 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: { bump(wall?: string): void };
  log?: Partial<LifecycleLogger>;
}

/** sink 依赖（gen 行 + 组装好的请求 + 事务/仓储/bus）。 */
interface SinkDeps {
  voice?:import('../tts/service.js').VoiceService;
  call?:import('../call/service.js').CallService;
  stickers?:import('../stickers/service.js').StickerService;
  onCompletedInTransaction?:GenerationLifecycleDeps['onCompletedInTransaction'];
  tx: TransactionManager;
  generationRepo: GenerationRepository;
  linkRepo: GenerationMessageLinkRepository;
  messageRepo: MessageRepository;
  usageRepo: GenerationUsageRepository;
  eventRepo: GenerationEventRepository;
  bus: GenerationEventBus;
  gen: GenerationRow;
  request: NormalizedGenerateRequest;
  /** 6.1 tool_call 行生命周期（见 GenerationLifecycleDeps.toolCallRepo）。 */
  toolCallRepo?: ToolCallRepository;
  /** v0.2 Gate 6 §8.4：Generation 产出消息 → sync.updated SSE 失效通知。 */
  syncNotifier?: { bump(wall?: string): void };
  log?: Partial<LifecycleLogger>;
}

/** NormalizedUsage → generation_usage 行（缺值 NULL 不伪造；cost 转文本列）。 */
function usageToRow(u: NormalizedUsage | undefined, generationId: string): GenerationUsageNew | undefined {
  // 防御（6.5 B2 测试暴露的既有潜在 bug）：runtime 可能发 `usage: null`（如 capture/test runtime），
  // 此时跳过 usage 落库，不 crash Generation（"Generation 不异常终止"）。
  if (u == null) return undefined;
  const any = u as unknown as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    generationId,
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    totalTokens: u.totalTokens ?? null,
    reasoningTokens: num(any.reasoningTokens),
    cacheReadTokens: num(any.cacheReadTokens),
    cacheCreationTokens: num(any.cacheCreationTokens),
    costAmount: u.costAmount != null ? String(u.costAmount) : null,
    // 5.8 Review A：currency 缺省存 NULL（Provider 不返回货币时**不伪造 USD**）。
    costCurrency: u.currency ?? null,
    provider: typeof u.provider === 'string' ? u.provider : null,
    credits: typeof u.credits === 'string' ? u.credits : null,
    runtimeElapsedMs: num(u.runtimeElapsedMs),
    contextUsagePercent: num(u.contextUsagePercent),
    usageProvenance:
      typeof u.usageProvenance === 'object' && u.usageProvenance !== null && !Array.isArray(u.usageProvenance)
        ? u.usageProvenance
        : null,
    accuracy: u.accuracy,
    derivedFields: u.derivedFields ?? [],
    estimatedFields: u.estimatedFields ?? [],
    createdAt: new Date(),
  };
}

/** 6.1 retry 工具结果上下文：沿 parent 链回溯的最大深度（防深链过多 DB 读取）。 */
const MAX_TOOL_RETRY_CHAIN = 8;

/** 6.1：从 tool 错误信封（{ code?, message? }）提取稳定错误码（tool_call.error_code 列）。 */
function extractToolErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Gate 4b：content part → 附件资源类别（SSE 附件元数据 `kind` 用；derived_text 按 source）。 */
function partKind(p: NormalizedContentPart): string {
  if (p.type === 'derived_text' && p.source !== 'placeholder') return p.source === 'audio' ? 'audio' : 'pdf';
  const mime = 'mimeType' in p && typeof p.mimeType === 'string' ? p.mimeType : String('metadata' in p ? p.metadata?.original_mime_type || '' : '');
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  return 'file';
}

/**
 * GenerationLifecycleSink：把 runtime 归一化 9 业务 ChatEvent 转为
 * "持久化（generation_event，先 INSERT 再 emit）+ 业务状态落库 + bus 广播"。
 * - 关键状态（message + output link；usage + terminal CAS）与对应 `generation_event`
 *   在同一 DB transaction 内完成，commit 后才 publish（无"事件已发、状态未落库"窗口）；
 * - `text.delta` 走 DeltaCoalescer 短窗合并，不逐 token 落库；
 * - `terminalHandled` guard：终态只处理一次（CAS 失败 → 不产生双终态）。
 */
export class GenerationLifecycleSink {
  private publish(generationId: string, event: Parameters<GenerationEventBus['publish']>[1]) {
    // Wakeup output reaches live chat through conversation sync after WakeupRunner commits it.
    if (!(this.deps.gen.runtimeSnapshot as RuntimeSnapshot).wakeup) this.deps.bus.publish(generationId, event);
  }

  private wakeFields() {
    const snapshot = this.deps.gen.runtimeSnapshot as RuntimeSnapshot;
    if (snapshot.reading?.sharedConversation) {
      return { hidden: true, sourceEvent: { kind: 'reading_internal', task_id: snapshot.reading.taskId } };
    }
    const wake = snapshot.wakeup;
    if (!wake) return {};
    return { hidden: true, sourceEvent: { kind: 'wakeup_trigger', wakeup_run_id: wake.runId, name: wake.name } };
  }
  private readonly genId: string;
  private readonly deltaCoalescer: DeltaCoalescer;
  private readonly createdMessageIds: string[] = [];
  /**
   * 6.1 幂等去重：tool_call_id → 已存在的 completed 行 id（同 idempotency_key 命中时记录；
   * 对应 tool.completed 到达时 no-op，避免重复终态）。
   */
  private readonly replayToolCallIds = new Map<string, string>();
  /** 是否已处理终态（completed / aborted / failed 任一）。 */
  terminalHandled = false;

  constructor(private readonly deps: SinkDeps) {
    this.genId = deps.gen.id;
    this.deltaCoalescer = new DeltaCoalescer({
      windowMs: 100,
      write: async (p) => {
        await this.persistTextDelta(p);
      },
    });
  }

  /** runtime AdapterEventSink 实现。 */
  readonly handle: AdapterEventSink = async <T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> => {
    switch (type) {
      case 'generation.started': {
        // Gate 4b §5.4：只发附件元数据（含 content_url），**不发 base64/字节**；additive 字段，
        // 旧前端忽略，不改坏 event id / replay。纯文本 Generation → payload 原样透传。
        const started = payload as GenerationStartedPayload;
        const enriched = this.enrichInputAttachments(started);
        await this.persistAndPublish('generation.started', enriched);
        // 5.5 竞态防护：abort 已赢得 CAS 时不得把 terminal 回退成 running。
        await this.deps.generationRepo.updateStatusIfActive(this.genId, 'running', { startedAt: new Date() });
        return;
      }
      case 'message.started': {
        const started = payload as MessageStartedPayload;
        const row = await this.ensureMessageRow(started);
        // 5.5 竞态防护：Generation 已被终态（abort 赢）→ 不建行、不迁移、不落事件。
        if (row === undefined) return;
        await this.deps.generationRepo.updateStatusIfActive(this.genId, 'streaming');
        await this.persistAndPublish('message.started', started);
        return;
      }
      case 'reasoning.delta': {
        const p = payload as TextDeltaPayload;
        const seq = await this.deps.tx.tx(async (client) => {
          const gen = await new GenerationRepository(client).lockById(this.genId);
          if (!gen || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return null;
          const delta = p.delta.slice(0, 32_768);
          const previous = await client.execute(sql`SELECT length(reasoning) AS length FROM message WHERE id=${p.message_id} AND conversation_id=${this.deps.gen.conversationId} AND status='streaming'`);
          const bounded = delta.slice(0, Math.max(0, 262144 - Number(previous.rows[0]?.length ?? 262144)));
          if (!bounded) return null;
          const row = await client.execute(sql`UPDATE message SET reasoning = reasoning || ${bounded} WHERE id = ${p.message_id} AND conversation_id = ${this.deps.gen.conversationId} AND status = 'streaming' RETURNING id`);
          if (row.rowCount !== 1) return null;
          return {seq:(await new GenerationEventRepository(client).appendNext(this.genId, 'reasoning.delta', { ...p, delta: bounded })).seq,delta:bounded};
        });
        if (seq !== null) this.publish(this.genId, { id: seq.seq, event: 'reasoning.delta', data: { ...p, delta: seq.delta } });
        return;
      }
      case 'text.delta':
        this.deltaCoalescer.append((payload as TextDeltaPayload).message_id, (payload as TextDeltaPayload).delta);
        return;
      case 'message.completed':
        await this.deltaCoalescer.flush();
        await this.completeMessage(payload as MessageCompletedPayload);
        return;
      case 'tool.started':
        await this.deltaCoalescer.flush();
        await this.handleToolStarted(payload as ToolStartedPayload);
        return;
      case 'tool.completed':
        await this.deltaCoalescer.flush();
        await this.handleToolCompleted(payload as ToolCompletedPayload);
        return;
      case 'tool.approval_required':
        await this.persistAndPublish('tool.approval_required', payload as ToolApprovalRequiredPayload);
        return;
      case 'generation.completed':
        await this.deltaCoalescer.flush();
        await this.completeGeneration(payload as GenerationCompletedPayload);
        return;
      case 'generation.aborted':
        await this.deltaCoalescer.flush();
        await this.handleAborted(payload as GenerationAbortedPayload);
        return;
      case 'generation.error':
        await this.deltaCoalescer.flush();
        await this.handleError(
          (payload as GenerationErrorPayload).error.code,
          (payload as GenerationErrorPayload).error.message ?? '',
          payload as GenerationErrorPayload,
        );
        return;
    }
  };

  /**
   * Gate 4b §5.4：`generation.started` 载荷补充 `input_attachments`（additive；纯文本 → 原样）。
   * 附件元数据从 `deps.request.messages` 的冻结 parts 构建——只含 attachment_id / filename /
   * mime_type / kind / processing_mode / content_url / size_bytes / sha256，**不含 base64/字节**
   * （字节永远经受鉴权 content 端点读取）。
   */
  private enrichInputAttachments(payload: GenerationStartedPayload): GenerationStartedPayload {
    const attachments = this.inputAttachmentMetadata();
    if (attachments.length === 0) return payload;
    return { ...payload, input_attachments: attachments };
  }

  /** 本代输入全部附件元数据（按消息序 + part 序；按 message_id:attachment_id 去重）。 */
  private inputAttachmentMetadata(): AttachmentMetadataDto[] {
    const out: AttachmentMetadataDto[] = [];
    const seen = new Set<string>();
    for (const m of this.deps.request.messages) {
      if (m.parts === undefined) continue;
      for (const p of m.parts) {
        if (p.type === 'text') continue;
        const key = `${m.messageId}:${p.attachmentId}:${p.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(this.partToMetadata(p));
      }
    }
    return out;
  }

  /** 单 content part → SSE 附件元数据（不含字节；content_url 为受鉴权相对端点）。 */
  private partToMetadata(p: NormalizedContentPart): AttachmentMetadataDto {
    if (p.type === 'text') {
      // 防御：text part 不进 parts（见 NormalizedInputMessage 注释），此处兜底不产出附件元数据。
      return { attachment_id: '', filename: '', mime_type: 'text/plain', kind: 'file', processing_mode: 'native', content_url: '' };
    }
    const mimeType = 'mimeType' in p && typeof p.mimeType === 'string' ? p.mimeType : String(p.metadata?.original_mime_type || '');
    const filename = 'filename' in p && typeof p.filename === 'string' ? p.filename : p.attachmentId;
    const sizeBytes = 'sizeBytes' in p && typeof p.sizeBytes === 'number' ? p.sizeBytes : undefined;
    const sha256 = 'sha256' in p && typeof p.sha256 === 'string' ? p.sha256 : undefined;
    const meta: AttachmentMetadataDto = {
      attachment_id: p.attachmentId,
      filename,
      mime_type: mimeType,
      kind: partKind(p),
      processing_mode: p.type === 'derived_text' ? p.source==='placeholder'?'placeholder':'derived_text' : 'native',
      content_url: `/api/v1/attachments/${p.attachmentId}/content`,
    };
    if (sizeBytes !== undefined) meta.size_bytes = sizeBytes;
    if (sha256 !== undefined) meta.sha256 = sha256;
    return meta;
  }

  /** 连接阶段失败 / 终态兜底入口（外部调用：resolveRuntime 失败、stream 异常、EOF 无终态）。 */
  async handleError(code: string, message: string,observation?:Pick<GenerationErrorPayload,'completion_diagnostics'|'usage'|'diagnostic'>): Promise<void> {
    if (this.terminalHandled) return;
    await this.deltaCoalescer.flush();
    const finishedAt = new Date().toISOString();
    // 8.1（8-4）：generation.error 信封补齐 user_message / technical_details（加法，不改 code/message 语义；
    // 静态脱敏字段，Secret 零泄漏）。technical_details 经脱敏后再进持久化事件（防御双保险）。
    const def = envelopeDefaultsFor(code);
    const errorEnvelope: GenerationErrorPayload['error'] = { code, message };
    if (def.userMessage !== undefined) errorEnvelope.user_message = def.userMessage;
    if (def.technicalDetails !== undefined) {
      errorEnvelope.technical_details = redactDeep(def.technicalDetails);
    }
    const diagnostic=safeCompletionDiagnostics(observation?.completion_diagnostics);
    const detail=safeDiagnostic(observation?.diagnostic)??safeDiagnostic({version:1,release:process.env.BUILD_ID});
    const payload: GenerationErrorPayload = {
      ...(detail?{diagnostic:detail}:{}),
      ...(diagnostic?{completion_diagnostics:diagnostic}:{}),
      ...(observation?.usage?{usage:observation.usage}:{}),
      generation_id: this.genId,
      status: 'failed',
      error: errorEnvelope,
      finished_at: finishedAt,
    };
    // 8.1（增量⑤）：结构化日志行按 generation_id 过滤（child logger 已注入 generation_id 字段）。
    this.deps.log?.warn?.(
      `[lifecycle] generation ${this.genId} terminal error: ${code}`,
    );
    const seq = await this.casTerminalWithEvent('failed', finishedAt, code, 'generation.error', payload, true);
    if (seq === null) {
      this.terminalHandled = true;
      return;
    }
    this.terminalHandled = true;
    this.publish(this.genId, { id: seq, event: 'generation.error', data: payload });
  }

  /** aborted 终态（5.5 前防御；adapter 可能在流中自中止）。 */
  async handleAborted(payload: GenerationAbortedPayload): Promise<void> {
    if (this.terminalHandled) return;
    const finishedAt = payload.finished_at ?? new Date().toISOString();
    const seq = await this.casTerminalWithEvent('aborted', finishedAt, undefined, 'generation.aborted', payload, true);
    if (seq === null) {
      this.terminalHandled = true;
      return;
    }
    this.terminalHandled = true;
    this.publish(this.genId, { id: seq, event: 'generation.aborted', data: payload });
  }

  /**
   * 关键状态 + 事件同事务（先 INSERT generation_event 再 broadcast）。
   * 5.5 竞态防护：Generation 已被终态（abort 赢）时，后续 progressive 事件不再落库/广播
   * （终态事件由 CAS 专用路径处理，此处只防"终态后继续产出"）。
   */
  private async persistAndPublish<T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> {
    if (!(await this.isGenerationActive())) return;
    const row = await this.deps.eventRepo.appendNext(this.genId, type, payload);
    this.publish(this.genId, { id: row.seq, event: type, data: payload });
  }

  private async persistTextDelta(payload:TextDeltaPayload):Promise<void>{
    const event=await this.deps.tx.tx(async client=>{
      const gen=await new GenerationRepository(client).lockById(this.genId);
      if(!gen||!ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus))return null;
      const snap=this.deps.gen.runtimeSnapshot as RuntimeSnapshot;
      const voiceOrCall=snap.call&&this.deps.call?this.deps.call:this.deps.voice;
      if(voiceOrCall){if(!(await client.execute(sql`SELECT id FROM message WHERE id=${payload.message_id} AND conversation_id=${this.deps.gen.conversationId} AND status='streaming'`)).rows.length)return null;const parsed=await voiceOrCall.write(client,this.genId,payload.message_id,snap,payload.delta);payload={...payload,delta:parsed.delta,content:parsed.content,segments:parsed.segments} as TextDeltaPayload;}
      const updated=await client.execute(sql`UPDATE message SET content=CASE WHEN ${voiceOrCall!==undefined} THEN ${(payload as TextDeltaPayload&{content?:string}).content??''} ELSE content||${payload.delta} END WHERE id=${payload.message_id} AND conversation_id=${this.deps.gen.conversationId} AND status='streaming' RETURNING id`);
      if(updated.rowCount!==1)return null;
      return new GenerationEventRepository(client).appendNext(this.genId,'text.delta',payload);
    });
    if (event) {
      markFirstPersistedText();
      this.publish(this.genId,{id:event.seq,event:'text.delta',data:payload});
    }
  }

  /** Generation 是否仍 active（非终态）。5.5 abort/complete 竞态下，终态后流事件不得再持久化。 */
  private async isGenerationActive(): Promise<boolean> {
    const gen = await this.deps.generationRepo.findById(this.genId);
    return gen !== undefined && ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus);
  }

  /**
   * 6.1 tool.started → 建 running 行 + `tool.started` 事件同事务（§13 #7 / D1：sink 管行生命周期）。
   * - 复用 5.4 原子一致性模式：取 generation 行锁（与 abort 终态事务串行化）复查仍 active →
   *   insert `tool_call` 行（status='running'、started_at、call_seq）+ append 事件 → commit → publish；
   * - 幂等去重（D2 应用层 + 行级双保险）：同 generation + 同 idempotency_key 已 completed →
   *   不重复建行（记录 tool_call_id → 已有行映射，tool.completed 时 no-op）；
   * - 未装配 toolCallRepo（缺省场景）→ 回退 5.x 透传持久化 + 广播。
   */
  private async handleToolStarted(p: ToolStartedPayload): Promise<void> {
    p={...p,arguments:artifactAuditArguments(p.tool_name,p.arguments)};
    if((this.deps.gen.runtimeSnapshot as RuntimeSnapshot).call)await this.deps.call?.onToolEvent(this.genId,p.tool_name).catch(()=>undefined);
    if (this.deps.toolCallRepo === undefined) {
      await this.persistAndPublish('tool.started', p);
      return;
    }
    if (!(await this.isGenerationActive())) return;
    const seq = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const gen = await genRepo.lockById(this.genId); // 与 abort 终态事务串行化
      if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return null;
      const toolRepo = new ToolCallRepository(client);
      if (p.idempotency_key !== undefined) {
        const existing = await toolRepo.findCompletedByKey(this.genId, p.idempotency_key);
        if (existing !== undefined) {
          this.replayToolCallIds.set(p.tool_call_id, existing.id);
          return { seq: -1 as const, payload: p }; // 幂等命中：不建行、不发事件
        }
      }
      const callSeq = await toolRepo.nextCallSeq(this.genId);
      const baseRow = {
        id: p.tool_call_id,
        generationId: this.genId,
        callSeq,
        toolName: p.tool_name,
        toolKind: (p.tool_kind ?? 'builtin') as ToolKind,
        arguments: p.arguments ?? {},
        status: 'running' as const,
        idempotencyKey: p.idempotency_key,
        startedAt: new Date(),
      };
      // 6.5 B2 Review 修复：冻结 `snapshot.tools` 引用的 MCP server 可能在 Generation 执行前被
      // **硬删除** → `tool_call.mcp_server_id` 落行 FK 违反（23503），且 PG 约束违反会 abort 整个
      // 事务（25P02），同一事务内直接重试会失败。因此对 MCP 工具建 **SAVEPOINT** 尝试带归属落行：
      // 命中 FK → `ROLLBACK TO SAVEPOINT` → 落 NULL 归属（保留 tool_kind=mcp 的合法失败事实），
      // 事件 payload 同步剥离 mcp_server_id（与行一致）；工具仍以 mcp_error 终态回灌（6.1/6.2 既有：
      // handler 已 unregister → executor kind-aware not-found → mcp_error）。Generation 不因 Server
      // 删除而异常终止。**不修改历史 snapshot**（声明冻结语义不变）。
      let effectiveMcpServerId = p.mcp_server_id;
      if (p.mcp_server_id !== undefined) {
        await client.execute(sql`SAVEPOINT yanlan_tool_start`);
        try {
          await toolRepo.create({ ...baseRow, mcpServerId: p.mcp_server_id });
        } catch (err) {
          if (!isPgForeignKeyViolation(err)) {
            await client.execute(sql`RELEASE SAVEPOINT yanlan_tool_start`);
            throw err;
          }
          effectiveMcpServerId = undefined;
          await client.execute(sql`ROLLBACK TO SAVEPOINT yanlan_tool_start`);
          await toolRepo.create({ ...baseRow, mcpServerId: null });
        }
        await client.execute(sql`RELEASE SAVEPOINT yanlan_tool_start`);
      } else {
        await toolRepo.create({ ...baseRow, mcpServerId: undefined });
      }
      const evtPayload: ToolStartedPayload =
        effectiveMcpServerId === p.mcp_server_id ? p : { ...p, mcp_server_id: undefined };
      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(this.genId, 'tool.started', evtPayload);
      return { seq: row.seq, payload: evtPayload };
    });
    if (seq === null || seq.seq === -1) return;
    this.publish(this.genId, { id: seq.seq, event: 'tool.started', data: seq.payload });
  }

  /**
   * 6.1 tool.completed → 终态行 + `tool.completed` 事件同事务（条件更新，abort 竞态安全）。
   * - 完整结果先 `redactDeep` 脱敏入 `tool_call.result`（Secret 不入行 / 事件 / SSE / GET）；
   * - 事件 payload 只带摘要（6-8，`summarizeToolResult`）；完整结果经 GET /tool-calls/:id 取；
   * - `finalizeIfRunning`（WHERE status='running'）：行已被 abort 标 cancelled → 不覆盖、不落事件；
   * - 幂等命中（replayToolCallIds 记录）→ no-op（行已 completed，不重复终态）。
   */
  private async handleToolCompleted(p: ToolCompletedPayload): Promise<void> {
    if((this.deps.gen.runtimeSnapshot as RuntimeSnapshot).call)await this.deps.call?.onToolEvent(this.genId,null).catch(()=>undefined);
    if (this.deps.toolCallRepo === undefined) {
      await this.persistAndPublish('tool.completed', p);
      return;
    }
    if (this.replayToolCallIds.has(p.tool_call_id)) return; // 幂等命中：复用已有行，不重复终态
    if (!(await this.isGenerationActive())) return;
    const seq = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const gen = await genRepo.lockById(this.genId); // 与 abort / handleToolStarted 共享行锁
      if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return null;
      const toolRepo = new ToolCallRepository(client);
      const isCompleted = p.status === 'completed';
      const fullResult = isCompleted ? redactDeep(p.result) : undefined;
      const errorCode = isCompleted ? undefined : extractToolErrorCode(p.error);
      const errorDetail = isCompleted ? undefined : redactDeep(p.error ?? null);
      const updated = await toolRepo.finalizeIfRunning(
        p.tool_call_id,
        isCompleted ? 'completed' : 'failed',
        {
          result: fullResult,
          modelResult:p.model_result??modelToolResult(isCompleted?fullResult:errorDetail,p.tool_call_id,p.status),
          errorCode,
          errorDetail,
          finishedAt: new Date(),
        },
      );
      if (updated === undefined) return null; // 行不存在 / 非 running（abort 已标 cancelled）→ 不落事件
      const evtPayload: ToolCompletedPayload = {
        generation_id: p.generation_id,
        tool_call_id: p.tool_call_id,
        tool_name: p.tool_name,
        status: p.status,
        ...(isCompleted ? { result: summarizeToolResult(fullResult).value } : { error: errorDetail }),
      };
      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(this.genId, 'tool.completed', evtPayload);
      return { seq: row.seq, payload: evtPayload };
    });
    if (seq === null) return;
    this.publish(this.genId, { id: seq.seq, event: 'tool.completed', data: seq.payload });
  }

  /**
   * message.started：创建 assistant 消息行（status=streaming）；conversation_seq 分配与用户侧互斥（行锁）。
   * 5.5 竞态防护：先取 generation 行锁（与 abort 终态事务串行化）复查仍 active，否则返回 undefined
   * （abort 后不创建消息行，避免 orphan streaming 行）。
   */
  private async ensureMessageRow(payload: MessageStartedPayload): Promise<MessageRow | undefined> {
    if (this.createdMessageIds.includes(payload.message_id)) return undefined;
    const row = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const gen = await genRepo.lockById(this.genId); // 与 abort / completeMessage 共享的行锁
      if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return undefined;
      await new ConversationRepository(client).lockById(this.deps.gen.conversationId);
      const msgRepo = new MessageRepository(client);
      const cseq = await msgRepo.nextConversationSeq(this.deps.gen.conversationId);
      return msgRepo.create({
        id: payload.message_id,
        conversationId: this.deps.gen.conversationId,
        conversationSeq: cseq,
        ...this.wakeFields(),
        authorKind: 'ai',
        agentId: this.deps.gen.agentId,
        role: 'assistant',
        contentType: 'text',
        content: '',
        status: 'streaming',
        createdAt: new Date(),
      });
    });
    if (row === undefined) return undefined;
    this.createdMessageIds.push(row.id);
    return row;
  }

  /**
   * message.completed：message 内容 + output link + `message.completed` 事件同事务（先 durable 再 emit）。
   * 5.5 竞态防护：先取 generation 行锁（与 abort 终态事务串行化）复查仍 active——abort 已赢得 CAS 时
   * 返回 null，不落 message.completed（消息已由 abort 终态事务标 error）；已产出事件保留。
   */
  private async completeMessage(payload: MessageCompletedPayload): Promise<void> {
    const seq = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const gen = await genRepo.lockById(this.genId); // 与 abort / ensureMessageRow 共享的行锁
      if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return null;
      const msgRepo = new MessageRepository(client);
      let updated = await msgRepo.update(payload.message_id, { content: payload.content, status: 'complete' });
      if (updated === undefined) {
        // 防御：message.started 缺失（行不存在）→ 兜底创建完整行（同锁语义）
        await new ConversationRepository(client).lockById(this.deps.gen.conversationId);
        const cseq = await msgRepo.nextConversationSeq(this.deps.gen.conversationId);
        updated = await msgRepo.create({
          id: payload.message_id,
          conversationId: this.deps.gen.conversationId,
          conversationSeq: cseq,
          ...this.wakeFields(),
        authorKind: 'ai',
          agentId: this.deps.gen.agentId,
          role: 'assistant',
          contentType: 'text',
          content: payload.content,
          status: 'complete',
          createdAt: new Date(),
        });
      }
      const snap=this.deps.gen.runtimeSnapshot as RuntimeSnapshot;
      const voiceOrCall=snap.call&&this.deps.call?this.deps.call:this.deps.voice;
      if(voiceOrCall){const parsed=await voiceOrCall.write(client,this.genId,payload.message_id,snap,payload.content,true);payload={...payload,content:parsed.content,segments:parsed.segments} as MessageCompletedPayload;await msgRepo.update(payload.message_id,{content:parsed.content});}
      if (this.deps.stickers) {
        const stickerSegments = await this.deps.stickers.resolveAndPersistMessage(
          {
            messageId: payload.message_id,
            conversationId: this.deps.gen.conversationId,
            generationId: this.genId,
            role: 'assistant',
            content: payload.content,
          },
          client,
        );
        if (stickerSegments.length > 0) {
          payload = { ...payload, sticker_segments: stickerSegments };
        }
      }
      await new GenerationMessageLinkRepository(client).create({
        id: ulid(),
        generationId: this.genId,
        messageId: payload.message_id,
        direction: 'output',
        seqInGeneration: payload.seq,
        isTrigger: false,
        roleSnapshot: 'assistant',
        contentSnapshot: payload.content,
      });
      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(this.genId, 'message.completed', payload);
      // v0.2 Gate 6 §8.4：assistant 消息与 message.completed **同一 client（事务）**内推进会话
      // updated_at（另一设备 sync/changes 依赖 conversation.updated_at 感知新助手消息）。
      // Codex 复审 P0-2：必须用 tx client 构造 repository——若用外层连接更新当前事务已锁定的
      // conversation 行会等待本事务提交 → 自锁/死锁（实测 generation-lifecycle 4/16 失败）。
      if (!updated.hidden) await new ConversationRepository(client).touch(this.deps.gen.conversationId);
      return row.seq;
    });
    if (seq === null) return;
    this.publish(this.genId, { id: seq, event: 'message.completed', data: payload });
    this.deps.syncNotifier?.bump();
  }

  /** generation.completed：terminal CAS + usage 落库 + `generation.completed` 事件同事务（先 durable 再 emit）。 */
  private async completeGeneration(payload: GenerationCompletedPayload): Promise<void> {
    if (this.terminalHandled) return;
    const usage = payload.usage as NormalizedUsage | undefined;
    const finishedAt = new Date(payload.finished_at ?? Date.now());
    const seq = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const updated = await genRepo.casTerminal(this.genId, 'completed', finishedAt);
      if (updated === undefined) return null; // 已终态（CAS 失败）→ 不产生双终态
      const usageRow = usageToRow(usage, this.genId);
      if (usageRow !== undefined) {
        await new GenerationUsageRepository(client).upsert(usageRow);
      }
      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(this.genId, 'generation.completed', payload);
      await this.deps.onCompletedInTransaction?.(client,this.genId);
      return row.seq;
    });
    if (seq === null) {
      this.terminalHandled = true;
      return;
    }
    this.terminalHandled = true;
    this.publish(this.genId, { id: seq, event: 'generation.completed', data: payload });
  }

  /**
   * terminal CAS + `generation_event` 同事务；`markPartials` 时把本代未 completed 的部分消息
   * （仍 streaming）标为 error（同事务原子，客户端收到终态时消息状态已最终化）。
   * CAS 失败（已终态）→ 返回 null（不补事件、不标记）。
   */
  private async casTerminalWithEvent(
    status: 'completed' | 'failed' | 'aborted',
    finishedAtIso: string,
    errorCode: string | undefined,
    eventType: ChatEventType,
    payload: unknown,
    markPartials = false,
  ): Promise<number | null> {
    return this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const updated = await genRepo.casTerminal(this.genId, status, new Date(finishedAtIso), errorCode);
      if (updated === undefined) return null;
      if (eventType === 'generation.error' || eventType === 'generation.aborted') {
        const u = usageToRow((payload as { usage?: unknown }).usage as NormalizedUsage | undefined, this.genId);
        if (u) await new GenerationUsageRepository(client).upsert(u);
      }
      if (markPartials) {
        const msgRepo = new MessageRepository(client);
        for (const id of this.createdMessageIds) {
          await msgRepo.markStreamingAsError(id);
        }
      }
      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(this.genId, eventType, payload);
      return row.seq;
    });
  }
}

/**
 * GenerationLifecycleService：编排入口（executor）+ 启动恢复。
 * executor 为 fire-and-forget（创建后调度，不阻塞 202）；run 内部捕获一切异常不向上抛。
 */
export class GenerationLifecycleService {
  constructor(private readonly deps: GenerationLifecycleDeps) {}

  /** 5.3 GenerationCreateService 注入的调度入口（commit 后调用；同步 throw / async reject 隔离）。 */
  readonly executor: (generationId: string) => void = (generationId: string): void => {
    void this.run(generationId);
  };

  /**
   * 8.1（增量⑤）：绑定 generation-scoped child logger（`app.log.child({ generation_id,
   * agent_id, conversation_id })`）——lifecycle 日志行可按 generation_id 结构化过滤。
   * 无 child 能力的 logger（测试 stub）→ 原样返回（父行保留，格式不破坏）。
   */
  private bindLog(gen: GenerationRow): Partial<LifecycleLogger> | undefined {
    const base = this.deps.log;
    if (base === undefined) return undefined;
    const child = (base as { child?: (bindings: Record<string, unknown>) => Partial<LifecycleLogger> }).child;
    if (typeof child !== 'function') return base;
    return child({
      generation_id: gen.id,
      agent_id: gen.agentId ?? undefined,
      conversation_id: gen.conversationId,
    });
  }

  /** run 前先取 generation 行绑定 child logger（catch 行也可按 generation_id 过滤）。 */
  private async resolveRunLog(generationId: string): Promise<Partial<LifecycleLogger> | undefined> {
    try {
      const gen = await this.deps.generationRepo.findById(generationId);
      if (gen === undefined) return this.deps.log;
      return this.bindLog(gen);
    } catch {
      return this.deps.log;
    }
  }

  /** 主链路编排（fire-and-forget 内部入口；捕获一切异常并记日志）。 */
  async run(generationId: string): Promise<void> {
    const log = await this.resolveRunLog(generationId);
    try {
      await this.execute(generationId, log);
    } catch (err) {
      log?.error?.(`[lifecycle] generation ${generationId} unexpected execution failure (${err instanceof Error ? err.name : 'unknown'})`);
      // Any preparation/persistence exception must release THIS conversation only. Never retry a model here.
      try {
        const changed=await this.deps.tx.tx(async client=>{
          const repo=new GenerationRepository(client),gen=await repo.findById(generationId);
          if(!gen||!await repo.casTerminal(generationId,'failed',new Date(),'internal_error'))return false;
          const messages=new MessageRepository(client);
          for(const m of await messages.listStreamingByConversation(gen.conversationId))await messages.markStreamingAsError(m.id);
          const event=await new GenerationEventRepository(client).appendNext(generationId,'generation.error',{generation_id:generationId,status:'failed',error:{code:'internal_error',message:'Generation execution failed safely'},finished_at:new Date().toISOString()});
          await freezeToolTranscript(client,generationId);
          return event;
        });
        if(changed){this.deps.bus.publish(generationId,{id:changed.seq,event:'generation.error',data:changed.payload});await this.deps.onOrphanRecovered?.(generationId);}
      } catch {log?.error?.('[lifecycle] terminal persistence unavailable; startup recovery required');}
      finally {this.deps.runRegistry.unregister(generationId);this.deps.bridgeRegistry?.unregister(generationId);}
    } finally {
      try{const gen=await this.deps.generationRepo.findById(generationId);if(gen&&['completed','failed','aborted'].includes(gen.status))await this.deps.onRunTerminated?.(generationId,gen.status as 'completed'|'failed'|'aborted',gen.errorCode??undefined);}catch{log?.error?.('[lifecycle] terminal binding reconciliation unavailable');}
    }
  }

  private async execute(generationId: string, runLog?: Partial<LifecycleLogger>): Promise<void> {
    let gen = await this.deps.generationRepo.findById(generationId);
    if(gen&&(gen.runtimeSnapshot as RuntimeSnapshot).recall_active?.pending){
      const recallStart = performance.now();
      await timeSendPhase('active_recall_prepare', () => this.deps.beforePrepare?.(generationId));
      const activeRecallMs = Math.round(performance.now() - recallStart);
      const callSnap = (gen.runtimeSnapshot as RuntimeSnapshot).call;
      if (callSnap?.turnId) {
        await this.deps.call?.recordTurnTimings(callSnap.turnId, { active_recall_ms: activeRecallMs }).catch(() => undefined);
      }
      gen=await this.deps.generationRepo.findById(generationId);
    }
    if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return; // 已终态 / 不存在

    const snapshot = gen.runtimeSnapshot as RuntimeSnapshot;
    const links = snapshot.context_messages
      ? []
      : await this.deps.linkRepo.listInputsByGeneration(generationId);

    // Gate 4a：冻结附件快照（`generation_attachment_link.snapshot.content_part`，创建/retry 同源）
    // → 按 message_id 归位 parts。完整性校验失败（附件资源已物理缺失）→ sink terminal
    // `attachment_integrity_error`，不向上游发请求。
    const partsByMessage = await timeSendPhase('runtime_attachment_prepare', () => this.loadFrozenParts(gen, snapshot, runLog ?? this.bindLog(gen)));
    if (partsByMessage === null) return;

    const request: NormalizedGenerateRequest = {
      ...(snapshot.runtime_type === 'kiro-cli' && snapshot.call ? { realtimeCall: true } : {}),
      maintenanceTask:!!snapshot.maintenance_task_id,
      backgroundReading:!!snapshot.reading,
      backgroundWakeup:!!snapshot.wakeup,
      generationId: gen.id,
      conversationId: gen.conversationId,
      agentId: gen.agentId ?? '',
      model: snapshot.model,
      contextTokenBudget:snapshot.context_policy?.budget.inputTokens,
      outputTokenReserve:snapshot.context_policy?.budget.outputReserve,
      systemPrompt: gen.systemPromptSnapshot,
      messages: snapshot.context_messages?structuredClone(snapshot.context_messages):links.map((l) => {
        const parts = partsByMessage.get(l.messageId);
        return {
          messageId: l.messageId,
          role: l.roleSnapshot as NormalizedInputMessage['role'],
          content: l.contentSnapshot,
          ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
          isTrigger: l.isTrigger,
        };
      }),
      params: {
        ...snapshot.params,
        ...(snapshot.cc !== undefined ? { cc_session: snapshot.cc } : {}),
        ...(snapshot.kiro !== undefined ? { kiro_session: snapshot.kiro, kiro_pending_summary_ids: snapshot.readingSummaryIds } : {}),
      },
    };
    if(snapshot.cc?.mode==='resume'&&snapshot.readingSummaryIds?.length)for(const message of request.messages)if(message.role==='assistant'&&snapshot.readingSummaryIds.includes(message.messageId))message.isTrigger=true;
    // Frozen injection: managed ALWAYS is already in systemPromptSnapshot, RECALL joins the current
    // user trigger as in RikkaHub. Historical/OB snapshots keep their existing transport shape.
    if (snapshot.context_messages===undefined && snapshot.memory_recall !== undefined) {
      const reference = snapshot.memory_recall.renderedReference;
      if (reference !== undefined && snapshot.memory_recall.promptSections!==undefined) {
        const trigger=request.messages.findLast(message=>message.role==='user'&&message.isTrigger);
        if(trigger)Object.assign(trigger,withMemoryReference(trigger,reference));
      } else if (reference !== undefined) {
        request.messages.unshift({
            messageId: `memory-reference:${gen.id}`,
            role: 'user',
            content: reference,
            // Runtime-only marker: resume/fork appends this Generation's frozen reference with its real triggers.
            // It is never a generation_message_link and never changes public trigger semantics.
            isTrigger: true,
        });
      }
    }

    // Gate 4b：附件 wire 内容（dataUrl）瞬态解析——image/file/audio 出站 wire 映射需要真实字节。
    // 字节缺失（磁盘文件丢失）→ `attachment_integrity_error`（同 Gate 4a 完整性语义，不向上游发请求）。
    // dataUrl 仅内存请求体瞬态，**不落库 / 日志 / SSE**（§5.3 base64 边界）。
    if (this.deps.loadAttachmentDataUrl !== undefined) {
      const wireOk = await this.attachWireDataUrls(request, gen, snapshot, runLog ?? this.bindLog(gen));
      if (!wireOk) return;
    }

    // 6.2 能力门禁（§13 #8 确认：判定放 lifecycle）：`capabilities.tools === false` → 关闭工具，
    // 不注入 `request.tools`（runtime 走 5.x 无工具路径，零行为变化）；否则默认注入 `snapshot.tools`
    // 冻结声明（6.0 创建即固定；只读快照，不读 ToolRegistry / mutable config）。
    const capabilities = (snapshot.capabilities ?? {}) as Record<string, unknown>;
    const toolsDisabled = capabilities.tools === false;
    if (!toolsDisabled && snapshot.tools !== undefined && snapshot.tools.length > 0) {
      request.tools = snapshot.tools;
    }
    // 6.1 retry 工具结果重用（6-6）：子代从父代 completed tool_call 行重建工具结果上下文，
    // 注入模型请求（D3：request.toolContext 独立字段；D4：不复制到 link / snapshot）。
    const toolContext = await this.loadToolContext(gen);
    if (toolContext !== undefined){
      const present=new Set(request.messages.flatMap(m=>(m.historyAfter??[]).flatMap(p=>p.role==='tool'?[p.toolCallId]:p.toolCalls.map(c=>c.toolCallId))));
      const remaining=toolContext.flatMap<NormalizedToolContextMessage>(p=>p.role==='tool'?(present.has(p.toolCallId)?[]:[p]):p.toolCalls.length?([{...p,toolCalls:p.toolCalls.filter(c=>!present.has(c.toolCallId))}].filter(x=>x.toolCalls.length)):[p]);
      if(remaining.length)request.toolContext=remaining;
    }

    // 8.1（增量⑤）：sink 注入 generation-scoped child logger（generation_id / agent_id /
    // conversation_id 结构化字段；父行保留，格式不破坏）。run() 已按 generation_id 绑定 child
    // logger，这里复用（不重复 child 创建）；直接构造调用（无 runLog）时按 gen 绑定。
    const sink = new GenerationLifecycleSink({
      voice:this.deps.voice,
      call:this.deps.call,
      stickers:this.deps.stickers,
      ...(this.deps.onCompletedInTransaction?{onCompletedInTransaction:this.deps.onCompletedInTransaction}:{}),
      tx: this.deps.tx,
      generationRepo: this.deps.generationRepo,
      linkRepo: this.deps.linkRepo,
      messageRepo: this.deps.messageRepo,
      usageRepo: this.deps.usageRepo,
      eventRepo: this.deps.eventRepo,
      bus: this.deps.bus,
      gen,
      request,
      toolCallRepo: this.deps.toolCallRepo,
      syncNotifier: snapshot.maintenance_task_id?undefined:this.deps.syncNotifier,
      log: runLog ?? this.bindLog(gen),
    });

    // 解析 runtime（snapshot 感知；失败 → fail-closed，generation.error，不发出请求）
    let runtime: ChatRuntime;
    try {
      runtime = await this.deps.registry.get(snapshot.runtime_type, snapshot);
    } catch (err) {
      const envelope = mapProviderError(err);
      await sink.handleError(envelope.code, envelope.message,{diagnostic:captureDiagnostic(err)});
      return;
    }

    // 5.5 Review A/B：generation-scoped run control——在真正 outbound 前注册本 generation 的
    // cancellation handle（runtime 实例 + abortController）。abort 赢得 DB CAS 后经共享
    // `GenerationRunRegistry.cancel` 立即本地取消（signal）并对**同一实际 runtime handle** 调 abort。
    // 持有 DB row lock / transaction 跨 Runtime 网络调用被禁止，这里不依赖任何 DB 锁。
    const abortController = new AbortController();
    this.deps.runRegistry.register(generationId, runtime, abortController);
    const configuredTimeout=Number(snapshot.params?.generation_timeout_ms);
    const timeoutMs=Number.isSafeInteger(configuredTimeout)&&configuredTimeout>=1000&&configuredTimeout<=1800000?configuredTimeout:snapshot.runtime_type==='external'?1800000:600000;
    let deadlineCancellation: Promise<void> | undefined;
    const deadline=setTimeout(()=>{
      deadlineCancellation=(async()=>{
        try { await sink.handleError('timeout','Generation exceeded its configured deadline; partial history retained'); }
        finally {
          abortController.abort();
          // Closing the local SSE reader does not stop a remote CLI process.
          // Keep this execution registered until the same runtime acknowledges cancellation.
          try { await runtime.abort(generationId); } catch { /* remote watchdog remains authoritative */ }
        }
      })().catch(()=>undefined);
    },timeoutMs);
    deadline.unref();
    try {
      // 注册后再复查一次 Generation 仍 active（abort 可能已赢得 CAS → 本地取消 + 不发起 outbound；
      // 已注册 handle 若被 abort 取消，signal 已 aborted，runtime.stream 在 outbound 前拒绝）。
      const current = await this.deps.generationRepo.findById(generationId);
      if (current === undefined || !ACTIVE_GENERATION_STATUSES.includes(current.status as GenerationStatus)) {
        abortController.abort();
        return;
      }

      const beforeExecute = this.deps.beforeExecute;
      if (snapshot.runtime_type !== 'kiro-cli') await beforeExecute?.(generationId);
      if (this.deps.bridgeRegistry !== undefined && this.deps.toolExecutor !== undefined) {
        this.deps.bridgeRegistry.register({
          generationId,
          agentId: request.agentId,
          conversationId: gen.conversationId,
          interactive: !(snapshot.wakeup || snapshot.maintenance_task_id || snapshot.reading),
          tools: request.tools ?? [],
          executor: this.deps.toolExecutor,
          sink: sink.handle,
          signal: abortController.signal,
        });
      }

      let result: StreamResult;
      try {
        // 6.2：装配统一 ToolExecutor（6-1 桥）。RuntimeStreamDeps.toolExecutor 为 5.0 可选参数，
        // 未装配（缺省）→ runtime 按无工具执行器处理（tool_error fail-closed），5.x 行为不变。
        const runtimeInitialized = startSendPhase('dispatch_to_runtime_started');
        if (snapshot.runtime_type !== 'kiro-cli') markSendDispatch();
        result = await runtime.stream(request, {
          sink: runtimeInitialized ? async (type, payload) => {
            if (type === 'generation.started') runtimeInitialized();
            return sink.handle(type, payload);
          } : sink.handle,
          signal: abortController.signal,
          ...(snapshot.runtime_type === 'kiro-cli' && beforeExecute ? { beforePrompt: () => beforeExecute(generationId) } : {}),
          ...(this.deps.toolExecutor !== undefined ? { toolExecutor: this.deps.toolExecutor } : {}),
        });
      } catch (err) {
        // stream() 契约不抛业务错误（连接失败归一化 StreamResult）；防御兜底。
        const envelope = mapProviderError(err);
        await sink.handleError(envelope.code, envelope.message,{diagnostic:captureDiagnostic(err)});
        return;
      }

      // 连接阶段失败（流未建立，无 sink 事件）→ 补齐 generation.error 终态
      if (result.status === 'error' && !sink.terminalHandled) {
        await sink.handleError(result.error?.code ?? 'provider_error', result.error?.message ?? 'runtime error',{usage:result.usage});
        return;
      }
      if (result.status === 'aborted' && !sink.terminalHandled) {
        await sink.handleAborted({
          generation_id: gen.id,
          status: 'aborted',
          ...(result.usage !== undefined && result.usage !== null ? { usage: result.usage } : {}),
          finished_at: new Date().toISOString(),
        });
        return;
      }
      // EOF 无终态（防御：adapter 已合成，正常不会触发）
      if (!sink.terminalHandled) {
        await sink.handleError('stream_interrupted', 'generation stream ended without terminal event');
      }
    } finally {
      // terminal 后清理 handle（abort cancel 后 stream 必 unwind；双重清理幂等）。
      this.deps.bridgeRegistry?.unregister(generationId);
      clearTimeout(deadline);
      await deadlineCancellation;
      this.deps.runRegistry.unregister(generationId);
    }
  }

  /**
   * Gate 4a：装载冻结附件快照 → `Map<message_id, parts[]>`（ordinal 升序），并做完整性校验。
   * - `generation_attachment_link` 未装配 → 返回空 Map（纯文本请求，5.x 行为不变）；
   * - 冻结 parts 引用的 attachment_asset 已物理缺失（assetRepo 装配时）→ 构造 sink terminal
   *   `attachment_integrity_error`，返回 null（调用方中止，不向上游发请求）。
   * 只读冻结快照，不重读当前 message_attachment / 最新派生结果（retry 复用同一快照）。
   */
  private async loadFrozenParts(
    gen: GenerationRow,
    snapshot: RuntimeSnapshot,
    log: Partial<LifecycleLogger> | undefined,
  ): Promise<Map<string, NormalizedContentPart[]> | null> {
    if (this.deps.attachmentLinkRepo === undefined) return new Map();
    const links = await this.deps.attachmentLinkRepo.listByGeneration(gen.id);
    const partsByMessage = buildPartsFromFrozenLinks(links);
    if (this.deps.assetRepo === undefined) return partsByMessage;

    const ids = new Set<string>();
    for (const parts of partsByMessage.values()) {
      for (const p of parts) {
        if (p.type !== 'text' && typeof p.attachmentId === 'string') ids.add(p.attachmentId);
      }
    }
    if (ids.size === 0) return partsByMessage;
    const assets = await this.deps.assetRepo.listByIds([...ids]);
    const existing = new Set(assets.map((a) => a.id));
    for (const id of ids) {
      if (existing.has(id)) continue;
      const sink = this.buildSink(gen, snapshot, log);
      await sink.handleError(
        'attachment_integrity_error',
        `attachment ${id} referenced by generation snapshot is missing`,
      );
      return null;
    }
    return partsByMessage;
  }

  /**
   * Gate 4b：把冻结 parts 中 image/file/audio 的 wire 内容（dataUrl）瞬态填充到请求消息。
   * - 只处理原生附件 part（image/file/audio）；derived_text / text 无需字节；
   * - `loadAttachmentDataUrl` 缺失 / 附件未读 → 构造 sink terminal `attachment_integrity_error`，
   *   返回 false（调用方中止，不向上游发请求）；
   * - 新 part 对象为 `{ ...p, dataUrl }` 副本（不修改冻结快照对象）；dataUrl 仅内存瞬态。
   */
  private async attachWireDataUrls(
    request: NormalizedGenerateRequest,
    gen: GenerationRow,
    snapshot: RuntimeSnapshot,
    log: Partial<LifecycleLogger> | undefined,
  ): Promise<boolean> {
    const messages: NormalizedInputMessage[] = [];
    for (const m of request.messages) {
      if (m.parts === undefined || m.parts.length === 0) {
        messages.push(m);
        continue;
      }
      const parts: NormalizedContentPart[] = [];
      for (const p of m.parts) {
        if (p.type !== 'image' && p.type !== 'file' && p.type !== 'audio') {
          parts.push(p);
          continue;
        }
        try {
          // Native resume/fork already owns historical media; send bytes only for new triggers.
          const ccSession = request.params?.cc_session as {mode?:string} | undefined;
          if (request.params?.adapter === 'claude-code' && ['resume', 'fork'].includes(ccSession?.mode ?? '') && m.isTrigger !== true) {
            parts.push(p);
            continue;
          }
          const dataUrl = await this.deps.loadAttachmentDataUrl!(p.attachmentId);
          parts.push({ ...p, dataUrl });
        } catch {
          const sink = this.buildSink(gen, snapshot, log);
          await sink.handleError(
            'attachment_integrity_error',
            `cannot load bytes for attachment ${p.attachmentId} referenced by generation snapshot`,
          );
          return false;
        }
      }
      messages.push({ ...m, parts });
    }
    request.messages = messages;
    return true;
  }

  /** 构造 lifecycle sink（Gate 4a 完整性校验失败报告用；sink 不消费 request，传占位即可）。 */
  private buildSink(
    gen: GenerationRow,
    snapshot: RuntimeSnapshot,
    log: Partial<LifecycleLogger> | undefined,
  ): GenerationLifecycleSink {
    const placeholderRequest: NormalizedGenerateRequest = {
      maintenanceTask:!!snapshot.maintenance_task_id,
      backgroundReading:!!snapshot.reading,
      backgroundWakeup:!!snapshot.wakeup,
      generationId: gen.id,
      conversationId: gen.conversationId,
      agentId: gen.agentId ?? '',
      model: snapshot.model,
      contextTokenBudget:snapshot.context_policy?.budget.inputTokens,
      outputTokenReserve:snapshot.context_policy?.budget.outputReserve,
      systemPrompt: gen.systemPromptSnapshot,
      messages: [],
    };
    return new GenerationLifecycleSink({
      voice:this.deps.voice,
      ...(this.deps.onCompletedInTransaction?{onCompletedInTransaction:this.deps.onCompletedInTransaction}:{}),
      tx: this.deps.tx,
      generationRepo: this.deps.generationRepo,
      linkRepo: this.deps.linkRepo,
      messageRepo: this.deps.messageRepo,
      usageRepo: this.deps.usageRepo,
      eventRepo: this.deps.eventRepo,
      bus: this.deps.bus,
      gen,
      request: placeholderRequest,
      toolCallRepo: this.deps.toolCallRepo,
      syncNotifier: snapshot.maintenance_task_id?undefined:this.deps.syncNotifier,
      log,
    });
  }

  /**
   * 6.1 retry 工具结果重用（6-6 / D3 / D4）：沿 parent 链收集 completed tool_call 行，
   * 按"最老祖先 → 最近父代 + 代内 call_seq 升序"展开为 `request.toolContext`。
   * - **仅 completed** 进入上下文（复用冻结结果，不重放执行）；failed / cancelled 不入
   *   （6.2 允许重新执行，产生新行）；
   * - 结果取摘要（6-8）注入模型请求；完整结果仍在父代行，经 GET /tool-calls/:id 取；
   * - 未装配 toolCallRepo 或非 retry child / 祖先无 completed 工具 → undefined（不注入）。
   */
  private async loadToolContext(gen: GenerationRow): Promise<NormalizedToolContextMessage[] | undefined> {
    if ((gen.runtimeSnapshot as RuntimeSnapshot).last_turn_rebuild === true) return undefined;
    if((gen.runtimeSnapshot as RuntimeSnapshot).retry_tool_context)return structuredClone((gen.runtimeSnapshot as RuntimeSnapshot).retry_tool_context);
    if (this.deps.toolCallRepo === undefined || gen.parentGenerationId === undefined || gen.parentGenerationId === null) {
      return undefined;
    }
    const chain: string[] = [];
    let cur: string | undefined = gen.parentGenerationId;
    for (let depth = 0; depth < MAX_TOOL_RETRY_CHAIN && cur !== undefined; depth += 1) {
      chain.push(cur);
      const ancestor = await this.deps.generationRepo.findById(cur);
      if ((ancestor?.runtimeSnapshot as RuntimeSnapshot|undefined)?.last_turn_rebuild === true) break;
      if (ancestor === undefined || ancestor.parentGenerationId === undefined || ancestor.parentGenerationId === null) break;
      cur = ancestor.parentGenerationId;
    }
    const messages: NormalizedToolContextMessage[] = [];
    for (const ancestorId of chain.reverse()) {
      const calls = await this.deps.toolCallRepo.listByGeneration(ancestorId);
      for (const c of calls) {
        if (c.status !== 'completed'||c.parentCallId) continue;
        messages.push({
          role: 'assistant',
          toolCalls: [{ toolCallId: c.id, toolName: c.toolName, arguments: c.arguments }],
        });
        messages.push({ role: 'tool', toolCallId: c.id, content:modelToolResult(toolboxHistory(c.toolName,c.arguments,c.result),c.id) });
      }
    }
    return messages.length > 0 ? messages : undefined;
  }

  /**
   * 启动恢复（orphan Generation）：进程启动扫描遗留 active Generation
   * （pending/running/streaming）→ terminal CAS 为 failed / stream_interrupted +
   * `generation.error` 事件，释放 active 锁（partial unique index 放行后续新 Generation），
   * Trigger 保持未回答（无 completed link）；**绝不向 Provider 重复发起已开始过的请求**。
   * 返回恢复的 Generation 数。
   */
  async recoverOrphans(): Promise<number> {
    let recovered = 0;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.deps.generationRepo.findByStatus(ACTIVE_GENERATION_STATUSES, {
        limit: 200,
        cursor,
      });
      for (const g of page.items) {
        const payload: GenerationErrorPayload = {
          generation_id: g.id,
          status: 'failed',
          error: { code: 'stream_interrupted', message: 'generation interrupted by service restart' },
          finished_at: new Date().toISOString(),
        };
        const seq = await this.deps.tx.tx(async (client) => {
          const genRepo = new GenerationRepository(client);
          const updated = await genRepo.casTerminal(g.id, 'failed', new Date(), 'stream_interrupted');
          if (updated === undefined) return null; // 已被并发终结
          // 5.5 Review C：terminal/recovery 后不得遗留旧 Generation 的 streaming assistant message——
          // 与 abort/error 终态一致，把仍 streaming 的消息最终化为 error（同事务原子；single-active 下安全）。
          const msgRepo = new MessageRepository(client);
          const streaming = await msgRepo.listStreamingByConversation(g.conversationId);
          for (const m of streaming) {
            await msgRepo.markStreamingAsError(m.id);
          }
          const evtRepo = new GenerationEventRepository(client);
          const row = await evtRepo.appendNext(g.id, 'generation.error', payload);
          return row.seq;
        });
        if (seq !== null) {
          await this.deps.onOrphanRecovered?.(g.id);
          recovered += 1;
        }
      }
      cursor = page.next_cursor ?? undefined;
      if (cursor === undefined) break;
    }
    return recovered;
  }
}
