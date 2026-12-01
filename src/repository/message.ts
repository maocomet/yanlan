import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { message } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** message 行（第二关 §5.7）。 */
export type MessageRow = typeof message.$inferSelect;
export type MessageNew = typeof message.$inferInsert;

export type MessageCursor = { conversationSeq: number };

export function encodeMessageCursor(c: MessageCursor): string {
  return `${c.conversationSeq}`;
}

export function decodeMessageCursor(raw: string): MessageCursor {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error('非法 message cursor');
  return { conversationSeq: n };
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200);
}

export interface ListByConversationOptions extends PageOptions {
  /** asc = 按 conversation_seq 升序（旧→新，UI 渲染顺序）；desc = 降序（API newest-first）。默认 asc。 */
  order?: 'asc' | 'desc';
  /** 是否包含已软删消息。默认不包含。 */
  includeDeleted?: boolean;
}

/**
 * MessageRepository：message 聚合 CRUD + 按 `(conversation_id, conversation_seq)` 游标分页。
 * conversation_seq 分配（nextConversationSeq）是数据访问原语；并发唯一性由 DB 约束兜底。
 */
export class MessageRepository extends BaseRepository {
  async create(input: MessageNew): Promise<MessageRow> {
    const ts = new Date();
    const [row] = await this.db
      .insert(message)
      .values({
        id: input.id ?? ulid(),
        conversationId: input.conversationId,
        conversationSeq: input.conversationSeq,
        authorKind: input.authorKind,
        agentId: input.agentId,
        role: input.role ?? 'user',
        contentType: input.contentType ?? 'text',
        content: input.content ?? '',
        reasoning: input.reasoning ?? '',
        hidden:input.hidden??false,sourceEvent:input.sourceEvent,
        status: input.status ?? 'complete',
        editedAt: input.editedAt,
        createdAt: input.createdAt ?? ts,
        deletedAt: input.deletedAt,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<MessageRow | undefined> {
    const [row] = await this.db.select().from(message).where(eq(message.id, id)).limit(1);
    return row;
  }

  /** 事务内锁行（`SELECT ... FOR UPDATE`）：并发编辑下 revision_seq 分配互斥（顺序书 5.1）。 */
  async lockById(id: string): Promise<MessageRow | undefined> {
    const [row] = await this.db.select().from(message).where(eq(message.id, id)).for('update');
    return row;
  }

  /**
   * 按 (conversation_id, conversation_seq) 游标分页。
   * `after_seq`（cursor）语义：返回严格 `conversation_seq > cursor`（asc）或 `< cursor`（desc）的消息。
   */
  async listByConversation(
    conversationId: string,
    opts: ListByConversationOptions = {},
  ): Promise<Page<MessageRow>> {
    const limit = normalizeLimit(opts.limit);
    const order = opts.order ?? 'asc';
    const cursor =
      opts.cursor !== undefined && opts.cursor !== '' ? decodeMessageCursor(opts.cursor) : undefined;

    const conditions = [
      eq(message.hidden,false),
      eq(message.conversationId, conversationId),
    ];
    if (!(opts.includeDeleted ?? false)) {
      conditions.push(sql`${message.deletedAt} is null`);
    }
    if (cursor !== undefined) {
      conditions.push(order === 'asc' ? gt(message.conversationSeq, cursor.conversationSeq) : sql`${message.conversationSeq} < ${cursor.conversationSeq}`);
    }

    const rows = await this.db
      .select()
      .from(message)
      .where(and(...conditions))
      .orderBy(order === 'asc' ? asc(message.conversationSeq) : desc(message.conversationSeq))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      next_cursor: hasMore && last !== undefined ? encodeMessageCursor({ conversationSeq: last.conversationSeq }) : null,
    };
  }

  /** 按 id 批量取（历史去重 / 显式 trigger 校验用）。 */
  async listByIds(ids: string[]): Promise<MessageRow[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(message).where(inArray(message.id, ids));
  }

  /**
   * 未答复 Trigger 候选（第三关 §6.1 / §6.8 per-message 事实判定）：
   * `user` 消息且未删，且**不存在** `is_trigger=true` 的 input link 关联到 `status='completed'` 的
   * Generation——`failed` / `aborted` 不标已回答（水位仅作优化非业务真相）。
   * 按 `conversation_seq` 升序返回。
   */
  async listUnansweredUserMessages(conversationId: string): Promise<MessageRow[]> {
    return this.db
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          eq(message.authorKind, 'user'),
          sql`${message.deletedAt} is null`,
          sql`not exists (
            select 1
            from generation_message_link gml
            join generation g on g.id = gml.generation_id
            where gml.message_id = ${message.id}
              and gml.direction = 'input'
              and gml.is_trigger = true
              and g.status = 'completed'
              and (g.runtime_snapshot->>'runtime_type'='external' OR
                (gml.content_snapshot=${message.content} AND NOT EXISTS(
                  SELECT 1 FROM chat_turn_selection s WHERE s.message_id=${message.id} AND s.generation_id<>g.id
                )))
          )`,
        ),
      )
      .orderBy(asc(message.conversationSeq));
  }

  /**
   * 会话内仍 streaming 的 assistant 消息（5.5 abort / 启动恢复终态事务 markPartials 用）。
   *
   * **安全性前提（v0.1 single-active）**：同会话同时只有 1 个 active Generation（应用层 + DB
   * `generation_single_active_idx` 双保险），且 terminal/recovery 会把本代仍 streaming 的消息最终化为
   * error（不遗留旧 Generation 的 streaming assistant message），因此"按 conversation 找 streaming 的
   * assistant 消息"在当前模型下只会命中当前（被中止的）Generation 的 in-flight 消息（含尚无 output link
   * 的部分消息）。调用方（abort / recoverOrphans）与消息行创建方共享 generation 行锁，串行安全。
   *
   * **future 多 active / branch 必须改 generation-scoped**（按 generation_message_link / generation_id
   * 过滤，禁止按 conversation 兜底），本查询届时不可再用。
   */
  async listStreamingByConversation(conversationId: string): Promise<MessageRow[]> {
    return this.db
      .select()
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          eq(message.authorKind, 'ai'),
          eq(message.status, 'streaming'),
        ),
      )
      .orderBy(asc(message.conversationSeq));
  }

  /** 会话内下一条 conversation_seq（MAX+1）。并发由 `message_conversation_seq_uq` 兜底。 */
  async nextConversationSeq(conversationId: string): Promise<number> {
    const [row] = await this.db
      .select({ max: sql<number>`coalesce(max(${message.conversationSeq}), 0)` })
      .from(message)
      .where(eq(message.conversationId, conversationId));
    return (row?.max ?? 0) + 1;
  }

  /** 更新消息内容/状态（编辑、流式落库等由上层决定）。 */
  async update(
    id: string,
    patch: Partial<Pick<MessageNew, 'content' | 'reasoning' | 'status' | 'editedAt' | 'deletedAt'>>,
  ): Promise<MessageRow | undefined> {
    const [row] = await this.db.update(message).set(patch).where(eq(message.id, id)).returning();
    return row;
  }

  /** 软删除消息：设置 deleted_at（历史保留）。 */
  async softDelete(id: string, at: Date = new Date()): Promise<MessageRow | undefined> {
    return this.update(id, { deletedAt: at });
  }

  /** 仅当消息仍为 streaming（未 completed）时标记为 error（5.4 终态部分消息清理；不覆盖已完成）。 */
  async markStreamingAsError(id: string): Promise<void> {
    await this.db.update(message).set({ status: 'error' }).where(and(eq(message.id, id), eq(message.status, 'streaming')));
  }

  /** Public generation-level usage on the final output only; never duplicate tool-round totals. */
  async usageForMessages(
    ids: string[],
  ): Promise<
    Map<
      string,
      { generation_id: string; usage: Record<string, unknown> | null }
    >
  > {
    if (!ids.length) return new Map();
    const rows = await this.db
      .execute(sql`SELECT DISTINCT ON (l.message_id) l.message_id,g.id AS generation_id,
      CASE WHEN u.generation_id IS NULL THEN NULL ELSE jsonb_build_object('input_tokens',u.input_tokens,'output_tokens',u.output_tokens,'cache_read_tokens',u.cache_read_tokens,'provider',u.provider,'credits',u.credits,'runtime_elapsed_ms',u.runtime_elapsed_ms,'context_usage_percent',u.context_usage_percent,'accuracy',u.accuracy,'estimated_fields',u.estimated_fields,'derived_fields',u.derived_fields) END AS usage
      FROM generation_message_link l JOIN generation g ON g.id=l.generation_id
      JOIN message m ON m.id=l.message_id AND m.conversation_id=g.conversation_id
      LEFT JOIN generation_usage u ON u.generation_id=g.id
      WHERE l.direction='output' AND m.author_kind='ai' AND l.message_id IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`,`,
      )})
      AND NOT EXISTS(SELECT 1 FROM generation_message_link later WHERE later.generation_id=g.id AND later.direction='output' AND later.seq_in_generation>l.seq_in_generation)
      ORDER BY l.message_id,g.created_at DESC,g.id DESC`);
    return new Map(
      rows.rows.map((row) => [
        String(row.message_id),
        {
          generation_id: String(row.generation_id),
          usage: row.usage as Record<string, unknown> | null,
        },
      ]),
    );
  }

  /** 硬删除（仅测试/运维；FK CASCADE 会连带 revision / generation_message_link）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(message).where(eq(message.id, id)).returning({ id: message.id });
    return row !== undefined;
  }
}
