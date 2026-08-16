import { and, asc, eq, gt, lt, sql } from 'drizzle-orm';
import { generationEvent } from '../db/schema/index.js';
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
 * - `append(generation_id, seq, event_type, payload)`：追加事件（关键状态事件先写库再 emit）。
 * - `listAfter(generation_id, seq)`：按 `generation_id + seq` 顺序读取，`seq > n`（Last-Event-ID / after_seq 重放）。
 * - `pruneBefore(generation_id, seq)`：按序裁剪某 Generation 的旧事件。
 * - `deleteExpired(before)`：按 created_at 保留窗口清理（维护任务，第二关 §5.22）。
 * `UNIQUE(generation_id, seq)` 由 DB 保证 seq 单调唯一。
 */
export class GenerationEventRepository extends BaseRepository {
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
  async listAfter(generationId: string, seq: number): Promise<GenerationEventRow[]> {
    return this.db
      .select()
      .from(generationEvent)
      .where(and(eq(generationEvent.generationId, generationId), gt(generationEvent.seq, seq)))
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
