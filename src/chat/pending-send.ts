import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';

/** Saved text is not proof that a paid Generation was requested. Keep cancelled
 * text for display/audit, but never silently revive its request on an auto send. */
export function isCancelledSend(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const kind = (value as Record<string, unknown>).kind;
  return kind === 'user_send_cancelled' || kind === 'call_summary';
}

/** Call under the conversation lock for a background execution/freeze decision.
 * A later real trigger proves the user has continued past an old unsubmitted
 * message. No timeout, deletion, or mutation of historical content is involved. */
export async function hasPendingUserSend(db: DbClient, conversationId: string): Promise<boolean> {
  const result = await db.execute(sql`SELECT m.id FROM message m
    WHERE m.conversation_id=${conversationId} AND m.author_kind='user' AND m.role='user'
      AND m.deleted_at IS NULL AND NOT m.hidden
      AND coalesce(m.source_event->>'kind','') NOT IN ('user_send_cancelled', 'call_summary')
      AND NOT EXISTS (SELECT 1 FROM generation_message_link l WHERE l.message_id=m.id AND l.is_trigger)
      AND NOT EXISTS (SELECT 1 FROM message later JOIN generation_message_link l ON l.message_id=later.id AND l.is_trigger
        WHERE later.conversation_id=m.conversation_id AND later.author_kind='user' AND later.role='user'
          AND later.deleted_at IS NULL AND NOT later.hidden AND later.conversation_seq>m.conversation_seq)
    LIMIT 1`);
  return result.rows.length > 0;
}
