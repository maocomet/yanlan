import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import type { MemoryRecallSnapshot } from '../memory-recall/types.js';
import { deliveredRecallEntries, type RecallContextEntry } from './recall-dedup.js';

/** Evidence about this native Session, not a Conversation-wide permanent seen list.
 * Unknown compaction invalidates earlier evidence; incomplete native runs prove nothing. */
export async function nativeRecallEntries(db: DbClient, sessionId: string, scope: { agentId: string; conversationId: string }): Promise<RecallContextEntry[]> {
  const compact = (await db.execute<{ boundary: Date | null }>(sql`SELECT max(g.created_at) AS boundary FROM generation g JOIN cc_generation_run r ON r.generation_id=g.id
    WHERE g.agent_id=${scope.agentId} AND g.conversation_id=${scope.conversationId} AND (r.captured_session_id=${sessionId} OR (r.session_mode='resume' AND r.requested_session_id=${sessionId}))
      AND g.runtime_snapshot->>'native_context_visibility'='compacted-unverified'`)).rows[0]?.boundary;
  const rows = (await db.execute<{ id: string; created_at: Date; recall: MemoryRecallSnapshot | null; replay: RecallContextEntry[] | null }>(sql`SELECT g.id,g.created_at,g.runtime_snapshot->'memory_recall' AS recall,
    CASE WHEN g.runtime_snapshot->'cc'->>'mode'='new' THEN jsonb_path_query_array(g.runtime_snapshot,'$.context_messages[*].recallReferences[*]') ELSE '[]'::jsonb END AS replay
    FROM generation g JOIN cc_generation_run r ON r.generation_id=g.id
    WHERE g.agent_id=${scope.agentId} AND g.conversation_id=${scope.conversationId} AND r.captured_session_id=${sessionId} AND g.status='completed' AND g.created_at>${compact ? new Date(compact) : new Date(0)}
    ORDER BY g.created_at,g.id`)).rows;
  const known = new Map<string, RecallContextEntry>();
  for (const row of rows) {
    const source = { id: row.id, createdAt: new Date(row.created_at), status: 'completed' };
    const direct = deliveredRecallEntries(row.recall ?? undefined, source);
    // A completed new Session really replayed these frozen historical entries.
    // Their delivery time in THIS Session is the replay Generation, not the original old epoch.
    const replay = (row.replay ?? []).filter(e => typeof e.id === 'string' && typeof e.contentHash === 'string').map(e => ({ ...e, generationId: source.id, createdAt: source.createdAt.toISOString() }));
    for (const entry of [...direct, ...replay]) known.set(JSON.stringify([entry.id, entry.memoryVersion, entry.contentHash, entry.fragment]), entry);
  }
  return [...known.values()];
}

/**
 * Isolated native recall ledger for Kiro CLI stateful sessions (uses kiro_generation_run,
 * never cc_generation_run or cc_session_binding).
 */
export async function kiroNativeRecallEntries(
  db: DbClient,
  sessionId: string,
  scope: {
    agentId: string;
    conversationId: string;
    beforeGenerationId?: string;
    beforeCreatedAt?: Date | string;
  },
): Promise<RecallContextEntry[]> {
  const beforeIso =
    scope.beforeCreatedAt !== undefined
      ? scope.beforeCreatedAt instanceof Date
        ? scope.beforeCreatedAt.toISOString()
        : scope.beforeCreatedAt
      : null;
  const compact = (
    await db.execute<{ boundary: string | null }>(sql`
      SELECT to_char(max(g.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boundary
      FROM generation g
      JOIN kiro_generation_run r ON r.generation_id = g.id
      WHERE g.agent_id = ${scope.agentId}
        AND g.conversation_id = ${scope.conversationId}
        AND r.resolved_session_id = ${sessionId}
        AND g.runtime_snapshot->>'native_context_visibility' = 'compacted-unverified'
        AND (${scope.beforeGenerationId ?? ''} = '' OR g.id <> ${scope.beforeGenerationId ?? ''})
        AND (${beforeIso}::timestamptz IS NULL OR g.created_at < ${beforeIso}::timestamptz)
    `)
  ).rows[0]?.boundary;
  const rows = (
    await db.execute<{
      id: string;
      created_at: Date;
      recall: MemoryRecallSnapshot | null;
      replay: RecallContextEntry[] | null;
    }>(sql`
      SELECT
        g.id,
        g.created_at,
        g.runtime_snapshot->'memory_recall' AS recall,
        CASE
          WHEN r.session_mode = 'new' THEN jsonb_path_query_array(g.runtime_snapshot, '$.context_messages[*].recallReferences[*]')
          ELSE '[]'::jsonb
        END AS replay
      FROM generation g
      JOIN kiro_generation_run r ON r.generation_id = g.id
      WHERE g.agent_id = ${scope.agentId}
        AND g.conversation_id = ${scope.conversationId}
        AND r.resolved_session_id = ${sessionId}
        AND g.status = 'completed'
        AND g.runtime_snapshot->'maintenance_task_id' IS NULL
        AND (${compact}::timestamptz IS NULL OR g.created_at > ${compact}::timestamptz)
        AND (${scope.beforeGenerationId ?? ''} = '' OR g.id <> ${scope.beforeGenerationId ?? ''})
        AND (${beforeIso}::timestamptz IS NULL OR g.created_at < ${beforeIso}::timestamptz)
      ORDER BY g.created_at, g.id
    `)
  ).rows;
  const known = new Map<string, RecallContextEntry>();
  for (const row of rows) {
    const source = { id: row.id, createdAt: new Date(row.created_at), status: 'completed' };
    const direct = deliveredRecallEntries(row.recall ?? undefined, source);
    const replay = (row.replay ?? [])
      .filter((e) => typeof e.id === 'string' && typeof e.contentHash === 'string')
      .map((e) => ({ ...e, generationId: source.id, createdAt: source.createdAt.toISOString() }));
    for (const entry of [...direct, ...replay]) {
      known.set(JSON.stringify([entry.id, entry.memoryVersion, entry.contentHash, entry.fragment]), entry);
    }
  }
  return [...known.values()];
}
