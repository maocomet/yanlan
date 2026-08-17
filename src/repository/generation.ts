import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { generation } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** generation 行（第二关 §5.9 / 第三关 §6.1）。 */
export type GenerationRow = typeof generation.$inferSelect;
export type GenerationNew = typeof generation.$inferInsert;

/** Generation 状态（第二关 CHECK 枚举）。 */
export const GENERATION_STATUSES = ['pending', 'running', 'streaming', 'completed', 'failed', 'aborted'] as const;
export type GenerationStatus = (typeof GENERATION_STATUSES)[number];

/** active Generation = pending / running / streaming（第三关 §6.1 / 第二关 partial unique index）。 */
export const ACTIVE_GENERATION_STATUSES: GenerationStatus[] = ['pending', 'running', 'streaming'];

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200);
}

/**
 * GenerationRepository：generation 聚合 CRUD + 状态扫描 + 单会话 active 查询。
 * single active Generation 的唯一性由 DB partial unique index 兜底（约束冲突上层映射 409，
 * 本层不捕获——4.6 只做数据访问）。
 */
export class GenerationRepository extends BaseRepository {
  async create(input: GenerationNew): Promise<GenerationRow> {
    const ts = new Date();
    const [row] = await this.db
      .insert(generation)
      .values({
        id: input.id ?? ulid(),
        conversationId: input.conversationId,
        agentId: input.agentId,
        runtimeConfigId: input.runtimeConfigId,
        runtimeSnapshot: input.runtimeSnapshot,
        systemPromptSnapshot: input.systemPromptSnapshot,
        status: input.status ?? 'pending',
        parentGenerationId: input.parentGenerationId,
        errorCode: input.errorCode,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        createdAt: input.createdAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<GenerationRow | undefined> {
    const [row] = await this.db.select().from(generation).where(eq(generation.id, id)).limit(1);
    return row;
  }

  /** 按状态扫描（任务书 4.6：Generation 按状态扫描），升序返回。 */
  async findByStatus(statuses: GenerationStatus[], opts: PageOptions = {}): Promise<Page<GenerationRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor = opts.cursor;
    const rows = await this.db
      .select()
      .from(generation)
      .where(
        and(
          inArray(generation.status, statuses),
          cursor !== undefined && cursor !== '' ? gt(generation.id, cursor) : undefined,
        ),
      )
      .orderBy(asc(generation.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    return { items, next_cursor: hasMore ? (items.at(-1)?.id ?? null) : null };
  }

  /**
   * 某会话全部 **completed** Generation，按 `(created_at, id)` 升序（因果轮次序）。
   * ContextAssembler 历史重建遍历过去 completed Generation（第三关 §6.8 / 顺序书 5.2）。
   */
  async listCompletedByConversation(conversationId: string): Promise<GenerationRow[]> {
    return this.db
      .select()
      .from(generation)
      .where(and(eq(generation.conversationId, conversationId), eq(generation.status, 'completed')))
      .orderBy(asc(generation.createdAt), asc(generation.id));
  }

  /** 单会话 active Generation（pending/running/streaming），供并发检查预检。 */
  async findActiveByConversation(conversationId: string): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(generation)
      .where(and(eq(generation.conversationId, conversationId), inArray(generation.status, ACTIVE_GENERATION_STATUSES)))
      .limit(1);
    return row;
  }

  /** 某会话全部 Generation（最新在前）。 */
  async listByConversation(conversationId: string, opts: PageOptions = {}): Promise<Page<GenerationRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor = opts.cursor;
    const rows = await this.db
      .select()
      .from(generation)
      .where(
        and(
          eq(generation.conversationId, conversationId),
          cursor !== undefined && cursor !== '' ? gt(generation.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(generation.createdAt))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    return { items, next_cursor: hasMore ? (items.at(-1)?.id ?? null) : null };
  }

  /** 状态迁移（更新 status，可带 startedAt/finishedAt/errorCode 等）。 */
  async updateStatus(
    id: string,
    status: GenerationStatus,
    patch: Partial<Pick<GenerationNew, 'errorCode' | 'startedAt' | 'finishedAt'>> = {},
  ): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .update(generation)
      .set({ status, ...patch })
      .where(eq(generation.id, id))
      .returning();
    return row;
  }

  /**
   * terminal CAS（5.4 编排 / 5.5 abort 竞态裁决）：仅当当前状态仍为 active
   * （pending/running/streaming）时迁移为 terminal（completed / failed / aborted），
   * 返回更新后的行；已是 terminal → 返回 undefined（不产生双终态）。
   * 并发写终态只允许一方胜出（行级条件更新）。
   */
  async casTerminal(
    id: string,
    status: 'completed' | 'failed' | 'aborted',
    finishedAt: Date,
    errorCode?: string,
  ): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .update(generation)
      .set({ status, finishedAt, ...(errorCode !== undefined ? { errorCode } : {}) })
      .where(and(eq(generation.id, id), inArray(generation.status, ACTIVE_GENERATION_STATUSES)))
      .returning();
    return row;
  }

  /** 按状态计数（状态扫描辅助）。 */
  async countByStatus(statuses: GenerationStatus[]): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(generation)
      .where(inArray(generation.status, statuses));
    return Number(row?.n ?? 0);
  }

  /** 硬删除（仅测试/运维；FK CASCADE 连带 event/link/usage/tool_call）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(generation).where(eq(generation.id, id)).returning({ id: generation.id });
    return row !== undefined;
  }
}
