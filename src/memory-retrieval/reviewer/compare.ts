import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { RecallReviewerService } from './service.js';
import { requireSession } from '../../routes/session-guard.js';
import { AppError } from '../../errors/AppError.js';
import { GenerationRepository, ConversationRepository } from '../../repository/index.js';
import { frozenMemoryView } from '../../managed-memory/snapshot-route.js';
import type { MemoryRecallSnapshot } from '../../memory-recall/types.js';
import { MAX_RECALL_UNITS } from '../../context/recall-epoch-ledger.js';
import { recallCandidate } from '../candidates.js';
import { ManagedMemoryService } from '../../managed-memory/service.js';

interface CandidateMeta {
  id: string;
  kind?: string;
  version: number;
  append_epoch: number;
  content_hash: string;
  person_id?: string;
  dependencies?: string[];
  dependency_for?: string[];
}
interface Evidence {
  schema_version?: number;
  selected_ids?: string[];
  candidates?: CandidateMeta[];
  vector_status?: string;
  vector_reason?: string;
}

export function registerRecallCompareRoutes(app: FastifyInstance, s: RecallReviewerService) {
  const base = '/api/v1/conversations/:conversation_id/generations/:generation_id/memory-compare';
  async function context(
    req: Parameters<typeof requireSession>[0] & { params: unknown },
    reply: { header: (k: string, v: string) => unknown },
  ) {
    const user = requireSession(req).userId;
    await s.retrieval.authorize(user);
    reply.header('cache-control', 'private, no-store');
    reply.header('pragma', 'no-cache');
    reply.header('vary', 'Cookie');
    const p = req.params as { conversation_id: string; generation_id: string; memory_id?: string; side?: string };
    const c = await new ConversationRepository(s.db).findById(p.conversation_id),
      g = await new GenerationRepository(s.db).findById(p.generation_id);
    if (!c || c.deletedAt || c.internalTaskId || !g || g.conversationId !== c.id || g.agentId !== c.agentId)
      throw new AppError('not_found', { message: '本轮对照不可读取' });
    await s.retrieval.assertAgent(c.agentId);
    const run = (
      await s.db.execute<{ status: string; private_evidence: Evidence; metrics: Record<string, unknown>; created_at: Date }>(
        sql`SELECT status,private_evidence,metrics,created_at FROM memory_reviewer_run_v1 WHERE generation_id=${g.id} AND agent_id=${g.agentId}`,
      )
    ).rows[0];
    const snapshot = (g.runtimeSnapshot as { memory_recall?: MemoryRecallSnapshot }).memory_recall;
    return { p, c, g, run, snapshot };
  }

  app.get(base, async (req, reply) => {
    const { g, c, run, snapshot } = await context(req, reply),
      view = frozenMemoryView(snapshot, g.systemPromptSnapshot);
    const actual = view.items.map((item) => {
      const frozen = snapshot?.items.find((i) => i.id === ('id' in item ? item.id : undefined));
      return { ...item, ...(frozen?.projectionHash ? { id: frozen.id } : {}), viewable: !!frozen?.projectionHash };
    });
    const chosen =
      run?.status === 'completed' && ['selected', 'empty'].includes(String(run.metrics.reason))
        ? (run.private_evidence.selected_ids ?? []).slice(0, MAX_RECALL_UNITS)
        : [];
    const participation =
      g.parentGenerationId && !(g.runtimeSnapshot as { last_turn_rebuild?: boolean }).last_turn_rebuild
        ? undefined
        : ((g.runtimeSnapshot as { recall_shadow?: { config_version: number }; recall_active?: unknown }).recall_shadow ??
          (run && !(g.runtimeSnapshot as { recall_active?: unknown }).recall_active ? { config_version: 0 } : undefined));
    let pending: null | { status: string; reason: string; selected: never[] } = null;
    if (!run && participation) {
      const reason =
        g.status === 'completed'
          ? 'queued'
          : g.status === 'pending' || g.status === 'running'
            ? 'not_ready'
            : 'generation_not_completed';
      pending = { status: reason === 'queued' ? 'queued' : reason === 'not_ready' ? 'not_ready' : 'skipped', reason, selected: [] };
    }
    const selected = [];
    for (const id of chosen) {
      const meta = run!.private_evidence.candidates?.find((m) => m.id === id),
        live = await recallCandidate(s.db, c.agentId, id);
      if (meta && live?.version === meta.version && live.appendEpoch === meta.append_epoch && live.contentHash === meta.content_hash) {
        const deps: Array<{ id: string; title: string; section: string; viewable: boolean }> = [];
        for (const depId of meta.dependencies ?? []) {
          const depMeta = run!.private_evidence.candidates?.find((m) => m.id === depId);
          const depLive = await recallCandidate(s.db, c.agentId, depId);
          if (
            depMeta &&
            depLive &&
            depLive.version === depMeta.version &&
            depLive.appendEpoch === depMeta.append_epoch &&
            depLive.contentHash === depMeta.content_hash
          ) {
            deps.push({ id: depId, title: depLive.title, section: depLive.section, viewable: true });
          } else {
            deps.push({ id: depId, title: '记忆已变更 / 不可查看', section: 'SOCIAL_PERSON', viewable: false });
          }
        }
        selected.push({
          id,
          title: live.title,
          section: live.section,
          person_id: live.personId,
          event_id: live.eventId,
          viewable: true,
          ...(deps.length ? { dependencies: deps } : {}),
        });
      } else {
        selected.push({ id, title: '记忆已变更 / 不可查看', viewable: false });
      }
    }
    return {
      generation_id: g.id,
      conversation_id: c.id,
      agent_id: g.agentId,
      memory: {
        ...view,
        items: actual,
        ...((g.runtimeSnapshot as { recall_active?: { pending: boolean } }).recall_active?.pending ? { status: 'loading' } : {}),
      },
      actual_algorithm: snapshot?.retrieval?.algorithm ?? 'classic_keyword',
      shadow:
        participation && run
          ? {
              status: run.status,
              reason: run.metrics.reason ?? null,
              vector_status: run.private_evidence.vector_status ?? null,
              vector_reason: run.private_evidence.vector_reason ?? null,
              ...(run.metrics.partial_source_evidence ? { partial_source_evidence: true } : {}),
              selected,
            }
          : pending,
    };
  });

  app.get(base + '/diagnostics', async (req, reply) => {
    const { g, c, run, snapshot } = await context(req, reply);
    const after = String((req.query as { after?: string })?.after ?? '');
    const candidates = (
      await s.db.execute<{ source_id: string; metadata: unknown }>(
        sql`SELECT source_id,metadata FROM memory_reviewer_candidate_v1 WHERE generation_id=${g.id} AND source_id>${after} ORDER BY source_id LIMIT 129`,
      )
    ).rows;
    // Private IDs/ranks only on this authenticated, on-demand route; never in ordinary diagnostics/export.
    return {
      generation_id: g.id,
      conversation_id: c.id,
      agent_id: g.agentId,
      actual: {
        algorithm: snapshot?.retrieval?.algorithm ?? 'classic_keyword',
        status: frozenMemoryView(snapshot, g.systemPromptSnapshot).status,
        items: (snapshot?.items ?? [])
          .filter((i) => i.policy === 'RECALL' && !!snapshot?.renderedReference?.includes(i.content))
          .map((i) => ({
            id: i.id,
            version: i.memoryVersion ?? null,
            content_hash: i.contentHash,
            truncated: i.truncated,
            ...(i.dependencies?.length ? { dependency_ids: i.dependencies.map((d) => d.id) } : {}),
          })),
      },
      status: run?.status ?? 'not_participating_or_expired',
      metrics: run?.metrics ?? null,
      evidence: run
        ? {
            ...run.private_evidence,
            ...(candidates.length ? { candidates: candidates.slice(0, 128).map((x) => x.metadata) } : {}),
          }
        : null,
      next_cursor: candidates.length > 128 ? candidates[127]!.source_id : null,
    };
  });

  app.get(base + '/:side/:memory_id', async (req, reply) => {
    const { p, g, c, run, snapshot } = await context(req, reply);
    let meta: CandidateMeta | undefined;
    let depMetas: CandidateMeta[] = [];
    if (
      p.side === 'shadow' &&
      run?.status === 'completed' &&
      ['selected', 'empty'].includes(String(run.metrics.reason))
    ) {
      const selectedIds = run.private_evidence.selected_ids ?? [];
      const found = run.private_evidence.candidates?.find(
        (m) =>
          m.id === p.memory_id &&
          (selectedIds.includes(m.id) || (m.dependency_for?.some((eid) => selectedIds.includes(eid)) ?? false)),
      );
      if (found) {
        meta = found;
        depMetas = (found.dependencies ?? [])
          .map((depId) => run.private_evidence.candidates?.find((m) => m.id === depId))
          .filter((d): d is CandidateMeta => Boolean(d));
      }
    }
    if (p.side === 'actual') {
      const shown = frozenMemoryView(snapshot, g.systemPromptSnapshot);
      const item = snapshot?.items.find((i) => i.id === p.memory_id && i.policy === 'RECALL');
      if (item?.projectionHash && item.memoryVersion !== undefined && shown.items.some((i) => 'id' in i && i.id === item.id)) {
        meta = { id: item.id, version: item.memoryVersion, append_epoch: item.appendEpoch ?? 0, content_hash: item.projectionHash };
        depMetas = (item.dependencies ?? []).map((d) => ({
          id: d.id,
          version: d.memoryVersion,
          append_epoch: 0,
          content_hash: d.projectionHash,
        }));
      } else {
        // Also allow opening a bundled social_person dependency from actual view.
        const owner = snapshot?.items.find(
          (i) => i.policy === 'RECALL' && i.dependencies?.some((d) => d.id === p.memory_id) && shown.items.some((sItem) => 'id' in sItem && sItem.id === i.id),
        );
        const dep = owner?.dependencies?.find((d) => d.id === p.memory_id);
        if (dep) {
          meta = { id: dep.id, version: dep.memoryVersion, append_epoch: 0, content_hash: dep.projectionHash };
        }
      }
    }
    if (!meta) throw new AppError('not_found', { message: '记忆历史版本不可查看' });
    return s.db.transaction(async (db) => {
      // Acquire only the requested record's locks, never every candidate's projection.
      await db.execute(sql`SELECT id FROM managed_memory WHERE id=${meta!.id} AND agent_id=${g.agentId} FOR SHARE`);
      await db.execute(sql`SELECT id FROM social_person_v03 WHERE id=${meta!.id} AND agent_id=${g.agentId} FOR SHARE`);
      await db.execute(sql`SELECT id FROM social_event_v03 WHERE id=${meta!.id} AND agent_id=${g.agentId} FOR SHARE`);
      const live = await recallCandidate(db, c.agentId, meta!.id);
      if (!live || live.version !== meta!.version || live.appendEpoch !== meta!.append_epoch || live.contentHash !== meta!.content_hash)
        throw new AppError('version_conflict', { message: '记忆已变更 / 不可查看', userMessage: '记忆已变更 / 不可查看' });
      const dependencies: Array<{ id: string; title: string; content: string; section: string; version: number }> = [];
      for (const depMeta of depMetas) {
        await db.execute(sql`SELECT id FROM social_person_v03 WHERE id=${depMeta.id} AND agent_id=${g.agentId} FOR SHARE`);
        const depLive = await recallCandidate(db, c.agentId, depMeta.id);
        if (
          depLive &&
          depLive.version === depMeta.version &&
          depLive.appendEpoch === depMeta.append_epoch &&
          depLive.contentHash === depMeta.content_hash
        ) {
          dependencies.push({
            id: depLive.id,
            title: depLive.title,
            content: depLive.deliveryContent,
            section: depLive.section,
            version: depLive.version,
          });
        }
      }
      // Existing authorized memory reader, no replacement with a different revision.
      return {
        memory:
          live.kind === 'managed_memory'
            ? await new ManagedMemoryService(db).get(c.agentId, meta!.id)
            : { id: live.id, title: live.title, content: live.deliveryContent, section: live.section, version: live.version, person_id: live.personId },
        ...(dependencies.length ? { dependencies } : {}),
      };
    });
  });
}
