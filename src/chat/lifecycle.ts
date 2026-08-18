import type {
  ChatEventPayloadMap,
  ChatEventType,
  GenerationAbortedPayload,
  GenerationCompletedPayload,
  GenerationErrorPayload,
  GenerationStartedPayload,
  MessageCompletedPayload,
  MessageStartedPayload,
  TextDeltaPayload,
} from '../events/types.js';
import { ACTIVE_GENERATION_STATUSES, type GenerationStatus } from '../repository/generation.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  type GenerationRow,
  type GenerationUsageNew,
  type MessageRow,
} from '../repository/index.js';
import { mapProviderError } from '../runtime/errors.js';
import type { ChatRuntime } from '../runtime/interface.js';
import type { RuntimeRegistry } from '../runtime/registry.js';
import type {
  AdapterEventSink,
  NormalizedGenerateRequest,
  NormalizedInputMessage,
  NormalizedUsage,
  StreamResult,
} from '../runtime/types.js';
import { GenerationEventBus } from '../sse/live-bus.js';
import { DeltaCoalescer } from '../sse/stream-writer.js';
import { ulid } from '../types/ulid.js';
import type { TransactionManager } from '../db/db.js';
import type { SecretStore } from '../secret/SecretStore.js';
import { GenerationRunRegistry } from './run-registry.js';
import type { RuntimeSnapshot } from './types.js';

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
}

export interface GenerationLifecycleDeps {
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
  log?: Partial<LifecycleLogger>;
}

/** sink 依赖（gen 行 + 组装好的请求 + 事务/仓储/bus）。 */
interface SinkDeps {
  tx: TransactionManager;
  generationRepo: GenerationRepository;
  linkRepo: GenerationMessageLinkRepository;
  messageRepo: MessageRepository;
  usageRepo: GenerationUsageRepository;
  eventRepo: GenerationEventRepository;
  bus: GenerationEventBus;
  gen: GenerationRow;
  request: NormalizedGenerateRequest;
  log?: Partial<LifecycleLogger>;
}

/** NormalizedUsage → generation_usage 行（缺值 NULL 不伪造；cost 转文本列）。 */
function usageToRow(u: NormalizedUsage | undefined, generationId: string): GenerationUsageNew | undefined {
  if (u === undefined) return undefined;
  const any = u as unknown as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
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
    accuracy: u.accuracy,
    derivedFields: u.derivedFields ?? [],
    estimatedFields: u.estimatedFields ?? [],
    createdAt: new Date(),
  };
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
  private readonly genId: string;
  private readonly deltaCoalescer: DeltaCoalescer;
  private readonly createdMessageIds: string[] = [];
  /** 是否已处理终态（completed / aborted / failed 任一）。 */
  terminalHandled = false;

  constructor(private readonly deps: SinkDeps) {
    this.genId = deps.gen.id;
    this.deltaCoalescer = new DeltaCoalescer({
      windowMs: 100,
      write: async (p) => {
        await this.persistAndPublish('text.delta', p);
      },
    });
  }

  /** runtime AdapterEventSink 实现。 */
  readonly handle: AdapterEventSink = async <T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> => {
    switch (type) {
      case 'generation.started':
        await this.persistAndPublish('generation.started', payload as GenerationStartedPayload);
        // 5.5 竞态防护：abort 已赢得 CAS 时不得把 terminal 回退成 running。
        await this.deps.generationRepo.updateStatusIfActive(this.genId, 'running', { startedAt: new Date() });
        return;
      case 'message.started': {
        const started = payload as MessageStartedPayload;
        const row = await this.ensureMessageRow(started);
        // 5.5 竞态防护：Generation 已被终态（abort 赢）→ 不建行、不迁移、不落事件。
        if (row === undefined) return;
        await this.deps.generationRepo.updateStatusIfActive(this.genId, 'streaming');
        await this.persistAndPublish('message.started', started);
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
        // Tool Runtime 属第六关；事件仍持久化+广播保证 event log 完整（SSE 重放不缺口）。
        await this.persistAndPublish('tool.started', payload as ChatEventPayloadMap['tool.started']);
        return;
      case 'tool.completed':
        await this.persistAndPublish('tool.completed', payload as ChatEventPayloadMap['tool.completed']);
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
        );
        return;
    }
  };

  /** 连接阶段失败 / 终态兜底入口（外部调用：resolveRuntime 失败、stream 异常、EOF 无终态）。 */
  async handleError(code: string, message: string): Promise<void> {
    if (this.terminalHandled) return;
    const finishedAt = new Date().toISOString();
    const payload: GenerationErrorPayload = {
      generation_id: this.genId,
      status: 'failed',
      error: { code, message },
      finished_at: finishedAt,
    };
    const seq = await this.casTerminalWithEvent('failed', finishedAt, code, 'generation.error', payload, true);
    if (seq === null) {
      this.terminalHandled = true;
      return;
    }
    this.terminalHandled = true;
    this.deps.bus.publish(this.genId, { id: seq, event: 'generation.error', data: payload });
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
    this.deps.bus.publish(this.genId, { id: seq, event: 'generation.aborted', data: payload });
  }

  /**
   * 关键状态 + 事件同事务（先 INSERT generation_event 再 broadcast）。
   * 5.5 竞态防护：Generation 已被终态（abort 赢）时，后续 progressive 事件不再落库/广播
   * （终态事件由 CAS 专用路径处理，此处只防"终态后继续产出"）。
   */
  private async persistAndPublish<T extends ChatEventType>(type: T, payload: ChatEventPayloadMap[T]): Promise<void> {
    if (!(await this.isGenerationActive())) return;
    const row = await this.deps.eventRepo.appendNext(this.genId, type, payload);
    this.deps.bus.publish(this.genId, { id: row.seq, event: type, data: payload });
  }

  /** Generation 是否仍 active（非终态）。5.5 abort/complete 竞态下，终态后流事件不得再持久化。 */
  private async isGenerationActive(): Promise<boolean> {
    const gen = await this.deps.generationRepo.findById(this.genId);
    return gen !== undefined && ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus);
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
          authorKind: 'ai',
          agentId: this.deps.gen.agentId,
          role: 'assistant',
          contentType: 'text',
          content: payload.content,
          status: 'complete',
          createdAt: new Date(),
        });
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
      return row.seq;
    });
    if (seq === null) return;
    this.deps.bus.publish(this.genId, { id: seq, event: 'message.completed', data: payload });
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
      return row.seq;
    });
    if (seq === null) {
      this.terminalHandled = true;
      return;
    }
    this.terminalHandled = true;
    this.deps.bus.publish(this.genId, { id: seq, event: 'generation.completed', data: payload });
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

  /** 主链路编排（fire-and-forget 内部入口；捕获一切异常并记日志）。 */
  async run(generationId: string): Promise<void> {
    try {
      await this.execute(generationId);
    } catch (err) {
      this.deps.log?.error?.(
        `[lifecycle] generation ${generationId} unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async execute(generationId: string): Promise<void> {
    const gen = await this.deps.generationRepo.findById(generationId);
    if (gen === undefined || !ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) return; // 已终态 / 不存在

    const snapshot = gen.runtimeSnapshot as RuntimeSnapshot;
    const links = await this.deps.linkRepo.listInputsByGeneration(generationId);
    const request: NormalizedGenerateRequest = {
      generationId: gen.id,
      conversationId: gen.conversationId,
      agentId: gen.agentId ?? '',
      model: snapshot.model,
      systemPrompt: gen.systemPromptSnapshot,
      messages: links.map((l) => ({
        messageId: l.messageId,
        role: l.roleSnapshot as NormalizedInputMessage['role'],
        content: l.contentSnapshot,
        isTrigger: l.isTrigger,
      })),
      params: snapshot.params,
    };

    const sink = new GenerationLifecycleSink({
      tx: this.deps.tx,
      generationRepo: this.deps.generationRepo,
      linkRepo: this.deps.linkRepo,
      messageRepo: this.deps.messageRepo,
      usageRepo: this.deps.usageRepo,
      eventRepo: this.deps.eventRepo,
      bus: this.deps.bus,
      gen,
      request,
      log: this.deps.log,
    });

    // 解析 runtime（snapshot 感知；失败 → fail-closed，generation.error，不发出请求）
    let runtime: ChatRuntime;
    try {
      runtime = await this.deps.registry.get(snapshot.runtime_type, snapshot);
    } catch (err) {
      const envelope = mapProviderError(err);
      await sink.handleError(envelope.code, envelope.message);
      return;
    }

    // 5.5 Review A/B：generation-scoped run control——在真正 outbound 前注册本 generation 的
    // cancellation handle（runtime 实例 + abortController）。abort 赢得 DB CAS 后经共享
    // `GenerationRunRegistry.cancel` 立即本地取消（signal）并对**同一实际 runtime handle** 调 abort。
    // 持有 DB row lock / transaction 跨 Runtime 网络调用被禁止，这里不依赖任何 DB 锁。
    const abortController = new AbortController();
    this.deps.runRegistry.register(generationId, runtime, abortController);
    try {
      // 注册后再复查一次 Generation 仍 active（abort 可能已赢得 CAS → 本地取消 + 不发起 outbound；
      // 已注册 handle 若被 abort 取消，signal 已 aborted，runtime.stream 在 outbound 前拒绝）。
      const current = await this.deps.generationRepo.findById(generationId);
      if (current === undefined || !ACTIVE_GENERATION_STATUSES.includes(current.status as GenerationStatus)) {
        abortController.abort();
        return;
      }

      let result: StreamResult;
      try {
        result = await runtime.stream(request, { sink: sink.handle, signal: abortController.signal });
      } catch (err) {
        // stream() 契约不抛业务错误（连接失败归一化 StreamResult）；防御兜底。
        const envelope = mapProviderError(err);
        await sink.handleError(envelope.code, envelope.message);
        return;
      }

      // 连接阶段失败（流未建立，无 sink 事件）→ 补齐 generation.error 终态
      if (result.status === 'error' && !sink.terminalHandled) {
        await sink.handleError(result.error?.code ?? 'provider_error', result.error?.message ?? 'runtime error');
        return;
      }
      if (result.status === 'aborted' && !sink.terminalHandled) {
        await sink.handleAborted({
          generation_id: gen.id,
          status: 'aborted',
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
      this.deps.runRegistry.unregister(generationId);
    }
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
        if (seq !== null) recovered += 1;
      }
      cursor = page.next_cursor ?? undefined;
      if (cursor === undefined) break;
    }
    return recovered;
  }
}
