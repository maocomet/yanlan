import { and, asc, eq, gt, lt, sql, inArray } from 'drizzle-orm';
import { generation, generationEvent } from '../db/schema/index.js';
import { AppError } from '../errors/AppError.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** generation_event 行（第二关 §5.22 / 第三关 §3.8 SSE 事件日志）。 */
export type GenerationEventRow = typeof generationEvent.$inferSelect;

/** append 入参：seq/event_type/payload（id 与 created_at 由仓储生成）。 */
export interface GenerationEventAppendInput {
  generationId: string;
  seq: number;
  eventType: string;
  payload: unknown;
}

/**
 * GenerationEventRepository：SSE 断线重放的结构性支撑（第二关 §5.22）。
 * - `appendNext(generation_id, event_type, payload)`：**原子分配 seq**（事务 + generation 行锁，
 *   4.8 review 并发边界修复，正式写入路径使用）。
 * - `append(generation_id, seq, event_type, payload)`：显式 seq 追加（仅供测试 fixture /
 *   明确需要指定 seq 的基础设施场景，不作为正式 StreamEventWriter 写入路径）。
 * - `listAfter(generation_id, seq)`：按 `generation_id + seq` 顺序读取，`seq > n`（Last-Event-ID / after_seq 重放）。
 * - `pruneBefore(generation_id, seq)`：按序裁剪某 Generation 的旧事件。
 * - `deleteExpired(before)`：按 created_at 保留窗口清理（维护任务，第二关 §5.22）。
 * `UNIQUE(generation_id, seq)` 由 DB 保留作为最终防线。
 */
export class GenerationEventRepository extends BaseRepository {
  /**
   * 原子分配 seq 并追加事件：
   * 1. 开启事务；
   * 2. 对 `generation` 行 `SELECT ... FOR UPDATE`（同一 generation 的 seq 分配被行锁串行化，
   *    锁持有至事务提交；generation 不存在 → 明确失败）；
   * 3. 锁获得后读取该 generation 当前 `max(seq)`；
   * 4. 分配 `max + 1`；
   * 5. 同一事务内 INSERT `generation_event`，返回实际落库 row。
   * 并发 writer/append 对同一 generation 时后到者会读到前者提交后的 max+1，seq 单调唯一。
   */
  async appendNext(generationId: string, eventType: string, payload: unknown): Promise<GenerationEventRow> {
    return this.db.transaction(async (tx) => {
      const [gen] = await tx
        .select({ id: generation.id })
        .from(generation)
        .where(eq(generation.id, generationId))
        .for('update');
      if (gen === undefined) {
        throw new AppError('not_found', { message: `Generation ${generationId} 不存在，无法追加事件` });
      }
      const [maxRow] = await tx
        .select({ max: sql<number>`coalesce(max(${generationEvent.seq}), 0)` })
        .from(generationEvent)
        .where(eq(generationEvent.generationId, generationId));
      const seq = Number(maxRow?.max ?? 0) + 1;
      const [row] = await tx
        .insert(generationEvent)
        .values({
          id: ulid(),
          generationId,
          seq,
          eventType,
          payload: payload as Record<string, unknown>,
          createdAt: new Date(),
        })
        .returning();
      return row!;
    });
  }

  async append(input: GenerationEventAppendInput): Promise<GenerationEventRow> {
    const [row] = await this.db
      .insert(generationEvent)
      .values({
        id: ulid(),
        generationId: input.generationId,
        seq: input.seq,
        eventType: input.eventType,
        payload: input.payload as Record<string, unknown>,
        createdAt: new Date(),
      })
      .returning();
    return row!;
  }

  /** 某 Generation 全部事件，按 seq 升序（完整日志）。 */
  async listByGeneration(generationId: string): Promise<GenerationEventRow[]> {
    return this.db
      .select()
      .from(generationEvent)
      .where(eq(generationEvent.generationId, generationId))
      .orderBy(asc(generationEvent.seq));
  }

  /** 某 Generation 中 `seq > n` 的事件，按 seq 升序（重放源）。 */
  async listAfter(generationId: string, seq: number, limit?: number): Promise<GenerationEventRow[]> {
    return this.db
      .select()
      .from(generationEvent)
      .where(and(eq(generationEvent.generationId, generationId), gt(generationEvent.seq, seq)))
      .orderBy(asc(generationEvent.seq))
      .limit(limit ?? 2147483647);
  }

  async listHistoryByGenerations(generationIds: string[]): Promise<GenerationEventRow[]> {
    if (generationIds.length === 0) return [];
    return this.db.select().from(generationEvent)
      .where(and(inArray(generationEvent.generationId, generationIds), gt(generationEvent.seq, 0)))
      .orderBy(asc(generationEvent.seq));
  }

  /** 某 Generation 的当前最大 seq（`next seq` 分配辅助；无事件返回 0）。 */
  async maxSeq(generationId: string): Promise<number> {
    const [row] = await this.db
      .select({ max: sql<number>`coalesce(max(${generationEvent.seq}), 0)` })
      .from(generationEvent)
      .where(eq(generationEvent.generationId, generationId));
    return Number(row?.max ?? 0);
  }

  /** 按序裁剪：删除某 Generation 中 `seq < n` 的事件，返回删除条数。 */
  async pruneBefore(generationId: string, seq: number): Promise<number> {
    const rows = await this.db
      .delete(generationEvent)
      .where(and(eq(generationEvent.generationId, generationId), lt(generationEvent.seq, seq)))
      .returning({ id: generationEvent.id });
    return rows.length;
  }

  /** 保留窗口清理：删除 `created_at < before` 的全部事件（跨 Generation），返回删除条数。 */
  async deleteExpired(before: Date): Promise<number> {
    const rows = await this.db
      .delete(generationEvent)
      .where(lt(generationEvent.createdAt, before))
      .returning({ id: generationEvent.id });
    return rows.length;
  }

  /** 某 Generation 事件计数（测试/调试）。 */
  async countByGeneration(generationId: string): Promise<number> {
    const rows = await this.db
      .select({ id: generationEvent.id })
      .from(generationEvent)
      .where(eq(generationEvent.generationId, generationId));
    return rows.length;
  }
}
