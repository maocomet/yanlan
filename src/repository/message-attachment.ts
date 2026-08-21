import { asc, eq, inArray } from 'drizzle-orm';
import { messageAttachment } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** message_attachment 行（v0.2 Gate 3 §4.1）。 */
export type MessageAttachmentRow = typeof messageAttachment.$inferSelect;
export type MessageAttachmentNew = typeof messageAttachment.$inferInsert;

/**
 * MessageAttachmentRepository：消息与附件多对多/顺序。
 * 删消息 → FK cascade；被消息引用的附件 → FK restrict（只能软删）。
 */
export class MessageAttachmentRepository extends BaseRepository {
  async create(input: MessageAttachmentNew): Promise<MessageAttachmentRow> {
    const [row] = await this.db
      .insert(messageAttachment)
      .values({
        id: input.id ?? ulid(),
        messageId: input.messageId,
        attachmentId: input.attachmentId,
        ordinal: input.ordinal,
        role: input.role ?? 'user',
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();
    return row!;
  }

  /** 某消息的全部附件关联，按 ordinal 升序（Gate 3b 消息 DTO attachments 用）。 */
  async listByMessage(messageId: string): Promise<MessageAttachmentRow[]> {
    return this.db
      .select()
      .from(messageAttachment)
      .where(eq(messageAttachment.messageId, messageId))
      .orderBy(asc(messageAttachment.ordinal));
  }

  /** 某附件被多少消息引用；>0 → 只能软删（FK restrict 兜底）。 */
  async countByAttachment(attachmentId: string): Promise<number> {
    const rows = await this.db
      .select({ id: messageAttachment.id })
      .from(messageAttachment)
      .where(eq(messageAttachment.attachmentId, attachmentId));
    return rows.length;
  }

  /** 批量按消息取全部关联（Gate 3b：消息列表 / 会话详情 attachments 一次性装载，避免 N+1）。 */
  async listByMessages(messageIds: string[]): Promise<MessageAttachmentRow[]> {
    if (messageIds.length === 0) return [];
    return this.db
      .select()
      .from(messageAttachment)
      .where(inArray(messageAttachment.messageId, messageIds))
      .orderBy(asc(messageAttachment.ordinal));
  }
}
