import{freezeToolTranscript}from'../context/tool-transcript.js';
import { and, asc, eq, sql, inArray, isNull } from 'drizzle-orm';
import { toolCall } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** tool_call 行（第二关 §5.15 / 第三关 §6.7）。 */
export type ToolCallRow = typeof toolCall.$inferSelect;
export type ToolCallNew = typeof toolCall.$inferInsert;

export type ToolCallStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * ToolCallRepository：工具调用聚合（`UNIQUE(generation_id, call_seq)`）。
 * 执行逻辑归 Tool Runtime；本层只做数据访问。
 */
export class ToolCallRepository extends BaseRepository {
  async create(input: ToolCallNew): Promise<ToolCallRow> {
    const [row] = await this.db
      .insert(toolCall)
      .values({
        id: input.id ?? ulid(),
        generationId: input.generationId,
        callSeq: input.callSeq,
        toolName: input.toolName,
        toolKind: input.toolKind,
        mcpServerId: input.mcpServerId,
        arguments: input.arguments ?? {},
        result: input.result,
        modelResult:input.modelResult,
        errorCode: input.errorCode,
        errorDetail: input.errorDetail,
        status: input.status ?? 'pending',
        idempotencyKey: input.idempotencyKey,
        parentCallId: input.parentCallId,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<ToolCallRow | undefined> {
    const [row] = await this.db.select().from(toolCall).where(eq(toolCall.id, id)).limit(1);
    return row;
  }

  /** 某 Generation 的全部工具调用，按 call_seq 升序。 */
  async listByGeneration(generationId: string): Promise<ToolCallRow[]> {
    return this.db
      .select()
      .from(toolCall)
      .where(eq(toolCall.generationId, generationId))
      .orderBy(asc(toolCall.callSeq));
  }

  async listHistoryByGenerations(generationIds: string[]): Promise<ToolCallRow[]> {
    if (generationIds.length === 0) return [];
    return this.db.select().from(toolCall)
      .where(and(inArray(toolCall.generationId, generationIds), isNull(toolCall.parentCallId)))
      .orderBy(asc(toolCall.callSeq));
  }

  /** 状态迁移（含完成/失败结果回写）。 */
  async updateStatus(
    id: string,
    status: ToolCallStatus,
    patch: Partial<Pick<ToolCallNew, 'result' | 'modelResult' | 'errorCode' | 'errorDetail' | 'startedAt' | 'finishedAt'>> = {},
  ): Promise<ToolCallRow | undefined> {
    const [row] = await this.db
      .update(toolCall)
      .set({ status, ...patch })
      .where(eq(toolCall.id, id))
      .returning();
    return row;
  }

  /** 下一 call_seq（MAX+1；`UNIQUE(generation_id, call_seq)` 兜底并发）。 */
  async nextCallSeq(generationId: string): Promise<number> {
    const [row] = await this.db
      .select({ max: sql<number>`coalesce(max(${toolCall.callSeq}), 0)` })
      .from(toolCall)
      .where(eq(toolCall.generationId, generationId));
    return Number(row?.max ?? 0) + 1;
  }

  /** 6.1 幂等去重查询：同 generation + 同 idempotency_key 的 completed 行（重复触发复用结果）。 */
  async findCompletedByKey(generationId: string, idempotencyKey: string): Promise<ToolCallRow | undefined> {
    const [row] = await this.db
      .select()
      .from(toolCall)
      .where(
        and(
          eq(toolCall.generationId, generationId),
          eq(toolCall.idempotencyKey, idempotencyKey),
          eq(toolCall.status, 'completed'),
        ),
      )
      .limit(1);
    return row;
  }

  /**
   * 6.1 条件终态：仅 `running` 行可终态（abort 已把行标 `cancelled` → 不覆盖，防竞态）。
   * 返回 undefined 表示行不存在 / 非 running（已终态或已取消）。
   */
  async finalizeIfRunning(
    id: string,
    status: 'completed' | 'failed' | 'cancelled',
    patch: Partial<Pick<ToolCallNew, 'result' | 'modelResult' | 'errorCode' | 'errorDetail' | 'finishedAt'>> = {},
  ): Promise<ToolCallRow | undefined> {
    const [row] = await this.db
      .update(toolCall)
      .set({ status, ...patch })
      .where(and(eq(toolCall.id, id), eq(toolCall.status, 'running')))
      .returning();
    return row;
  }

  /**
   * 6.1 abort：把本代 `running` 工具行 → `cancelled`（与 `generation.aborted` 同事务）。
   * 返回受影响行数；已完成（completed/failed）行保留不动。
   */
  async cancelRunningByGeneration(generationId: string, finishedAt: Date): Promise<number> {
    const rows = await this.db
      .update(toolCall)
      .set({ status: 'cancelled', finishedAt })
      .where(and(eq(toolCall.generationId, generationId), eq(toolCall.status, 'running')))
      .returning({ id: toolCall.id });
    await freezeToolTranscript(this.db,generationId);
    return rows.length;
  }

  /** 硬删除（仅测试/运维）。 */
  async deleteByGeneration(generationId: string): Promise<number> {
    const rows = await this.db
      .delete(toolCall)
      .where(eq(toolCall.generationId, generationId))
      .returning({ id: toolCall.id });
    return rows.length;
  }

  async countByGeneration(generationId: string): Promise<number> {
    const rows = await this.db
      .select({ id: toolCall.id })
      .from(toolCall)
      .where(and(eq(toolCall.generationId, generationId)));
    return rows.length;
  }
}
