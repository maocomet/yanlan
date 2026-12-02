import { sql } from 'drizzle-orm';
import type { DbClient } from '../../db/db.js';
import { digest } from '../projection.js';
import { planQuery } from '../scoring-experiment/query.js';
import type { NormalizedInputMessage } from '../../runtime/types.js';
import type { RecallContextEntry } from '../../context/recall-dedup.js';
import { deliveredEpochRecallIds } from '../../context/recall-epoch-ledger.js';
import { nativeRecallEntries, kiroNativeRecallEntries } from '../../context/native-recall.js';
import { ReviewerError } from './core.js';

export type ReviewerExecutionMode = 'active' | 'shadow';
const changed = (reason: string) => new ReviewerError('reviewer_source_changed', { source_reason: reason });

interface ProofRow extends Record<string, unknown> {
  id: string;
  content: string | null;
  original: string;
  link_snapshot: string;
  role: 'user' | 'assistant';
  is_trigger: boolean;
  missing_message: boolean;
  is_deleted: boolean;
  is_hidden: boolean;
  source_kind: string;
  edited_after: boolean;
  stale_selection: boolean;
}

interface OriginCandidate extends Record<string, unknown> {
  origin_snapshot: string;
  call_event_prefix: string | null;
  call_tone_suffix: string | null;
  rendered_reference: string | null;
  context_budget_notice: string | null;
}

function composeVariants(
  base: string,
  wrappers: {
    call_event_prefix: string | null;
    call_tone_suffix: string | null;
    rendered_reference: string | null;
    context_budget_notice: string | null;
  },
  allowDoubleCallPrefix = false,
): Set<string> {
  const prefixes = [''];
  if (wrappers.call_event_prefix) {
    prefixes.push(`${wrappers.call_event_prefix}\n\n`);
    if (allowDoubleCallPrefix) {
      prefixes.push(`${wrappers.call_event_prefix}\n\n${wrappers.call_event_prefix}\n\n`);
    }
  }
  const tones = wrappers.call_tone_suffix ? ['', wrappers.call_tone_suffix] : [''];
  const refs = wrappers.rendered_reference ? ['', wrappers.rendered_reference] : [''];
  const notices = wrappers.context_budget_notice ? ['', wrappers.context_budget_notice] : [''];

  const variants = new Set<string>();
  for (const p of prefixes) {
    for (const t of tones) {
      for (const r of refs) {
        for (const n of notices) {
          variants.add(`${p}${base}${t}${r}${n}`);
        }
      }
    }
  }
  return variants;
}

async function verifyInjectedComposition(
  db: DbClient,
  agent: string,
  conversationId: string,
  currentGenerationId: string,
  cutoffAt: string,
  row: ProofRow,
  currentWrappers: {
    call_event_prefix: string | null;
    call_tone_suffix: string | null;
    rendered_reference: string | null;
    context_budget_notice: string | null;
  },
): Promise<boolean> {
  if (
    row.missing_message ||
    row.is_deleted ||
    row.is_hidden ||
    row.edited_after ||
    row.role !== 'user' ||
    row.content === null
  ) {
    return false;
  }

  // Current or pre-fix trigger rows overwritten into generation_message_link before this fix.
  if (row.is_trigger) {
    return composeVariants(row.content, currentWrappers, true).has(row.original);
  }

  const origins = (
    await db.execute<OriginCandidate>(sql`
      SELECT
        origin.content_snapshot AS origin_snapshot,
        first.runtime_snapshot->>'call_event_prefix' AS call_event_prefix,
        first.runtime_snapshot->>'call_tone_suffix' AS call_tone_suffix,
        first.runtime_snapshot->'memory_recall'->>'renderedReference' AS rendered_reference,
        first.runtime_snapshot->>'context_budget_notice' AS context_budget_notice
      FROM generation_message_link origin
      JOIN generation first ON first.id = origin.generation_id
      WHERE origin.message_id = ${row.id}
        AND origin.direction = 'input'
        AND origin.is_trigger
        AND origin.role_snapshot = 'user'
        AND first.agent_id = ${agent}
        AND first.conversation_id = ${conversationId}
        AND first.status IN ('completed', 'aborted', 'failed')
        AND (first.created_at <= ${cutoffAt}::timestamptz OR first.id = ${currentGenerationId})
    `)
  ).rows;

  for (const o of origins) {
    const allowedOrigins = composeVariants(row.content, o, false);
    if (!allowedOrigins.has(o.origin_snapshot)) continue;
    if (composeVariants(row.content, o, true).has(row.original)) return true;
  }
  return false;
}

/** Frozen evidence validation, separate from native delivery/dedup reconstruction. */
export async function reviewerSourceProof(db: DbClient, id: string, agent: string, mode: ReviewerExecutionMode = 'active') {
  const g = (
    await db.execute<{
      id: string;
      conversation_id: string;
      created_at: Date;
      cutoff_at: string;
      epoch: string | null;
      current_epoch_id: string | null;
      epoch_owned: boolean;
      invalid_inputs: boolean;
      cc: { mode?: string; requestedSessionId?: string } | null;
      kiro: { mode?: string; requestedSessionId?: string; rebuildReason?: string } | null;
      call_event_prefix: string | null;
      call_tone_suffix: string | null;
      rendered_reference: string | null;
      context_budget_notice: string | null;
      frozen_ids: string[];
      references: RecallContextEntry[];
      internal_query: string | null;
    }>(sql`
      SELECT
        g.id,
        g.conversation_id,
        g.created_at,
        to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff_at,
        g.runtime_snapshot->>'context_epoch_id' epoch,
        c.current_epoch_id,
        (g.runtime_snapshot->>'context_epoch_id' IS NULL OR EXISTS(
          SELECT 1 FROM context_epoch_v1 e WHERE e.id = g.runtime_snapshot->>'context_epoch_id' AND e.conversation_id = g.conversation_id
        )) epoch_owned,
        EXISTS(
          SELECT 1 FROM generation_message_link l
          LEFT JOIN message m ON m.id = l.message_id
          WHERE l.generation_id = g.id
            AND l.direction = 'input'
            AND l.role_snapshot IN ('user', 'assistant')
            AND (
              (m.id IS NULL AND l.is_trigger)
              OR (m.id IS NOT NULL AND (m.conversation_id <> g.conversation_id OR m.role <> l.role_snapshot))
              OR (l.is_trigger AND (m.deleted_at IS NOT NULL OR m.hidden OR coalesce(m.edited_at > g.created_at, false)))
            )
        ) invalid_inputs,
        g.runtime_snapshot->'cc' cc,
        g.runtime_snapshot->'kiro' kiro,
        g.runtime_snapshot->>'call_event_prefix' call_event_prefix,
        g.runtime_snapshot->>'call_tone_suffix' call_tone_suffix,
        g.runtime_snapshot->'memory_recall'->>'renderedReference' rendered_reference,
        g.runtime_snapshot->>'context_budget_notice' context_budget_notice,
        coalesce(
          g.runtime_snapshot->'wakeup'->>'prompt',
          (
            SELECT value->>'content'
            FROM jsonb_array_elements(coalesce(g.runtime_snapshot->'context_messages', '[]')) value
            WHERE value->>'isTrigger' = 'true'
              AND (value->>'messageId' LIKE 'reading-trigger:%' OR value->>'messageId' LIKE 'wakeup:%')
            LIMIT 1
          )
        ) internal_query,
        coalesce(jsonb_path_query_array(g.runtime_snapshot, '$.memory_recall.items[*] ? (@.policy == "RECALL").id'), '[]') AS frozen_ids,
        coalesce(jsonb_path_query_array(g.runtime_snapshot, '$.context_messages[*] ? (@.isTrigger != true).recallReferences[*]'), '[]') AS references
      FROM generation g
      JOIN conversation c ON c.id = g.conversation_id AND c.agent_id = g.agent_id
      JOIN ai_actor a ON a.id = g.agent_id
      WHERE g.id = ${id}
        AND g.agent_id = ${agent}
        AND g.status IN ('pending', 'running', 'completed')
        AND c.deleted_at IS NULL
        AND c.internal_task_id IS NULL
        AND a.status = 'active'
        AND g.runtime_snapshot->'maintenance_task_id' IS NULL
        AND (${mode} <> 'shadow' OR g.status = 'completed')
    `)
  ).rows[0];

  if (!g) throw changed('generation_unavailable');
  if (!g.epoch_owned) throw changed('epoch_ownership');
  if (mode === 'active' && g.epoch !== g.current_epoch_id) throw changed('epoch_changed');
  if (g.invalid_inputs) throw changed('input_deleted_edited_or_wrong_scope');

  const rawRows = (
    await db.execute<ProofRow>(sql`
      WITH frozen AS MATERIALIZED (
        SELECT value->>'messageId' id, value->>'sourceContent' source
        FROM generation gen
        CROSS JOIN LATERAL jsonb_array_elements(coalesce(gen.runtime_snapshot->'context_messages', '[]'))
        WHERE gen.id = ${id}
      )
      SELECT
        l.message_id AS id,
        m.content,
        coalesce(frozen.source, l.content_snapshot) AS original,
        l.content_snapshot AS link_snapshot,
        l.role_snapshot AS role,
        l.is_trigger,
        (m.id IS NULL) AS missing_message,
        coalesce(m.deleted_at IS NOT NULL, false) AS is_deleted,
        coalesce(m.hidden, false) AS is_hidden,
        coalesce(m.source_event->>'kind', '') AS source_kind,
        coalesce(m.edited_at > gen.created_at, false) AS edited_after,
        EXISTS(
          SELECT 1 FROM chat_turn_selection s
          WHERE s.message_id = l.message_id AND s.generation_id <> gen.id
        ) AS stale_selection
      FROM generation_message_link l
      JOIN generation gen ON gen.id = l.generation_id
      LEFT JOIN message m ON m.id = l.message_id
        AND m.conversation_id = ${g.conversation_id}
        AND m.role = l.role_snapshot
      LEFT JOIN frozen ON frozen.id = l.message_id
      WHERE l.generation_id = ${id}
        AND l.direction = 'input'
        AND l.role_snapshot IN ('user', 'assistant')
        AND (m.id IS NULL OR m.source_event IS NULL OR m.source_event->>'kind' = 'call_turn')
      ORDER BY l.seq_in_generation
    `)
  ).rows;

  const currentWrappers = {
    call_event_prefix: g.call_event_prefix,
    call_tone_suffix: g.call_tone_suffix,
    rendered_reference: g.rendered_reference,
    context_budget_notice: g.context_budget_notice,
  };

  const triggerRows = rawRows.filter((r) => r.is_trigger && r.role === 'user');
  if (!triggerRows.length && !g.internal_query) {
    throw changed('trigger_or_frozen_input_mismatch');
  }

  for (const r of triggerRows) {
    if (r.missing_message || r.is_deleted || r.is_hidden || r.edited_after || r.stale_selection || r.content === null) {
      throw changed('trigger_or_frozen_input_mismatch');
    }
    if (r.content !== r.original) {
      const proven = await verifyInjectedComposition(db, agent, g.conversation_id, id, g.cutoff_at, r, currentWrappers);
      if (!proven) throw changed('trigger_or_frozen_input_mismatch');
    }
  }

  const allHistory = rawRows.filter((r) => !r.is_trigger);
  const olderHistory = allHistory.slice(0, -2);
  const recentHistory = allHistory.slice(-2);

  let partialSourceEvidence = false;
  let skippedHistoryCount = 0;
  const usableRecent: Array<{ role: 'user' | 'assistant'; prose: string }> = [];
  const sourceKeyRows: Array<[string, string]> = [];

  for (const r of triggerRows) {
    sourceKeyRows.push([r.id, digest(r.content ?? r.original)]);
  }

  for (const r of olderHistory) {
    if (r.missing_message || r.is_deleted || r.is_hidden || r.edited_after || r.content === null) {
      partialSourceEvidence = true;
      skippedHistoryCount++;
      continue;
    }
    if (r.content !== r.original) {
      const proven = await verifyInjectedComposition(db, agent, g.conversation_id, id, g.cutoff_at, r, currentWrappers);
      if (!proven) {
        // Older ancient context beyond the auxiliary window is degraded safely rather than killing recall.
        partialSourceEvidence = true;
        skippedHistoryCount++;
        continue;
      }
    }
    sourceKeyRows.push([r.id, digest(r.content)]);
  }

  for (const r of recentHistory) {
    if (r.missing_message || r.is_deleted || r.is_hidden || r.edited_after || r.content === null) {
      partialSourceEvidence = true;
      skippedHistoryCount++;
      continue;
    }
    if (r.content !== r.original) {
      const proven = await verifyInjectedComposition(db, agent, g.conversation_id, id, g.cutoff_at, r, currentWrappers);
      if (!proven) throw changed('trigger_or_frozen_input_mismatch');
      usableRecent.push({ role: r.role, prose: r.content });
      sourceKeyRows.push([r.id, digest(r.content)]);
    } else {
      usableRecent.push({ role: r.role, prose: r.original });
      sourceKeyRows.push([r.id, digest(r.original)]);
    }
  }

  sourceKeyRows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const query = planQuery(
    triggerRows.map((r) => ({ role: r.role, prose: r.content!, effective: true, internal: false })),
    usableRecent.map((r) => ({ role: r.role, prose: r.prose, effective: true, internal: false })),
    'pending',
  );
  if (!query.current && g.internal_query) {
    query.current = Array.from(g.internal_query.normalize('NFKC').trim()).slice(0, 2000).join('');
  }
  const sourceKey = digest({
    agent,
    conversation: g.conversation_id,
    epoch: g.epoch,
    rows: sourceKeyRows,
    internal: g.internal_query ? digest(g.internal_query) : null,
    id,
  });
  query.sourceKey = sourceKey;

  return {
    g,
    rows: rawRows,
    query,
    sourceKey,
    cutoffAt: g.cutoff_at,
    partialSourceEvidence,
    skippedHistoryCount,
  };
}

export async function shadowSource(db: DbClient, id: string, agent: string, mode: ReviewerExecutionMode = 'active') {
  const { g, query, sourceKey, cutoffAt, partialSourceEvidence, skippedHistoryCount } = await reviewerSourceProof(db, id, agent, mode);
  let validNativeIds: Set<string> | undefined;
  if (g.cc?.requestedSessionId) {
    // Keep exact PostgreSQL timestamp precision at compaction/current-generation boundaries.
    // The shared chat helper remains unchanged; shadow cannot reuse a compacted replay itself.
    const runs = (
      await db.execute<{ id: string; eligible: boolean }>(sql`WITH boundary AS (
   SELECT max(old.created_at) at FROM generation old JOIN cc_generation_run r ON r.generation_id=old.id WHERE old.agent_id=${agent} AND old.conversation_id=${g.conversation_id} AND (r.captured_session_id=${g.cc.requestedSessionId} OR (r.session_mode='resume' AND r.requested_session_id=${g.cc.requestedSessionId})) AND old.runtime_snapshot->>'native_context_visibility'='compacted-unverified'
  ) SELECT old.id,old.status='completed' AND old.created_at>coalesce(boundary.at,'epoch'::timestamptz) AND old.created_at<(SELECT created_at FROM generation WHERE id=${id}) AS eligible FROM generation old JOIN cc_generation_run r ON r.generation_id=old.id CROSS JOIN boundary WHERE old.agent_id=${agent} AND old.conversation_id=${g.conversation_id} AND r.captured_session_id=${g.cc.requestedSessionId}`)
    ).rows;
    validNativeIds = new Set(runs.filter((r) => r.eligible).map((r) => r.id));
  }
  const native = g.cc?.requestedSessionId
    ? await nativeRecallEntries(db, g.cc.requestedSessionId, { agentId: agent, conversationId: g.conversation_id })
    : [];
  const kiroNative =
    !g.cc?.requestedSessionId && g.kiro && g.kiro.mode !== 'new' && g.kiro.requestedSessionId
      ? await kiroNativeRecallEntries(db, g.kiro.requestedSessionId, {
          agentId: agent,
          conversationId: g.conversation_id,
          beforeGenerationId: id,
          ...(mode === 'shadow' ? { beforeCreatedAt: cutoffAt } : {}),
        })
      : [];
  const before = g.cc?.requestedSessionId ? native.filter((e) => validNativeIds?.has(e.generationId)) : kiroNative;
  // For native continuation the backend replay is not proof of native delivery (same rule as GenerationCreateService).
  const isNativeContinuation = Boolean((g.cc && g.cc.mode !== 'new') || (g.kiro && g.kiro.mode !== 'new'));
  const references = isNativeContinuation ? [] : g.references;
  const retainedMessages: NormalizedInputMessage[] = references.length
    ? [{ messageId: 'shadow-effective-reference-only', role: 'user', content: '', recallReferences: references }]
    : [];
  const epochDelivered = await deliveredEpochRecallIds(db, {
    agentId: agent,
    conversationId: g.conversation_id,
    epochId: g.epoch,
    ccSessionId: g.cc?.mode === 'resume' ? g.cc.requestedSessionId : undefined,
    kiroSessionId: !g.cc?.requestedSessionId && g.kiro && g.kiro.mode !== 'new' ? g.kiro.requestedSessionId : undefined,
    kiroCompactedRebuild: !g.cc?.requestedSessionId && g.kiro?.rebuildReason === 'context_compacted',
    beforeGenerationId: id,
    ...(mode === 'shadow' ? { beforeCreatedAt: cutoffAt } : {}),
  });
  if (g.cc?.mode === 'fork') {
    const forkRow = (
      await db.execute<{ forked_from_conversation_id: string | null; epoch_id: string | null }>(sql`
        SELECT b.forked_from_conversation_id, p.current_epoch_id AS epoch_id
        FROM cc_session_binding b
        JOIN conversation p ON p.id = b.forked_from_conversation_id
        WHERE b.conversation_id = ${g.conversation_id}
      `)
    ).rows[0];
    if (forkRow?.forked_from_conversation_id) {
      const forkedIds = await deliveredEpochRecallIds(db, {
        agentId: agent,
        conversationId: forkRow.forked_from_conversation_id,
        epochId: forkRow.epoch_id,
        ccSessionId: g.cc.requestedSessionId,
        beforeGenerationId: id,
        ...(mode === 'shadow' ? { beforeCreatedAt: cutoffAt } : {}),
      });
      for (const fid of forkedIds) epochDelivered.add(fid);
    }
  }
  return {
    sourceKey,
    query,
    g,
    cutoffAt,
    partialSourceEvidence,
    skippedHistoryCount,
    scope: {
      agentId: agent,
      sourceKey,
      currentSourceKey: sourceKey,
      retainedMessages,
      nativeReferences: before,
      epochDeliveredIds: [...epochDelivered],
      cutoff: { asOf: cutoffAt, excludeGenerationId: id },
    },
  };
}
