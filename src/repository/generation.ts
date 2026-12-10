import{freezeToolTranscript}from'../context/tool-transcript.js';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { EpochHistoryBoundary } from '../rotation/epoch.js';
import { generation, generationMessageLink } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** generation 行（第二关 §5.9 / 第三关 §6.1）。 */
export type GenerationRow = typeof generation.$inferSelect;
export type GenerationNew = typeof generation.$inferInsert;
export type HistoryGenerationRow = Pick<GenerationRow, 'id' | 'createdAt' | 'status' | 'runtimeSnapshot' | 'contextTranscript'>;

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

function epochIdQuery(conversationId: string, epoch: EpochHistoryBoundary | null | undefined) {
  return epoch === undefined ? sql`coalesce((SELECT current_epoch_id FROM conversation WHERE id = ${conversationId}), '')`
    : sql`${epoch?.id ?? ''}`;
}

function epochBasisQuery(conversationId: string, epoch: EpochHistoryBoundary | null | undefined) {
  return epoch === undefined ? sql`
    SELECT jsonb_array_elements_text(e.basis_generation_ids) AS id
    FROM context_epoch_v1 e JOIN conversation c ON c.current_epoch_id = e.id
    WHERE c.id = ${conversationId}
  ` : sql`SELECT unnest(${sql.param(epoch?.basis_generation_ids ?? [])}::text[]) AS id`;
}

/**
 * Frozen bodies are never inspected during candidate discovery. Use a separate
 * branch for rows that predate the projection so backfill can run alongside reads.
 */
export function generationHistoryCandidates(
  conversationId: string, triggerIds: string[], epoch?: EpochHistoryBoundary | null,
) {
  return sql`
    SELECT l.generation_id AS id FROM generation_message_link l
    WHERE l.is_trigger AND l.message_id = ANY(${sql.param(triggerIds)}::text[])
    UNION
    ${epochBasisQuery(conversationId, epoch)}
    UNION
    SELECT id FROM generation
    WHERE conversation_id = ${conversationId} AND context_indexed
      AND (context_is_wakeup OR context_is_shared_reading)
      AND coalesce(context_epoch_id, '') = ${epochIdQuery(conversationId, epoch)}
    UNION
    SELECT id FROM generation
    WHERE conversation_id = ${conversationId} AND NOT context_indexed
  `;
}

/**
 * GenerationRepository：generation 聚合 CRUD + 状态扫描 + 单会话 active 查询。
 * single active Generation 的唯一性由 DB partial unique index 兜底（约束冲突上层映射 409，
 * 本层不捕获——4.6 只做数据访问）。
 */
export class GenerationRepository extends BaseRepository {
  async create(input: Omit<GenerationNew, 'createdAt'> & { createdAt?: Date }): Promise<GenerationRow> {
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
        createdAt: (input.createdAt ?? sql`clock_timestamp()`) as unknown as Date,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<GenerationRow | undefined> {
    const [row] = await this.db.select().from(generation).where(eq(generation.id, id)).limit(1);
    return row;
  }

  /**
   * 事务内锁 generation 行（`SELECT ... FOR UPDATE`）。5.5 abort 与 5.4 sink 的
   * ensureMessageRow / completeMessage 共享该行锁串行化"终态裁决 vs 继续产出"，
   * 消除 abort 后仍落 progressive 事件 / 仍创建消息行的竞态。
   */
  async lockById(id: string): Promise<GenerationRow | undefined> {
    const [row] = await this.db.select().from(generation).where(eq(generation.id, id)).for('update');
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
  async listCompletedByConversation(conversationId: string, triggerIds?: string[], recentLimit?: number): Promise<GenerationRow[]> {
    const query = this.db.select().from(generation).where(this.historySelection(conversationId, undefined, triggerIds));
    if (recentLimit !== undefined) {
      return (await query.orderBy(desc(generation.createdAt), desc(generation.id)).limit(Math.max(1, Math.min(8, recentLimit)))).reverse();
    }
    return query.orderBy(asc(generation.createdAt), asc(generation.id));
  }

  /** Read only the fields used to reconstruct history. Older input copies remain in the audit snapshot. */
  async listHistoryByConversation(
    conversationId: string, triggerIds?: string[], boundary?: EpochHistoryBoundary | null,
  ): Promise<HistoryGenerationRow[]> {
    const snapshot = generation.runtimeSnapshot;
    const linkedMessages = this.db.select({ messageId: generationMessageLink.messageId })
      .from(generationMessageLink)
      .where(and(eq(generationMessageLink.generationId, generation.id), sql`
        (${generationMessageLink.direction} = 'output' OR (${generationMessageLink.direction} = 'input' AND ${generationMessageLink.isTrigger}))
      `));
    const internalTrigger = sql`(item.value->>'messageId' IN (
      'wakeup:' || (source.wakeup->>'runId'),
      'reading-trigger:' || (source.reading->>'workId')
    ))`;
    const projectedSnapshot = sql<GenerationRow['runtimeSnapshot']>`(
        SELECT jsonb_build_object(
          'runtime_type', source.runtime_type,
          'call_event_prefix', source.call_event_prefix,
          'memory_recall', source.memory_recall,
          'context_epoch_id', source.context_epoch_id,
          'reading', source.reading,
          'wakeup', source.wakeup,
          'context_messages', coalesce((
            SELECT jsonb_agg(
              CASE WHEN ${internalTrigger} THEN item.value
              ELSE jsonb_build_object(
                'messageId', item.value->'messageId',
                'sourceContent', item.value->'sourceContent',
                'timeContext', item.value->'timeContext'
              ) END ORDER BY item.ordinality
            )
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(source.context_messages) = 'array'
                THEN source.context_messages ELSE '[]'::jsonb END
            ) WITH ORDINALITY AS item(value, ordinality)
            WHERE ${internalTrigger} OR item.value->>'messageId' IN (${linkedMessages})
          ), '[]'::jsonb)
        )
        FROM jsonb_to_record(${snapshot}) AS source(
          runtime_type jsonb, call_event_prefix jsonb, memory_recall jsonb, context_epoch_id jsonb,
          reading jsonb, wakeup jsonb, context_messages jsonb
        )
      )`;
    const scope = this.historyScope(conversationId, boundary, triggerIds);
    if (triggerIds === undefined) {
      return this.db.select({
        id: generation.id,
        createdAt: generation.createdAt,
        status: generation.status,
        contextTranscript: generation.contextTranscript,
        runtimeSnapshot: projectedSnapshot,
      }).from(generation).where(scope).orderBy(asc(generation.createdAt), asc(generation.id));
    }

    const result = await this.db.execute<Omit<HistoryGenerationRow, 'createdAt'> & { createdAt: string }>(sql`
      WITH candidates AS MATERIALIZED (${generationHistoryCandidates(conversationId, triggerIds, boundary)})
      SELECT qualified.* FROM candidates
      CROSS JOIN LATERAL (
        SELECT generation.id, generation.created_at AS "createdAt", generation.status,
          generation.context_transcript AS "contextTranscript", ${projectedSnapshot} AS "runtimeSnapshot"
        FROM generation
        WHERE generation.id = candidates.id AND ${scope}
        LIMIT 1
      ) AS qualified
      ORDER BY qualified."createdAt", qualified.id
    `);
    return result.rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }));
  }

  private historySelection(
    conversationId: string, epoch: EpochHistoryBoundary | null | undefined, triggerIds?: string[],
  ) {
    const scope = this.historyScope(conversationId, epoch, triggerIds);
    if (triggerIds === undefined) return scope;
    // LIMIT prevents PostgreSQL from pushing JSON predicates down into a scan
    // over archived rows before the candidate IDs have been joined.
    return sql`${generation.id} IN (
      WITH candidates AS MATERIALIZED (${generationHistoryCandidates(conversationId, triggerIds, epoch)})
      SELECT qualified.id FROM candidates
      CROSS JOIN LATERAL (
        SELECT generation.id FROM generation
        WHERE generation.id = candidates.id AND ${scope}
        LIMIT 1
      ) AS qualified
    )`;
  }

  private historyScope(conversationId: string, epoch: EpochHistoryBoundary | null | undefined, triggerIds?: string[]) {
    const snapshot = generation.runtimeSnapshot;
    const contextEpoch = sql`(
      coalesce(${snapshot}->>'context_epoch_id','') = ${epochIdQuery(conversationId, epoch)}
      OR ${generation.id} IN (${epochBasisQuery(conversationId, epoch)})
    )`;
    const hasWakeup = sql`${snapshot} ? 'wakeup'`;
    const wakeupVisible = sql`(
      EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=${generation.id})
      OR EXISTS(
        SELECT 1 FROM generation_message_link o JOIN message m ON m.id=o.message_id
        WHERE o.generation_id=${generation.id} AND o.direction='output' AND NOT m.hidden AND m.deleted_at IS NULL
      )
    )`;
    const linkedRound = sql`(CASE WHEN ${hasWakeup} THEN ${contextEpoch} AND ${wakeupVisible} ELSE true END)`;
    // CASE avoids examining full archived snapshots for turn selection or background visibility.
    const eligible = triggerIds === undefined ? linkedRound : sql`
      CASE WHEN EXISTS (
        SELECT 1 FROM generation_message_link scoped
        WHERE scoped.generation_id=${generation.id} AND scoped.is_trigger
          AND scoped.message_id = ANY(${sql.param(triggerIds)}::text[])
      ) THEN ${linkedRound}
      WHEN ${contextEpoch} THEN
        CASE WHEN ${hasWakeup} THEN ${wakeupVisible}
        ELSE ${snapshot}#>>'{reading,sharedConversation}'='true' END
      ELSE false END
    `;
    return and(
      eq(generation.conversationId, conversationId),
      inArray(generation.status, ['completed', 'failed', 'aborted']),
      sql`CASE WHEN ${eligible} THEN
        (${snapshot}->>'runtime_type' = 'external' OR NOT EXISTS (
          SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id
          LEFT JOIN chat_turn_selection s ON s.message_id=l.message_id
          WHERE l.generation_id=${generation.id} AND l.direction='input' AND l.is_trigger=true
          AND (m.content IS DISTINCT FROM l.content_snapshot OR
            (s.message_id IS NOT NULL AND s.generation_id<>${generation.id}) OR
            (s.message_id IS NULL AND EXISTS (
              SELECT 1 FROM generation_message_link n JOIN generation newer ON newer.id=n.generation_id
              WHERE n.message_id=l.message_id AND n.direction='input' AND n.is_trigger=true
                AND newer.status='completed' AND (newer.created_at,newer.id)>(${generation.createdAt},${generation.id})
            )))
        ))
      ELSE false END`,
    );
  }

  async isPublic(id:string){return (await this.db.execute(sql`SELECT id FROM generation WHERE id=${id} AND coalesce(runtime_snapshot#>>'{reading,sharedConversation}','false')<>'true' AND (NOT(runtime_snapshot ? 'wakeup') OR EXISTS(SELECT 1 FROM wakeup_run_v1 r WHERE r.generation_id=generation.id AND r.decision='send' AND r.status IN ('running','sent')))`)).rows.length>0;}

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
          sql`coalesce(${generation.runtimeSnapshot}#>>'{reading,sharedConversation}','false')<>'true'`,
          sql`(NOT(${generation.runtimeSnapshot} ? 'wakeup') OR EXISTS(SELECT 1 FROM wakeup_run_v1 w WHERE w.generation_id=${generation.id} AND w.decision='send' AND w.status IN ('running','sent')))` ,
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
   * 仅当仍 active（pending/running/streaming）时的状态迁移（5.5 竞态防护）：
   * abort 赢得 CAS 后，sink 的 running/streaming 迁移不得把 terminal 状态回退成 active。
   * 已终态 → 返回 undefined（无操作）。
   */
  async updateStatusIfActive(
    id: string,
    status: GenerationStatus,
    patch: Partial<Pick<GenerationNew, 'errorCode' | 'startedAt' | 'finishedAt'>> = {},
  ): Promise<GenerationRow | undefined> {
    const [row] = await this.db
      .update(generation)
      .set({ status, ...patch })
      .where(and(eq(generation.id, id), inArray(generation.status, ACTIVE_GENERATION_STATUSES)))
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
    if(row)await freezeToolTranscript(this.db,id);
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
