import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import type { HistoryRound } from '../context/types.js';
import { AppError } from '../errors/AppError.js';

export interface EpochHistoryBoundary {
  id: string;
  boundary_user_seq: number;
  basis_generation_ids: string[];
  basis_message_ids: string[];
}

export interface ContextEpoch extends EpochHistoryBoundary {
  ordinal: number;
  conversation_id: string;
  memory_initialization: unknown;
}

export async function currentEpoch(db: DbClient, conversationId: string): Promise<ContextEpoch | undefined> {
  return (await db.execute<ContextEpoch & Record<string, unknown>>(sql`
    SELECT e.* FROM context_epoch_v1 e JOIN conversation c ON c.current_epoch_id = e.id
    WHERE c.id = ${conversationId}
  `)).rows[0];
}

export async function currentEpochHistory(db: DbClient, conversationId: string): Promise<EpochHistoryBoundary | null> {
  return (await db.execute<EpochHistoryBoundary & Record<string, unknown>>(sql`
    SELECT e.id, e.boundary_user_seq, e.basis_generation_ids, e.basis_message_ids
    FROM context_epoch_v1 e JOIN conversation c ON c.current_epoch_id = e.id
    WHERE c.id = ${conversationId}
  `)).rows[0] ?? null;
}

export async function filterEpochHistory(
  db: DbClient, conversationId: string, rounds: HistoryRound[], boundary?: EpochHistoryBoundary | null,
): Promise<HistoryRound[]> {
  const epoch = boundary === undefined ? await currentEpochHistory(db, conversationId) : boundary;
  if (!epoch) return rounds;

  const ids = [...new Set(rounds.flatMap(r => r.messages.filter(m => m.isTrigger).map(m => m.messageId)))];
  const basis = new Set(epoch.basis_generation_ids);
  const summaryIncluded = (r: HistoryRound) => r.readingSummary &&
    (r.readingSummary.seq > epoch.boundary_user_seq || epoch.basis_message_ids.includes(r.readingSummary.messageId));
  const syntheticInEpoch = (r: HistoryRound) => (r.wakeup || r.sharedReading) && r.contextEpochId === epoch.id;
  if (!ids.length) return rounds.filter(r => summaryIncluded(r) || syntheticInEpoch(r) ||
    ((r.wakeup || r.sharedReading) && basis.has(r.generationId)));

  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM message
    WHERE conversation_id = ${conversationId} AND id = ANY(${sql.param(ids)}::text[])
      AND conversation_seq > ${epoch.boundary_user_seq}
  `);
  const newer = new Set(rows.rows.map(m => m.id));
  return rounds.filter(r => summaryIncluded(r) || basis.has(r.generationId) ||
    syntheticInEpoch(r) || r.messages.some(m => m.isTrigger && newer.has(m.messageId)));
}

export async function assertCurrentEpoch(db: DbClient, conversationId: string, snapshot: { context_epoch_id?: string }): Promise<void> {
  const epoch = await currentEpochHistory(db, conversationId);
  if ((epoch?.id ?? null) !== (snapshot.context_epoch_id ?? null)) {
    throw new AppError('invalid_state', { message: 'Generation belongs to an earlier context epoch',
      userMessage: '这条回复属于之前的上下文周期，暂不支持跨周期重新生成；请在当前聊天继续发送新消息。' });
  }
}

export async function epochTriggerIds(
  db: DbClient, conversationId: string, boundary?: EpochHistoryBoundary | null,
): Promise<string[] | undefined> {
  const epoch = boundary === undefined ? await currentEpochHistory(db, conversationId) : boundary;
  if (!epoch) return undefined;

  const rows = await db.execute<{ id: string }>(sql`
    SELECT m.id FROM message m
    WHERE m.conversation_id = ${conversationId} AND m.role = 'user' AND m.deleted_at IS NULL
      AND m.conversation_seq > ${epoch.boundary_user_seq}
    UNION
    SELECT m.id FROM unnest(${sql.param(epoch.basis_generation_ids)}::text[]) AS basis(id)
    JOIN generation_message_link l ON l.generation_id = basis.id AND l.is_trigger
    JOIN message m ON m.id = l.message_id
    WHERE m.conversation_id = ${conversationId} AND m.role = 'user' AND m.deleted_at IS NULL
  `);
  return rows.rows.map(m => m.id);
}
