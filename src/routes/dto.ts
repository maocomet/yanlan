import { AppError } from '../errors/AppError.js';
import type { ConversationRow, MessageRevisionRow, MessageRow } from '../repository/index.js';

/**
 * 5.1 路由 DTO 序列化（snake_case 对外契约，第三关 §2.5）与 query 解析辅助。
 * 时间一律 ISO 8601；可空时间字段为 null（不做空串兜底）。
 */

export function toConversationDto(row: ConversationRow) {
  return {
    id: row.id,
    agent_id: row.agentId,
    title: row.title,
    status: row.status,
    pinned: row.pinned,
    last_message_at: row.lastMessageAt?.toISOString() ?? null,
    deleted_at: row.deletedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toMessageDto(row: MessageRow) {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    conversation_seq: row.conversationSeq,
    author_kind: row.authorKind,
    agent_id: row.agentId,
    role: row.role,
    content_type: row.contentType,
    content: row.content,
    status: row.status,
    edited_at: row.editedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    deleted_at: row.deletedAt?.toISOString() ?? null,
  };
}

export function toRevisionDto(row: MessageRevisionRow) {
  return {
    id: row.id,
    message_id: row.messageId,
    revision_seq: row.revisionSeq,
    content_before: row.contentBefore,
    edited_at: row.editedAt.toISOString(),
    edited_by: row.editedBy,
  };
}

/** 解析正整数 query 参数；缺失用 fallback，非法 → 400 validation_error。 */
export function parseIntQuery(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new AppError('validation_error', { message: 'limit 必须为非负整数' });
  }
  return n;
}

/** 游标格式预检（4.6 仓储 decode 对畸形输入抛普通 Error，这里先拦成 400）。 */
export function guardCursor(cursor: string | undefined, kind: 'seq' | 'conv'): void {
  if (cursor === undefined) return;
  if (kind === 'seq') {
    if (!/^\d+$/.test(cursor)) {
      throw new AppError('validation_error', { message: 'cursor 非法' });
    }
    return;
  }
  const idx = cursor.indexOf('|');
  if (idx <= 0 || Number.isNaN(new Date(cursor.slice(0, idx)).getTime())) {
    throw new AppError('validation_error', { message: 'cursor 非法' });
  }
}
