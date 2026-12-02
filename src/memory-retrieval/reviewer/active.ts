import { sql } from 'drizzle-orm';
import { GenerationRepository } from '../../repository/index.js';
import type { RuntimeSnapshot } from '../../chat/types.js';
import type { ContextAssembler } from '../../context/assembler.js';
import { fitDeduplicatedRecall } from '../../context/recall-dedup.js';
import { deliveredEpochRecallIds, MAX_RECALL_UNITS } from '../../context/recall-epoch-ledger.js';
import { withMemoryReference } from '../../context/memory-reference.js';
import { recallCandidate, frozenCandidate } from '../candidates.js';
import { digest } from '../projection.js';
import { ManagedMemoryService } from '../../managed-memory/service.js';
import type { FrozenMemoryDependency, MemoryRecallSnapshot } from '../../memory-recall/types.js';
import { buildRecallMemoryPrompt } from '../../managed-memory/prompts.js';
import type { RecallReviewerWorker } from './worker.js';
import type { CandidateEvidence } from './scoring.js';

/** Final freeze before runtime dispatch. Paid review is awaited outside every transaction;
 * no native Session, tools, chat messages or model requests are replayed here. */
export async function prepareActiveRecall(worker: RecallReviewerWorker, assembler: ContextAssembler, id: string) {
  const s = worker.service,
    gen = await new GenerationRepository(s.db).findById(id);
  if (!gen || !['pending', 'running'].includes(gen.status)) return;
  const initial = gen.runtimeSnapshot as RuntimeSnapshot;
  if (!initial.recall_active?.pending) return;
  const c = await s.config(gen.agentId!);
  await s.db.execute(
    sql`INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,execution_mode) VALUES(${id},${gen.agentId!},${c.version},'active') ON CONFLICT DO NOTHING`,
  );
  await worker.waitFor(id);
  await s.db.transaction(async (db) => {
    await db.execute(sql`SELECT id FROM ai_actor WHERE id=${gen.agentId!} FOR SHARE`);
    const locked = (
      await db.execute<{
        runtime_snapshot: RuntimeSnapshot;
        system_prompt_snapshot: string;
        status: string;
        cutoff_at: string;
      }>(sql`
        SELECT
          g.runtime_snapshot,
          g.system_prompt_snapshot,
          g.status,
          to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff_at
        FROM generation g
        JOIN conversation c ON c.id = g.conversation_id
        WHERE g.id = ${id} AND c.deleted_at IS NULL AND c.current_epoch_id IS NOT DISTINCT FROM ${initial.context_epoch_id ?? null}
        FOR UPDATE OF g, c
      `)
    ).rows[0];
    if (!locked || !['pending', 'running'].includes(locked.status) || !locked.runtime_snapshot.recall_active?.pending) return;
    const snapshot = locked.runtime_snapshot;
    const run = (
      await db.execute<{
        status: string;
        metrics: { reason?: string; candidate_count?: number; vector_indexed?: number; total_duration_ms?: number };
        source_snapshot: {
          scope: { nativeReferences: import('../../context/recall-dedup.js').RecallContextEntry[]; epochDeliveredIds?: string[] };
        } | null;
        private_evidence: { selected_ids?: string[]; candidates?: CandidateEvidence[] };
      }>(sql`SELECT status,metrics,source_snapshot,private_evidence FROM memory_reviewer_run_v1 WHERE generation_id=${id}`)
    ).rows[0];
    const good = run?.status === 'completed' && ['selected', 'empty', 'no_candidates'].includes(run.metrics.reason ?? '');
    const baseRecall = snapshot.memory_recall!;
    const activeCutoff = { asOf: locked.cutoff_at, excludeGenerationId: id, allowHistoricalReconstruction: false };
    const epochDeliveredIds = await deliveredEpochRecallIds(db, {
      agentId: gen.agentId!,
      conversationId: gen.conversationId,
      epochId: snapshot.context_epoch_id ?? null,
      ccSessionId: snapshot.cc?.mode === 'resume' ? snapshot.cc.requestedSessionId : undefined,
      beforeGenerationId: id,
    });
    if (snapshot.cc?.mode === 'fork') {
      const forkRow = (
        await db.execute<{ forked_from_conversation_id: string | null; epoch_id: string | null }>(sql`
          SELECT b.forked_from_conversation_id, p.current_epoch_id AS epoch_id
          FROM cc_session_binding b
          JOIN conversation p ON p.id = b.forked_from_conversation_id
          WHERE b.conversation_id = ${gen.conversationId}
        `)
      ).rows[0];
      if (forkRow?.forked_from_conversation_id) {
        const forkedIds = await deliveredEpochRecallIds(db, {
          agentId: gen.agentId!,
          conversationId: forkRow.forked_from_conversation_id,
          epochId: forkRow.epoch_id,
          ccSessionId: snapshot.cc.requestedSessionId,
          beforeGenerationId: id,
        });
        for (const fid of forkedIds) epochDeliveredIds.add(fid);
      }
    }
    const items = baseRecall.items.filter((i) => i.policy !== 'RECALL');
    if (good) {
      const metas = new Map((run.private_evidence.candidates ?? []).map((m) => [m.id, m]));
      const attachedPersons = new Set<string>();
      for (const selected of (run.private_evidence.selected_ids ?? []).slice(0, MAX_RECALL_UNITS)) {
        if (epochDeliveredIds.has(selected)) continue;
        const m = metas.get(selected);
        if (!m) continue;
        const table =
          m.kind === 'managed_memory'
            ? sql`managed_memory`
            : m.kind === 'social_person'
              ? sql`social_person_v03`
              : sql`social_event_v03`;
        const personId = m.person_id;
        if (personId) await db.execute(sql`SELECT id FROM social_person_v03 WHERE id=${personId} AND agent_id=${gen.agentId!} FOR SHARE`);
        await db.execute(sql`SELECT id FROM ${table} WHERE id=${selected} AND agent_id=${gen.agentId!} FOR SHARE`);
        const live = await recallCandidate(db, gen.agentId!, selected, activeCutoff);
        if (!live || live.version !== m.version || live.contentHash !== m.content_hash) continue;
        const frozen = frozenCandidate(live);
        if (live.kind === 'social_event') {
          const fkPersonId = personId ?? live.personId;
          if (!fkPersonId) continue;
          const personLive = await recallCandidate(db, gen.agentId!, fkPersonId, activeCutoff);
          const personMeta = metas.get(fkPersonId);
          if (!personLive || personLive.kind !== 'social_person') continue;
          if (personMeta && (personLive.version !== personMeta.version || personLive.contentHash !== personMeta.content_hash)) continue;
          const wantsDep = !m.dependencies?.length || m.dependencies.includes(personLive.id);
          if (wantsDep && !epochDeliveredIds.has(personLive.id) && !attachedPersons.has(personLive.id)) {
            attachedPersons.add(personLive.id);
            const depContent = personLive.deliveryContent.slice(0, 1500);
            const dep: FrozenMemoryDependency = {
              id: personLive.id,
              kind: 'social_person',
              title: personLive.title,
              section: 'SOCIAL_PERSON',
              memoryVersion: personLive.version,
              projectionHash: personLive.contentHash,
              content: depContent,
              contentHash: digest(depContent),
            };
            frozen.dependencies = [dep];
          }
        }
        items.push(frozen);
      }
    } else {
      // A missing/failed review is not "zero useful memories". Chat stays usable via a
      // clearly labelled classic fallback; never silently claims the reviewer succeeded.
      const fallback = await new ManagedMemoryService(db).recall({
        agentId: gen.agentId!,
        conversationId: gen.conversationId,
        includeAlways: false,
        poolForDedup: true,
        cutoff: activeCutoff,
        triggerText: baseRecall.query ?? '',
        modeConfig: {},
        toolDeclarations: [],
      });
      items.push(...fallback.items.filter((i) => i.policy === 'RECALL'));
    }
    const recall: MemoryRecallSnapshot = {
      ...baseRecall,
      items,
      status: items.length ? 'completed' : 'empty',
      completedAt: new Date().toISOString(),
      promptSections: {
        always: baseRecall.promptSections?.always ?? '',
        recall: buildRecallMemoryPrompt(items.filter((i) => i.policy === 'RECALL')),
      },
      retrieval: {
        algorithm: good ? 'recall-v1' : 'classic_keyword',
        mode: 'active',
        reason: good ? run.metrics.reason! : (run?.metrics.reason ?? 'reviewer_unavailable') + '_keyword_fallback',
        keywordCount: 0,
        vectorCount: run?.metrics.vector_indexed ?? 0,
        candidateCount: run?.metrics.candidate_count ?? 0,
        elapsedMs: run?.metrics.total_duration_ms ?? 0,
      },
      ...(!good ? { failureCode: run?.metrics.reason ?? 'reviewer_unavailable' } : {}),
    };
    const messages = structuredClone(snapshot.context_messages ?? []).map((m) => ({
      ...m,
      sourceContent: m.sourceContent ?? m.content,
    }));
    const byId = new Map(messages.map((m) => [m.messageId, m]));
    const base = {
      systemPrompt: locked.system_prompt_snapshot,
      messages,
      triggerMessageIds: messages.filter((m) => m.isTrigger).map((m) => m.messageId),
      truncatedCount: snapshot.context_policy?.truncatedMessageCount ?? 0,
      ...(snapshot.recall_active?.historyRounds
        ? {
            historyRounds: snapshot.recall_active.historyRounds.map((ids) =>
              ids.flatMap((mid) => (byId.has(mid) ? [byId.get(mid)!] : [])),
            ),
          }
        : {}),
    };
    const native = Boolean(
      (snapshot.cc && snapshot.cc.mode !== 'new') ||
        (snapshot.kiro && snapshot.kiro.mode !== 'new'),
    );
    const fitted = fitDeduplicatedRecall({
      snapshot: recall,
      generationId: id,
      nativeReferences: run?.source_snapshot?.scope.nativeReferences ?? [],
      epochDeliveredIds,
      recallLimit: MAX_RECALL_UNITS,
      recallTokenBudget: 4000,
      ...(native ? { eligible: () => false } : {}),
      fit: (reference) => assembler.includeMemoryReference(base, reference, snapshot.context_policy?.budget.inputTokens),
    });
    const last = fitted.assembled.messages.findLast((m) => m.isTrigger)?.messageId;
    const final: RuntimeSnapshot = {
      ...snapshot,
      memory_recall: fitted.snapshot,
      recall_active: { pending: false },
      context_messages: fitted.assembled.messages.map((m) => {
        const preserved = { ...m, sourceContent: m.sourceContent ?? m.content };
        return m.messageId === last && fitted.snapshot.renderedReference
          ? withMemoryReference(preserved, fitted.snapshot.renderedReference)
          : preserved;
      }),
      ...(snapshot.context_policy
        ? {
            context_policy: {
              ...snapshot.context_policy,
              truncatedMessageCount: fitted.assembled.truncatedCount,
              ...fitted.assembled.contextMetadata,
            },
          }
        : {}),
    };
    // Freeze input links to the effective causal subset too; no stale references enter
    // a later HistoryBuilder when the final recall displaced older context.
    const retained = fitted.assembled.messages.map((m) => m.messageId);
    await db.execute(
      sql`DELETE FROM generation_message_link WHERE generation_id=${id} AND direction='input' AND message_id NOT IN(SELECT jsonb_array_elements_text(${JSON.stringify(retained)}::jsonb))`,
    );
    for (const m of fitted.assembled.messages) {
      await db.execute(
        sql`UPDATE generation_message_link SET content_snapshot=${m.sourceContent ?? m.content} WHERE generation_id=${id} AND direction='input' AND message_id=${m.messageId}`,
      );
    }
    await db.execute(
      sql`UPDATE generation SET runtime_snapshot=${JSON.stringify(final)}::jsonb WHERE id=${id} AND status IN ('pending','running')`,
    );
    const deliveredRecall = fitted.snapshot.items.filter((i) => i.policy === 'RECALL');
    const includedDependencies = deliveredRecall.reduce((acc, i) => acc + (i.dependencies?.length ?? 0), 0);
    await db.execute(
      sql`UPDATE memory_reviewer_run_v1 SET metrics=metrics||${JSON.stringify({
        context_modified: true,
        injected_count: deliveredRecall.length,
        actually_injected_count: deliveredRecall.length,
        effective_recall_units: deliveredRecall.length,
        included_dependencies: includedDependencies,
        skipped_same_epoch: fitted.skippedSameEpochCount,
        recall_truncated: fitted.snapshot.contextTruncated,
      })}::jsonb WHERE generation_id=${id}`,
    );
  });
}
