import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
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
    patch: Partial<Pick<MessageNew, 'content' | 'status' | 'editedAt' | 'deletedAt'>>,
  ): Promise<MessageRow | undefined> {
    const [row] = await this.db.update(message).set(patch).where(eq(message.id, id)).returning();
    return row;
  }

  /** 软删除消息：设置 deleted_at（历史保留）。 */
  async softDelete(id: string, at: Date = new Date()): Promise<MessageRow | undefined> {
    return this.update(id, { deletedAt: at });
  }

  /** 硬删除（仅测试/运维；FK CASCADE 会连带 revision / generation_message_link）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(message).where(eq(message.id, id)).returning({ id: message.id });
    return row !== undefined;
  }
}
