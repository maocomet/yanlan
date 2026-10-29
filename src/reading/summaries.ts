import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import type { RuntimeSnapshot } from '../chat/types.js';
import type { NormalizedInputMessage } from '../runtime/types.js';
/** Freeze only summaries actually retained by ContextAssembler; never fetch book/child content. */
export async function pendingReadingSummaries(db: DbClient, conversation: string, messages: NormalizedInputMessage[], session: string | undefined) {
    const ids = messages.filter(m => m.role === 'assistant').map(m => m.messageId);
    if (!ids.length || !session)
        return [];
    return (await db.execute<{
        id: string;
    }>(sql `SELECT m.id FROM message m WHERE m.conversation_id=${conversation} AND m.id IN (${sql.join(ids.map(v => sql `${v}`), sql `,`)}) AND m.source_event->>'kind'='reading_summary' AND NOT EXISTS(SELECT 1 FROM reading_summary_delivery_v1 d WHERE d.message_id=m.id AND d.native_session_id=${session})`)).rows.map(r => r.id);
}
export async function recordReadingSummaryDelivery(db: DbClient, id: string) {
    const row = (await db.execute(sql `SELECT g.runtime_snapshot,r.captured_session_id FROM generation g JOIN cc_generation_run r ON r.generation_id=g.id WHERE g.id=${id} AND g.status='completed' AND r.captured_session_id IS NOT NULL`)).rows[0];
    if (!row)
        return;
    const snapshot = row.runtime_snapshot as RuntimeSnapshot;
    for (const mid of snapshot.readingSummaryIds ?? [])
        await db.execute(sql `INSERT INTO reading_summary_delivery_v1(message_id,generation_id,native_session_id) SELECT m.id,${id},${String(row.captured_session_id)} FROM message m WHERE m.id=${mid} AND m.conversation_id=${snapshot.conversation_id ?? ''} AND m.source_event->>'kind'='reading_summary' ON CONFLICT DO NOTHING`);
}
