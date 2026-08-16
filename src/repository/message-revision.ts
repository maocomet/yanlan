import { and, asc, desc, eq } from 'drizzle-orm';
import { messageRevision } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** message_revision 行（第二关 §5.8）。 */
export type MessageRevisionRow = typeof messageRevision.$inferSelect;
export type MessageRevisionNew = typeof messageRevision.$inferInsert;

/**
 * MessageRevisionRepository：消息编辑历史（追加式，`(message_id, revision_seq)` 唯一）。
 * 编辑窗口校验属业务层（第三关），本仓储只做数据访问。
 */
export class MessageRevisionRepository extends BaseRepository {
  async create(input: MessageRevisionNew): Promise<MessageRevisionRow> {
    const [row] = await this.db
      .insert(messageRevision)
      .values({
        id: input.id ?? ulid(),
        messageId: input.messageId,
        revisionSeq: input.revisionSeq,
        contentBefore: input.contentBefore,
        editedAt: input.editedAt,
        editedBy: input.editedBy ?? 'user',
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<MessageRevisionRow | undefined> {
    const [row] = await this.db.select().from(messageRevision).where(eq(messageRevision.id, id)).limit(1);
    return row;
  }

  /** 某消息全部历史修订，按 revision_seq 升序（旧→新）。 */
  async listByMessage(messageId: string): Promise<MessageRevisionRow[]> {
    return this.db
      .select()
      .from(messageRevision)
      .where(eq(messageRevision.messageId, messageId))
      .orderBy(asc(messageRevision.revisionSeq));
  }

  /** 某消息下一 revision_seq（MAX+1）。 */
  async nextRevisionSeq(messageId: string): Promise<number> {
    const [row] = await this.db
      .select({ max: messageRevision.revisionSeq })
      .from(messageRevision)
      .where(eq(messageRevision.messageId, messageId))
      .orderBy(desc(messageRevision.revisionSeq))
      .limit(1);
    return (row?.max ?? 0) + 1;
  }

  /** 最新一条修订（编辑恢复用）。 */
  async findLatest(messageId: string): Promise<MessageRevisionRow | undefined> {
    const [row] = await this.db
      .select()
      .from(messageRevision)
      .where(eq(messageRevision.messageId, messageId))
      .orderBy(desc(messageRevision.revisionSeq))
      .limit(1);
    return row;
  }

  /** 硬删除（仅测试/运维）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(messageRevision).where(eq(messageRevision.id, id)).returning({ id: messageRevision.id });
    return row !== undefined;
  }

  async deleteByMessage(messageId: string): Promise<number> {
    const rows = await this.db
      .delete(messageRevision)
      .where(eq(messageRevision.messageId, messageId))
      .returning({ id: messageRevision.id });
    return rows.length;
  }

  /** 断言修订唯一性（FK/约束测试辅助）：按 messageId 计数。 */
  async countByMessage(messageId: string): Promise<number> {
    const rows = await this.db
      .select({ id: messageRevision.id })
      .from(messageRevision)
      .where(and(eq(messageRevision.messageId, messageId)));
    return rows.length;
  }
}
