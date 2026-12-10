import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';

export interface NativeRecallScope {
  agentId: string;
  conversationId: string;
  beforeGenerationId?: string;
  beforeCreatedAt?: Date | string;
}

export function nativeRunCandidates(provider: 'claude' | 'kiro', sessionId: string, includeRequested = false) {
  if (provider === 'kiro') {
    return sql`SELECT generation_id, session_mode FROM kiro_generation_run WHERE resolved_session_id = ${sessionId}`;
  }
  const captured = sql`SELECT generation_id FROM cc_generation_run WHERE captured_session_id = ${sessionId}`;
  return includeRequested ? sql`
    ${captured}
    UNION
    SELECT generation_id FROM cc_generation_run WHERE session_mode = 'resume' AND requested_session_id = ${sessionId}
  ` : captured;
}

// Used only inside a generation-ID lookup, including when a row is awaiting backfill.
export const compactedGeneration = sql`CASE WHEN g.context_indexed THEN g.context_compacted
  ELSE g.runtime_snapshot->>'native_context_visibility' = 'compacted-unverified' END`;
export const ordinaryContextGeneration = sql`CASE WHEN g.context_indexed THEN NOT g.context_is_maintenance
  ELSE g.runtime_snapshot->'maintenance_task_id' IS NULL END`;

export async function nativeCompactBoundary(
  db: DbClient, provider: 'claude' | 'kiro', sessionId: string, scope: NativeRecallScope,
): Promise<string | null> {
  const before = scope.beforeCreatedAt ?? null;
  const excluded = provider === 'kiro' ? scope.beforeGenerationId : undefined;
  const result = await db.execute<{ boundary: string | null }>(sql`
    WITH native_runs AS MATERIALIZED (${nativeRunCandidates(provider, sessionId, true)})
    SELECT to_char(max(compacted.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boundary
    FROM native_runs r
    CROSS JOIN LATERAL (
      SELECT g.created_at FROM generation g
      WHERE g.id = r.generation_id AND g.agent_id = ${scope.agentId}
        AND g.conversation_id = ${scope.conversationId} AND ${compactedGeneration}
        ${before === null ? sql`` : sql`AND g.created_at < ${before}::timestamptz`}
        ${excluded ? sql`AND g.id <> ${excluded}` : sql``}
      LIMIT 1
    ) AS compacted
  `);
  return result.rows[0]?.boundary ?? null;
}

export function kiroSessionHasUnverifiedCompaction(agentId: string, conversationId: string, sessionId: string) {
  return sql`
    WITH native_runs AS MATERIALIZED (${nativeRunCandidates('kiro', sessionId)})
    SELECT matched.id FROM native_runs r
    CROSS JOIN LATERAL (
      SELECT g.id FROM generation g
      WHERE g.id = r.generation_id AND g.agent_id = ${agentId}
        AND g.conversation_id = ${conversationId} AND g.status = 'completed'
        AND ${ordinaryContextGeneration} AND ${compactedGeneration}
      LIMIT 1
    ) AS matched
    LIMIT 1
  `;
}
