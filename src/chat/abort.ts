import type { GenerationAbortedPayload } from '../events/types.js';
import { AppError } from '../errors/AppError.js';
import type { TransactionManager } from '../db/db.js';
import {
  ACTIVE_GENERATION_STATUSES,
  GenerationEventRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageRepository,
  ToolCallRepository,
  type GenerationStatus,
} from '../repository/index.js';
import { GenerationEventBus } from '../sse/live-bus.js';
import { GenerationRunRegistry } from './run-registry.js';
import type { LifecycleLogger } from './lifecycle.js';

/**
 * 5.5 Generation abort 服务（顺序书 §5.5 / 第三关 §6.4 / 第二关 §3.8.3）。
 *
 * 语义：
 * - **幂等**：对任何终态（completed / failed / aborted）重复调用返回当前状态，不补事件、
 *   不调 runtime.abort；只有 active（pending/running/streaming）才发起中止。
 * - **中止顺序（控制权来自 DB terminal CAS，消除 race，顺序书 §13.6）**：
 *   1. `UPDATE generation SET status='aborted', finished_at=... WHERE id=... AND status IN (active)`
 *      （条件更新 / CAS）——谁先 active → terminal 谁赢；
 *   2. **仅当 CAS 成功（abort 赢）**→ 同一事务内最终化仍 streaming 的 assistant 消息（标 error）
 *      + append `generation.aborted` 事件（先 durable 再 publish）→ 再 best-effort `runtime.abort()`；
 *   3. **CAS 失败（complete/failed 已赢）**→ 幂等返回当前终态，**不**补 `generation.aborted`，
 *      不出现双终态（terminal guard 由 CAS 行级保证）。
 * - **abort 与 usage**：aborted 不写 `generation_usage`（顺序书 §13.7 默认语义）。
 * - **abort 后 Trigger**：aborted 的 Generation 无 completed 状态，其 trigger 下轮仍算未答复。
 */
export interface GenerationAbortDeps {
  tx: TransactionManager;
  generationRepo: Pick<GenerationRepository, 'findById'>;
  bus: GenerationEventBus;
  /**
   * 5.5 Review A/B：generation-scoped run control（executor 在 outbound 前注册；abort 取消同一 handle）。
   * **必须与 GenerationLifecycleService 共享同一 registry 实例**。
   */
  runRegistry: GenerationRunRegistry;
  /**
   * 6.1：abort 事务内把本代 running tool_call 行 → cancelled（与 generation.aborted 同事务）。
   * 生产 composition root 注入；测试直接构造 abort service 时必须提供。
   */
  toolCallRepo: ToolCallRepository;
  log?: Partial<LifecycleLogger>;
}

export interface GenerationAbortResult {
  generationId: string;
  /** 调用后当前状态（active 被中止 → 'aborted'；已终态 → 原终态）。 */
  status: GenerationStatus;
  /** 是否本次调用真正执行了中止（CAS 胜出）；false = 幂等返回（已终态 / 竞态输）。 */
  aborted: boolean;
}

export class GenerationAbortService {
  constructor(private readonly deps: GenerationAbortDeps) {}

  /**
   * 幂等中止。返回当前状态；找不到 Generation → 404。
   * 竞态：abort 与 complete/failed 并发时，CAS 只让一方胜出、终态唯一。
   */
  /** Wakeup cancellation may be requested by another instance that already won terminal CAS. */
  async cancelWakeup(generationId:string):Promise<void>{
    const gen=await this.deps.generationRepo.findById(generationId);
    if(!(gen?.runtimeSnapshot as {wakeup?:unknown}|undefined)?.wakeup)return;
    await this.abort(generationId);
    await this.cancelActiveRun(generationId);
  }

  async abort(generationId: string): Promise<GenerationAbortResult> {
    const gen = await this.deps.generationRepo.findById(generationId);
    if (gen === undefined) {
      throw new AppError('not_found', { message: `Generation ${generationId} 不存在` });
    }
    // 幂等：任何终态重复调用返回当前状态（不 CAS、不补事件、不调 runtime）。
    if (!ACTIVE_GENERATION_STATUSES.includes(gen.status as GenerationStatus)) {
      return { generationId, status: gen.status as GenerationStatus, aborted: false };
    }

    const finishedAt = new Date();
    const payload: GenerationAbortedPayload = {
      generation_id: generationId,
      status: 'aborted',
      finished_at: finishedAt.toISOString(),
    };

    // 同一事务：先取 generation 行锁（与 5.4 sink 的 ensureMessageRow / completeMessage 共享，串行化
    // "abort 裁决 vs 继续产出"，避免消息行在 abort 之后被创建 / message.completed 落在 aborted 之后）
    // → CAS aborted → 最终化未完成消息（markPartials）→ append generation.aborted
    // （先 durable 再 publish；无"事件已发、状态未落库"窗口）。
    const seq = await this.deps.tx.tx(async (client) => {
      const genRepo = new GenerationRepository(client);
      const locked = await genRepo.lockById(generationId);
      if (locked === undefined) return null; // 已不存在（理论不可达，findById 已存在）
      const updated = await genRepo.casTerminal(generationId, 'aborted', finishedAt);
      if (updated === undefined) return null; // complete/failed 已赢 → abort 幂等返回当前终态，不补事件

      // 已产出事件保留；仍 streaming 的 assistant 消息最终化为 error（客户端收到终态时状态已落定）。
      // 同会话 single-active：streaming 的 assistant 消息只属于本 Generation（含 in-flight 无 output link 的）。
      const msgRepo = new MessageRepository(client);
      const streaming = await msgRepo.listStreamingByConversation(gen.conversationId);
      for (const m of streaming) {
        await msgRepo.markStreamingAsError(m.id);
      }

      // 6.1：running tool_call 行 → cancelled（与 generation.aborted 同事务；已 completed 保留）。
      // abort 后的 in-flight 工具行终态由本事务裁决，不依赖迟到的 tool.completed（已被 active guard 抑制）。
      await new ToolCallRepository(client).cancelRunningByGeneration(generationId, finishedAt);

      if ((gen.runtimeSnapshot as { runtime_type?: unknown } | null)?.runtime_type === 'kiro-cli') {
        const kiroRunRepo = new KiroGenerationRunRepository(client);
        const kiroRun = await kiroRunRepo.findByGeneration(generationId);
        const invalidateOnAbort = kiroRun?.status === 'running';
        if (kiroRun !== undefined) {
          await kiroRunRepo.update(generationId, {
            status: 'aborted',
            errorCode: null,
            lastSeenAt: finishedAt,
            updatedAt: finishedAt,
          });
        }
        await new KiroSessionBindingRepository(client).finishIfActive(gen.conversationId, generationId, {
          ...(invalidateOnAbort ? { kiroSessionId: null, status: 'invalidated' as const } : { status: 'idle' as const }),
          processId: null,
          activeGenerationId: null,
          lastSeenAt: finishedAt,
          updatedAt: finishedAt,
        });
      }

      const evtRepo = new GenerationEventRepository(client);
      const row = await evtRepo.appendNext(generationId, 'generation.aborted', payload);
      return row.seq;
    });

    if (seq === null) {
      // 竞态输：重读当前终态返回（不补 aborted 事件）。
      const cur = await this.deps.generationRepo.findById(generationId);
      return { generationId, status: (cur?.status as GenerationStatus) ?? 'aborted', aborted: false };
    }

    this.deps.bus.publish(generationId, { id: seq, event: 'generation.aborted', data: payload });

    // 5.5 Review A/B：abort CAS 赢 → 本地 cancel + 对**同一实际 runtime handle** 调 abort + cleanup。
    // 不依赖 registry 新实例 + 远程 POST /abort 偶然可用（非 External Runtime 无法靠新实例取消）。
    await this.cancelActiveRun(generationId);

    return { generationId, status: 'aborted', aborted: true };
  }

  /**
   * 取消 generation-scoped run control（顺序书 §5.5：仅 abort 赢后才执行）：
   * 1. 本地 cancel——触发 executor 注册时传给 `runtime.stream` 的 signal（runtime 在真正 outbound 前
   *    检查已 aborted → 不创建新运行；流中 aborted → 中断读取并产出唯一 `generation.aborted`）；
   * 2. 对该**实际** runtime handle best-effort `abort()`（同一实例；非 External 也能取消本进程运行）；
   * 3. cleanup（terminal 后清理 handle；executor finally 亦幂等清理）。
   * 失败仅记日志，不阻塞 abort 结果。
   */
  private async cancelActiveRun(generationId: string): Promise<void> {
    const run = this.deps.runRegistry.get(generationId);
    if (run === undefined) return;
    run.abortController.abort();
    try {
      await run.runtime.abort(generationId);
    } catch (err) {
      this.deps.log?.warn?.(
        `[abort] generation ${generationId} runtime.abort() best-effort failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.deps.runRegistry.unregister(generationId);
  }
}
