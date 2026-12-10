import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import type { MemoryRecallSnapshot } from '../memory-recall/types.js';
import { deliveredRecallEntries, type RecallContextEntry } from './recall-dedup.js';
import {
  nativeCompactBoundary, nativeRunCandidates, ordinaryContextGeneration, type NativeRecallScope,
} from './native-context-index.js';

interface NativeRecallRow extends Record<string, unknown> {
  id: string;
  created_at: Date;
  recall: MemoryRecallSnapshot | null;
  replay: RecallContextEntry[] | null;
}

function collectNativeRecall(rows: NativeRecallRow[]): RecallContextEntry[] {
  const known = new Map<string, RecallContextEntry>();
  for (const row of rows) {
    const source = { id: row.id, createdAt: new Date(row.created_at), status: 'completed' };
    const direct = deliveredRecallEntries(row.recall ?? undefined, source);
    // A completed new Session really replayed these frozen entries. Delivery
    // in this Session is dated to the replay, which may follow the source epoch.
    const replay = (row.replay ?? [])
      .filter(e => typeof e.id === 'string' && typeof e.contentHash === 'string')
      .map(e => ({ ...e, generationId: source.id, createdAt: source.createdAt.toISOString() }));
    for (const entry of [...direct, ...replay]) {
      known.set(JSON.stringify([entry.id, entry.memoryVersion, entry.contentHash, entry.fragment]), entry);
    }
  }
  return [...known.values()];
}

/** Evidence within the specific native Session. Unconfirmed compaction invalidates older evidence. */
export async function nativeRecallEntries(
  db: DbClient, sessionId: string, scope: { agentId: string; conversationId: string },
): Promise<RecallContextEntry[]> {
  const compact = await nativeCompactBoundary(db, 'claude', sessionId, scope);
  // Keep the original Claude lookup's millisecond boundary; the epoch ledger uses microseconds.
  const since = compact ? new Date(compact) : new Date(0);
  const { rows } = await db.execute<NativeRecallRow>(sql`
    WITH native_runs AS MATERIALIZED (${nativeRunCandidates('claude', sessionId)})
    SELECT delivered.* FROM native_runs r
    CROSS JOIN LATERAL (
      SELECT g.id, g.created_at, g.runtime_snapshot->'memory_recall' AS recall,
        CASE WHEN g.runtime_snapshot->'cc'->>'mode' = 'new'
          THEN jsonb_path_query_array(g.runtime_snapshot, '$.context_messages[*].recallReferences[*]')
          ELSE '[]'::jsonb END AS replay
      FROM generation g
      WHERE g.id = r.generation_id AND g.agent_id = ${scope.agentId} AND g.conversation_id = ${scope.conversationId}
        AND g.status = 'completed' AND g.created_at > ${since}
      LIMIT 1
    ) AS delivered
    ORDER BY delivered.created_at, delivered.id
  `);
  return collectNativeRecall(rows);
}

/** Kiro evidence is scoped to the resolved Session and carries its exact historical cutoff. */
export async function kiroNativeRecallEntries(
  db: DbClient, sessionId: string, scope: NativeRecallScope,
): Promise<RecallContextEntry[]> {
  const compact = await nativeCompactBoundary(db, 'kiro', sessionId, scope);
  const before = scope.beforeCreatedAt ?? null;
  const { rows } = await db.execute<NativeRecallRow>(sql`
    WITH native_runs AS MATERIALIZED (${nativeRunCandidates('kiro', sessionId)})
    SELECT delivered.* FROM native_runs r
    CROSS JOIN LATERAL (
      SELECT g.id, g.created_at, g.runtime_snapshot->'memory_recall' AS recall,
        CASE WHEN r.session_mode = 'new'
          THEN jsonb_path_query_array(g.runtime_snapshot, '$.context_messages[*].recallReferences[*]')
          ELSE '[]'::jsonb END AS replay
      FROM generation g
      WHERE g.id = r.generation_id AND g.agent_id = ${scope.agentId} AND g.conversation_id = ${scope.conversationId}
        AND g.status = 'completed' AND ${ordinaryContextGeneration}
        ${compact ? sql`AND g.created_at > ${compact}::timestamptz` : sql``}
        ${before === null ? sql`` : sql`AND g.created_at < ${before}::timestamptz`}
        ${scope.beforeGenerationId ? sql`AND g.id <> ${scope.beforeGenerationId}` : sql``}
      LIMIT 1
    ) AS delivered
    ORDER BY delivered.created_at, delivered.id
  `);
  return collectNativeRecall(rows);
}
