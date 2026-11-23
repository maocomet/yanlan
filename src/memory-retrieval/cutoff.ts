import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';

export interface RecallCutoff {
  asOf?: Date | string;
  excludeGenerationId?: string;
  allowHistoricalReconstruction?: boolean;
}

export function cutoffIso(cutoff?: RecallCutoff): string | null {
  if (!cutoff?.asOf) return null;
  return cutoff.asOf instanceof Date ? cutoff.asOf.toISOString() : cutoff.asOf;
}

export interface ReconstructedManagedMemory {
  id: string;
  title: string;
  content: string;
  keywords: string[];
  version: number;
  append_epoch: number;
  section: string;
  appends: Array<{ content: string; created_at: string }>;
}

export interface ReconstructedSocialPerson {
  id: string;
  version: number;
  data: Record<string, unknown>;
}

export interface ReconstructedSocialEvent {
  id: string;
  person_id: string;
  title: string;
  content: string;
  keywords: string[];
  occurred_at: string | null;
  version: number;
}

/**
 * Checks whether a candidate row was created or modified after the generation cutoff (or by a
 * tool call belonging to the same generation). When allowed and a format-2 audit snapshot exists,
 * reconstructs the exact pre-cutoff state; otherwise returns `'skip'` so post-cutoff writes
 * never masquerade as pre-existing recall evidence.
 */
export async function resolveCutoffRecord(
  db: DbClient,
  agentId: string,
  kind: 'managed_memory' | 'social_person' | 'social_event',
  id: string,
  timestamps: { createdAt: Date | string; updatedAt: Date | string; hasPostCutoffAppend?: boolean },
  cutoff?: RecallCutoff,
): Promise<
  | { status: 'live' }
  | { status: 'skip' }
  | { status: 'reconstructed'; managed?: ReconstructedManagedMemory; person?: ReconstructedSocialPerson; event?: ReconstructedSocialEvent }
> {
  if (!cutoff || (!cutoff.asOf && !cutoff.excludeGenerationId)) return { status: 'live' };

  const asOfIso = cutoffIso(cutoff);
  const excludeGenId = cutoff.excludeGenerationId ?? '';
  const createdMs = new Date(timestamps.createdAt).getTime();
  const updatedMs = new Date(timestamps.updatedAt).getTime();
  const asOfMs = asOfIso ? Date.parse(asOfIso) : Number.POSITIVE_INFINITY;

  // Compare sub-millisecond strings when PG Date/string includes microseconds? Fallback to PG comparison for exact precision.
  const timing = (
    await db.execute<{ created_after: boolean; updated_after: boolean; created_by_gen: boolean }>(sql`
      SELECT
        ${asOfIso}::timestamptz IS NOT NULL AND ${timestamps.createdAt instanceof Date ? timestamps.createdAt.toISOString() : String(timestamps.createdAt)}::timestamptz > ${asOfIso}::timestamptz AS created_after,
        ${asOfIso}::timestamptz IS NOT NULL AND ${timestamps.updatedAt instanceof Date ? timestamps.updatedAt.toISOString() : String(timestamps.updatedAt)}::timestamptz > ${asOfIso}::timestamptz AS updated_after,
        (${excludeGenId} <> '' AND EXISTS (
          SELECT 1 FROM tool_call tc
          WHERE tc.generation_id = ${excludeGenId}
            AND tc.tool_name IN ('memory_create','social_person_create','social_event_create')
            AND tc.result->>'id' = ${id}
        )) AS created_by_gen
    `)
  ).rows[0];

  const createdAfter = timing?.created_after || (Number.isFinite(asOfMs) && createdMs > asOfMs);
  const createdByGen = Boolean(timing?.created_by_gen);
  if (createdAfter || createdByGen) return { status: 'skip' };

  let mutatedByGen = false;
  if (excludeGenId) {
    mutatedByGen = (
      await db.execute(sql`
        SELECT 1 FROM memory_mutation_v03 mm
        JOIN tool_call tc ON mm.before_state->>'source' = 'tool:' || tc.id
        WHERE mm.agent_id = ${agentId} AND mm.memory_id = ${id} AND tc.generation_id = ${excludeGenId}
        LIMIT 1
      `)
    ).rows.length > 0;
  }

  const updatedAfter = Boolean(timing?.updated_after || (Number.isFinite(asOfMs) && updatedMs > asOfMs) || timestamps.hasPostCutoffAppend || mutatedByGen);
  if (!updatedAfter) return { status: 'live' };

  if (cutoff.allowHistoricalReconstruction === false) return { status: 'skip' };

  const mutation = (
    await db.execute<{ action: string; before_state: Record<string, unknown> }>(sql`
      SELECT action, before_state
      FROM memory_mutation_v03
      WHERE agent_id = ${agentId}
        AND memory_id = ${id}
        AND action NOT IN ('user_opinion_proposal','user_opinion_confirmed','relation_operation')
        AND (
          (${asOfIso}::timestamptz IS NOT NULL AND created_at > ${asOfIso}::timestamptz)
          OR (${excludeGenId} <> '' AND EXISTS (
            SELECT 1 FROM tool_call tc
            WHERE tc.generation_id = ${excludeGenId}
              AND before_state->>'source' = 'tool:' || tc.id
          ))
        )
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `)
  ).rows[0];

  if (!mutation || mutation.before_state?.format !== 2 || !mutation.before_state.before || typeof mutation.before_state.before !== 'object') {
    return { status: 'skip' };
  }

  const before = mutation.before_state.before as Record<string, unknown>;
  if (before.deleted_at) return { status: 'skip' };

  if (kind === 'managed_memory') {
    if (
      before.read_policy !== 'RECALL' ||
      before.lifecycle_state !== 'active' ||
      before.fixed_slot !== null ||
      (before.section === 'INTIMACY' && Array.isArray(before.keywords) && before.keywords.includes('__yanlan_intimacy_preferences'))
    ) {
      return { status: 'skip' };
    }
    const appends = Array.isArray(before.appends)
      ? before.appends
          .filter((a): a is { content: string; created_at: string } => typeof a === 'object' && a !== null && typeof (a as { content?: unknown }).content === 'string')
          .map((a) => ({ content: a.content, created_at: String(a.created_at) }))
      : [];
    return {
      status: 'reconstructed',
      managed: {
        id,
        title: String(before.title ?? ''),
        content: String(before.content ?? ''),
        keywords: Array.isArray(before.keywords) ? before.keywords.map(String) : [],
        version: Number(before.version ?? 1),
        append_epoch: Number(before.append_epoch ?? 0),
        section: String(before.section ?? 'DAILY'),
        appends,
      },
    };
  }

  if (kind === 'social_person') {
    const data = typeof before.data === 'object' && before.data !== null ? (before.data as Record<string, unknown>) : null;
    if (!data || (data.read_policy ?? 'RECALL') !== 'RECALL') return { status: 'skip' };
    return {
      status: 'reconstructed',
      person: {
        id,
        version: Number(before.version ?? 1),
        data,
      },
    };
  }

  return {
    status: 'reconstructed',
    event: {
      id,
      person_id: String(before.person_id ?? ''),
      title: String(before.title ?? ''),
      content: String(before.content ?? ''),
      keywords: Array.isArray(before.keywords) ? before.keywords.map(String) : [],
      occurred_at: before.occurred_at !== null && before.occurred_at !== undefined ? String(before.occurred_at) : null,
      version: Number(before.version ?? 1),
    },
  };
}
