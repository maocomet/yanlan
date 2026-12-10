import { startSendPhase } from '../diagnostics/send-latency.js';
import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import type { FrozenMemoryItem, MemoryRecallSnapshot } from '../memory-recall/types.js';
import { nativeCompactBoundary, ordinaryContextGeneration } from './native-context-index.js';
import { deliveredRecallEntries } from './recall-dedup.js';

export const MAX_RECALL_UNITS = 4;

export function epochLedgerKey(epochId: string | null | undefined): string {
  const trimmed = epochId?.trim();
  return trimmed ? trimmed : '__initial__';
}

function itemMemoryKind(item: Pick<FrozenMemoryItem, 'section' | 'personId' | 'eventId'>): 'managed_memory' | 'social_person' | 'social_event' {
  if (item.eventId || item.section === 'SOCIAL_EVENT') return 'social_event';
  if (item.personId || item.section === 'SOCIAL_PERSON') return 'social_person';
  return 'managed_memory';
}

function toTimestampSqlParam(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * Records verified RECALL deliveries from a completed Generation into the per-Epoch ledger.
 * Only completed, non-maintenance Generations with verified rendered items enter the ledger;
 * ALWAYS, Shadow predictions, failed/aborted runs, and unrendered candidates are never recorded.
 */
export async function recordEpochRecallDeliveries(db: DbClient, generationId: string): Promise<number> {
  const row = (
    await db.execute<{
      id: string;
      agent_id: string | null;
      conversation_id: string;
      status: string;
      created_at: Date | string;
      runtime_snapshot: {
        context_epoch_id?: string | null;
        maintenance_task_id?: string | null;
        memory_recall?: MemoryRecallSnapshot;
      } | null;
    }>(sql`SELECT id, agent_id, conversation_id, status, created_at, runtime_snapshot FROM generation WHERE id = ${generationId}`)
  ).rows[0];

  if (
    !row ||
    !row.agent_id ||
    row.status !== 'completed' ||
    row.runtime_snapshot?.maintenance_task_id ||
    !row.runtime_snapshot?.memory_recall
  ) {
    return 0;
  }

  const recall = row.runtime_snapshot.memory_recall;
  const entries = deliveredRecallEntries(recall, {
    id: row.id,
    createdAt: new Date(row.created_at),
    status: row.status,
  });
  if (!entries.length) return 0;

  const epochKey = epochLedgerKey(row.runtime_snapshot.context_epoch_id);
  const byId = new Map((recall.items ?? []).filter((i) => i.policy === 'RECALL').map((i) => [i.id, i]));
  const rows: Array<{
    agent_id: string;
    conversation_id: string;
    epoch_key: string;
    memory_kind: 'managed_memory' | 'social_person' | 'social_event';
    memory_id: string;
    generation_id: string;
  }> = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const item = byId.get(entry.id);
    if (!item) continue;
    const primaryKind = itemMemoryKind(item);
    const primaryKey = `${primaryKind}:${item.id}`;
    if (!seen.has(primaryKey)) {
      seen.add(primaryKey);
      rows.push({
        agent_id: row.agent_id,
        conversation_id: row.conversation_id,
        epoch_key: epochKey,
        memory_kind: primaryKind,
        memory_id: item.id,
        generation_id: row.id,
      });
    }
    for (const dep of item.dependencies ?? []) {
      const depKey = `social_person:${dep.id}`;
      if (!seen.has(depKey)) {
        seen.add(depKey);
        rows.push({
          agent_id: row.agent_id,
          conversation_id: row.conversation_id,
          epoch_key: epochKey,
          memory_kind: 'social_person',
          memory_id: dep.id,
          generation_id: row.id,
        });
      }
    }
  }

  if (!rows.length) return 0;

  await db.execute(sql`
    INSERT INTO memory_recall_epoch_delivery_v1(agent_id, conversation_id, epoch_key, memory_kind, memory_id, generation_id, delivered_at)
    SELECT x.agent_id, x.conversation_id, x.epoch_key, x.memory_kind, x.memory_id, x.generation_id, now()
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(
      agent_id text,
      conversation_id text,
      epoch_key text,
      memory_kind text,
      memory_id text,
      generation_id text
    )
    ON CONFLICT (agent_id, conversation_id, epoch_key, memory_kind, memory_id)
    DO UPDATE SET
      generation_id = CASE
        WHEN (SELECT created_at FROM generation WHERE id = memory_recall_epoch_delivery_v1.generation_id)
             <= (SELECT created_at FROM generation WHERE id = excluded.generation_id)
        THEN excluded.generation_id
        ELSE memory_recall_epoch_delivery_v1.generation_id
      END,
      delivered_at = now()
    WHERE memory_recall_epoch_delivery_v1.generation_id <> excluded.generation_id
  `);

  return rows.length;
}

/**
 * Queries all RECALL memory IDs (including bundled social_person dependencies) already delivered
 * in this (agent, conversation, current Epoch), respecting Claude Code native compaction boundaries
 * and pre-migration legacy generations.
 */
export async function deliveredEpochRecallIds(
  db: DbClient,
  scope: {
    agentId: string;
    conversationId: string;
    epochId: string | null | undefined;
    ccSessionId?: string | null;
    kiroSessionId?: string | null;
    kiroCompactedRebuild?: boolean;
    beforeGenerationId?: string;
    beforeCreatedAt?: Date | string;
  },
): Promise<Set<string>> {
  const epochKey = epochLedgerKey(scope.epochId);
  const beforeIso = scope.beforeCreatedAt !== undefined ? toTimestampSqlParam(scope.beforeCreatedAt) : null;

  let compactBoundaryIso: string | null = null;
  if (scope.ccSessionId) {
    compactBoundaryIso = await nativeCompactBoundary(db, 'claude', scope.ccSessionId, scope);
  } else if (scope.kiroSessionId) {
    compactBoundaryIso = await nativeCompactBoundary(db, 'kiro', scope.kiroSessionId, scope);
  } else if (scope.kiroCompactedRebuild) {
    const bounds = generationRecallBounds(scope.beforeGenerationId, beforeIso, null);
    const { rows } = await db.execute<{ boundary: string | null }>(sql`
      WITH compacted AS MATERIALIZED (
        SELECT g.id, g.created_at FROM generation g
        WHERE g.agent_id = ${scope.agentId} AND g.conversation_id = ${scope.conversationId}
          AND g.context_indexed AND g.context_compacted
          AND coalesce(nullif(btrim(g.context_epoch_id), ''), '__initial__') = ${epochKey}
          ${bounds}
        UNION ALL
        SELECT g.id, g.created_at FROM generation g
        WHERE g.agent_id = ${scope.agentId} AND g.conversation_id = ${scope.conversationId}
          AND CASE WHEN NOT g.context_indexed THEN
            coalesce(nullif(trim(g.runtime_snapshot->>'context_epoch_id'), ''), '__initial__') = ${epochKey}
            AND g.runtime_snapshot->>'native_context_visibility' = 'compacted-unverified'
            ELSE false END
          AND NOT g.context_indexed
          ${bounds}
      )
      SELECT to_char(max(compacted.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boundary
      FROM compacted JOIN kiro_generation_run r ON r.generation_id = compacted.id
    `);
    compactBoundaryIso = rows[0]?.boundary ?? null;
  }

  const delivered = new Set<string>();

  const ledgerPhase = startSendPhase('epoch_delivery_index');
  const ledgerRows = (
    await db.execute<{ memory_id: string }>(sql`
      SELECT DISTINCT l.memory_id
      FROM memory_recall_epoch_delivery_v1 l
      JOIN generation g ON g.id = l.generation_id
      WHERE l.agent_id = ${scope.agentId}
        AND l.conversation_id = ${scope.conversationId}
        AND l.epoch_key = ${epochKey}
        AND g.status = 'completed'
        AND ${ordinaryContextGeneration}
        AND (${scope.beforeGenerationId ?? ''} = '' OR l.generation_id <> ${scope.beforeGenerationId ?? ''})
        AND (${beforeIso}::timestamptz IS NULL OR g.created_at < ${beforeIso}::timestamptz)
        AND (${compactBoundaryIso}::timestamptz IS NULL OR g.created_at > ${compactBoundaryIso}::timestamptz)
    `)
  ).rows;
  ledgerPhase?.(ledgerRows.length);
  for (const row of ledgerRows) delivered.add(row.memory_id);

  // An indexed snapshot without a rendered reference has no legacy evidence.
  // A rendered reference without a surviving delivery row still needs inspection:
  // compaction or replay may have replaced the Generation referenced by the ledger.
  const legacyPhase = startSendPhase('epoch_legacy_recall');
  const legacyRows = (await db.execute<{
    id: string;
    created_at: Date | string;
    memory_recall: MemoryRecallSnapshot | null;
  }>(legacyEpochRecallQuery(scope.agentId, scope.conversationId, epochKey,
    scope.beforeGenerationId, beforeIso, compactBoundaryIso))).rows;

  legacyPhase?.(legacyRows.length);
  for (const row of legacyRows) {
    const entries = deliveredRecallEntries(row.memory_recall ?? undefined, {
      id: row.id,
      createdAt: new Date(row.created_at),
      status: 'completed',
    });
    for (const e of entries) {
      delivered.add(e.id);
      for (const depId of e.dependencyIds ?? []) delivered.add(depId);
    }
  }

  return delivered;
}


// Keep bounds as range predicates so PostgreSQL can use the narrow epoch index.
function generationRecallBounds(beforeId: string | undefined, before: string | null, after: string | null) {
  return sql`
    ${beforeId ? sql`AND g.id <> ${beforeId}` : sql``}
    ${before === null ? sql`` : sql`AND g.created_at < ${before}::timestamptz`}
    ${after === null ? sql`` : sql`AND g.created_at > ${after}::timestamptz`}
  `;
}

export function legacyEpochRecallQuery(
  agentId: string, conversationId: string, epochKey: string,
  beforeId?: string, before: string | null = null, after: string | null = null,
) {
  const scope = sql`g.agent_id = ${agentId} AND g.conversation_id = ${conversationId}
    AND g.status = 'completed' ${generationRecallBounds(beforeId, before, after)}`;
  return sql`
    WITH missing_delivery AS MATERIALIZED (
      SELECT candidates.id, candidates.created_at
      FROM (
        SELECT g.id, g.created_at FROM generation g
        WHERE ${scope} AND g.context_indexed AND g.context_has_recall AND NOT g.context_is_maintenance
          AND coalesce(nullif(btrim(g.context_epoch_id), ''), '__initial__') = ${epochKey}
        UNION ALL
        SELECT g.id, g.created_at FROM generation g
        WHERE ${scope} AND NOT g.context_indexed
          AND CASE WHEN NOT g.context_indexed THEN
            g.runtime_snapshot->'maintenance_task_id' IS NULL
            AND coalesce(nullif(trim(g.runtime_snapshot->>'context_epoch_id'), ''), '__initial__') = ${epochKey}
            AND g.runtime_snapshot->'memory_recall'->>'renderedReference' IS NOT NULL
            ELSE false END
      ) AS candidates
      WHERE NOT EXISTS (SELECT 1 FROM memory_recall_epoch_delivery_v1 d WHERE d.generation_id = candidates.id)
    )
    SELECT missing_delivery.id, missing_delivery.created_at, source.memory_recall
    FROM missing_delivery
    CROSS JOIN LATERAL (
      SELECT g.runtime_snapshot->'memory_recall' AS memory_recall FROM generation g
      WHERE g.id = missing_delivery.id LIMIT 1
    ) AS source
    ORDER BY missing_delivery.created_at, missing_delivery.id
  `;
}
