import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { conversation } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** conversation 行（第二关 §5.6）。 */
export type ConversationRow = typeof conversation.$inferSelect;
export type ConversationNew = typeof conversation.$inferInsert;

function now(): Date {
  return new Date();
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200);
}

/** 会话游标：`(last_message_at, id)` 复合游标（第三关 §2.4），时间以 ISO 编码。 */
export type ConversationCursor = { lastMessageAt: Date; id: string };

export function encodeConversationCursor(c: ConversationCursor): string {
  return `${c.lastMessageAt.toISOString()}|${c.id}`;
}

export function decodeConversationCursor(raw: string): ConversationCursor {
  const idx = raw.indexOf('|');
  if (idx <= 0) throw new Error('非法 conversation cursor');
  return { lastMessageAt: new Date(raw.slice(0, idx)), id: raw.slice(idx + 1) };
}

/**
 * `last_message_at` 排序键：NULL 视为 epoch（最小）→ DESC 时排在最后，
 * 保证会话列表确定顺序（有消息的在前、无消息的在后）。
 */
function lastMessageSortKey(): SQL {
  return sql`coalesce(${conversation.lastMessageAt}, 'epoch'::timestamptz)`;
}

/** 复合游标条件：排序键 < 游标键，或相等时 id < 游标 id（DESC 方向）。 */
function cursorCond(cursor: ConversationCursor): SQL {
  return sql`(${lastMessageSortKey()} < ${cursor.lastMessageAt}) or (${lastMessageSortKey()} = ${cursor.lastMessageAt} and ${conversation.id} < ${cursor.id})`;
}

/**
 * ConversationRepository：conversation 聚合 CRUD + 按 `(last_message_at, id)` 游标分页。
 */
export class ConversationRepository extends BaseRepository {
  async create(input: ConversationNew): Promise<ConversationRow> {
    const ts = now();
    const [row] = await this.db
      .insert(conversation)
      .values({
        internalTaskId:input.internalTaskId,
        id: input.id ?? ulid(),
        agentId: input.agentId,
        title: input.title,
        status: input.status ?? 'active',
        pinned: input.pinned ?? 0,
        lastMessageAt: input.lastMessageAt,
        deletedAt: input.deletedAt,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<ConversationRow | undefined> {
    const [row] = await this.db.select().from(conversation).where(eq(conversation.id, id)).limit(1);
    return row;
  }

  /** 事务内锁行（`SELECT ... FOR UPDATE`）：并发 conversation_seq 分配互斥（第三关 §5.9 / 顺序书 5.1）。 */
  async lockById(id: string): Promise<ConversationRow | undefined> {
    const [row] = await this.db.select().from(conversation).where(eq(conversation.id, id)).for('update');
    return row;
  }

  /**
   * 按 agent 分页列出会话（第三关 §2.4）。newest-first。
   * 返回 `{ items, next_cursor }`；cursor 为 `(last_message_at, id)` 的 ISO|id 编码。
   */
  async listByAgent(agentId: string, opts: PageOptions = {}): Promise<Page<ConversationRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor =
      opts.cursor !== undefined && opts.cursor !== '' ? decodeConversationCursor(opts.cursor) : undefined;

    const rows = await this.db
      .select()
      .from(conversation)
      .where(and(eq(conversation.agentId, agentId),sql`${conversation.internalTaskId} IS NULL`, cursor !== undefined ? cursorCond(cursor) : undefined))
      .orderBy(sql`${lastMessageSortKey()} desc` , desc(conversation.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      next_cursor:
        hasMore && last !== undefined
          ? encodeConversationCursor({ lastMessageAt: last.lastMessageAt ?? last.createdAt, id: last.id })
          : null,
    };
  }

  async update(
    id: string,
    patch: Partial<Pick<ConversationNew, 'title' | 'status' | 'pinned' | 'lastMessageAt' | 'deletedAt'>>,
  ): Promise<ConversationRow | undefined> {
    const [row] = await this.db
      .update(conversation)
      .set({ ...patch, updatedAt: now() })
      .where(eq(conversation.id, id))
      .returning();
    return row;
  }

  /**
   * 仅推进 `updated_at`（同步 watermark 触达）：消息编辑/删除、assistant 消息落库等不改变
   * `title/status/pinned/last_message_at` 但必须让跨设备同步感知该会话变化的场景。
   */
  async touch(id: string, at: Date = now()): Promise<ConversationRow | undefined> {
    const [row] = await this.db.update(conversation).set({ updatedAt: at }).where(eq(conversation.id, id)).returning();
    return row;
  }

  /** 软删除：设置 deleted_at（历史保留，列表默认过滤已删）。 */
  async softDelete(id: string, at: Date = now()): Promise<ConversationRow | undefined> {
    return this.update(id, { deletedAt: at });
  }

  /** 硬删除（仅测试/运维）。FK RESTRICT 存在子记录时由 DB 拒绝。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(conversation).where(eq(conversation.id, id)).returning({ id: conversation.id });
    return row !== undefined;
  }

  /** 测试辅助：按 id 升序列出（无游标，全量）。 */
  async listAll(): Promise<ConversationRow[]> {
    return this.db.select().from(conversation).orderBy(asc(conversation.id));
  }
}
