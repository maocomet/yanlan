import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { digest } from './projection.js';
import type { Candidate } from './scoring-experiment/types.js';
import type { FrozenMemoryItem } from '../memory-recall/types.js';
import { cutoffIso, resolveCutoffRecord, type RecallCutoff } from './cutoff.js';

export interface RecallCandidate extends Candidate {
  section: string;
  personId?: string;
  eventId?: string;
  observedLiveVersion?: number;
}
interface Row extends Record<string, unknown> {
  id: string;
  kind: Candidate['kind'];
  title: string;
  content: string;
  keywords: string[];
  version: number;
  append_epoch: number;
  section: string;
  person_id: string | null;
  occurred_at: string | null;
  appends: { content: string; created_at: string }[];
  created_at: Date | string;
  updated_at: Date | string;
  has_post_cutoff_append?: boolean;
}
function formatSocialPersonContent(data: Record<string, unknown>) {
  const name = typeof data.name === 'string' ? data.name : '';
  const aliases = Array.isArray(data.aliases) ? data.aliases.filter((x): x is string => typeof x === 'string') : [];
  const lines = [
    '人物：' + name,
    aliases.length ? '别名：' + aliases.join('、') : null,
    typeof data.first_impression === 'string' ? '第一印象：' + data.first_impression : null,
    typeof data.opinion === 'string' ? '对人物的看法：' + data.opinion : null,
    typeof data.met_how === 'string' ? '认识方式：' + data.met_how : null,
    typeof data.contact === 'string' ? '联系方式：' + data.contact : null,
  ].filter((x): x is string => x !== null);
  return { title: name, content: lines.join('\n'), keywords: [name, ...aliases] };
}
/** Shared eligibility for paging and exact-ID reads. IDs are opaque; no name-based joins. */
function source(agent: string, cutoff?: RecallCutoff) {
  const asOfIso = cutoffIso(cutoff);
  return sql`
 SELECT m.id,'managed_memory'::text kind,m.title,m.content,m.keywords,m.version,m.append_epoch,m.section,NULL::text person_id,NULL::text occurred_at,
 coalesce((SELECT jsonb_agg(jsonb_build_object('content',a.content,'created_at',a.created_at) ORDER BY a.created_at,a.id) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND a.deleted_at IS NULL AND (${asOfIso}::timestamptz IS NULL OR a.created_at<=${asOfIso}::timestamptz) AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.memory_id=a.memory_id AND c.action='clear' AND c.before_state->>'format' IS DISTINCT FROM '2' AND c.created_at>=a.created_at))),'[]') appends,
 m.created_at,m.updated_at,(${asOfIso}::timestamptz IS NOT NULL AND EXISTS(SELECT 1 FROM memory_append_v03 a2 WHERE a2.memory_id=m.id AND a2.deleted_at IS NULL AND a2.created_at>${asOfIso}::timestamptz)) has_post_cutoff_append
 FROM managed_memory m WHERE m.agent_id=${agent} AND m.read_policy='RECALL' AND m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]') AND m.deleted_at IS NULL AND m.lifecycle_state='active'
 UNION ALL
 SELECT p.id,'social_person',coalesce(p.data->>'name',''),concat_ws(chr(10),'人物：'||coalesce(p.data->>'name',''),CASE WHEN jsonb_typeof(p.data->'aliases')='array' AND jsonb_array_length(p.data->'aliases')>0 THEN '别名：'||(SELECT string_agg(value,'、') FROM jsonb_array_elements_text(p.data->'aliases')) END,
 CASE WHEN p.data->>'first_impression' IS NOT NULL THEN '第一印象：'||(p.data->>'first_impression') END,CASE WHEN p.data->>'opinion' IS NOT NULL THEN '对人物的看法：'||(p.data->>'opinion') END,CASE WHEN p.data->>'met_how' IS NOT NULL THEN '认识方式：'||(p.data->>'met_how') END,CASE WHEN p.data->>'contact' IS NOT NULL THEN '联系方式：'||(p.data->>'contact') END),
 jsonb_build_array(coalesce(p.data->>'name',''))||CASE WHEN jsonb_typeof(p.data->'aliases')='array' THEN p.data->'aliases' ELSE '[]'::jsonb END,p.version,0,'SOCIAL_PERSON',p.id,NULL,'[]'::jsonb,
 p.created_at,p.updated_at,false
 FROM social_person_v03 p WHERE p.agent_id=${agent} AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 UNION ALL
 SELECT e.id,'social_event',e.title,e.content,e.keywords,e.version,0,'SOCIAL_EVENT',e.person_id,e.occurred_at::text,'[]'::jsonb,
 greatest(e.created_at,p.created_at),e.updated_at,false
 FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id
 WHERE e.agent_id=${agent} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 `;
}
function materialize(agent: string, r: Row, observedLiveVersion?: number): RecallCandidate {
  const body = [r.content, ...r.appends.map((a) => a.content)].filter(Boolean).join('\n');
  const deliveryContent =
    r.kind === 'social_event'
      ? '人物事件：' + r.title + '\n' + (r.occurred_at !== null ? '发生时间（Unix毫秒）：' + r.occurred_at + '\n' : '') + body
      : r.content + r.appends.map((a) => '\n[追加 ' + new Date(a.created_at).toISOString() + '] ' + a.content).join('');
  const contentHash = digest([r.title, r.keywords.join('、'), body].join('\n'));
  const stamp = { version: r.version, appendEpoch: r.append_epoch, contentHash };
  return {
    ...stamp,
    id: r.id,
    agentId: agent,
    kind: r.kind,
    title: r.title,
    section: r.section,
    keywords: r.keywords,
    body,
    deliveryContent,
    authorized: true,
    deleted: false,
    lifecycle: 'active',
    readPolicy: 'RECALL',
    live: stamp,
    ...(observedLiveVersion !== undefined ? { observedLiveVersion } : {}),
    ...(r.person_id ? { personId: r.person_id } : {}),
    ...(r.kind === 'social_event' ? { eventId: r.id } : {}),
    ...(r.occurred_at !== null ? { occurredAt: new Date(Number(r.occurred_at)).toISOString() } : {}),
    ...(r.kind === 'social_person' && r.title ? { entities: [r.title] } : {}),
  };
}
async function resolveRowWithCutoff(
  db: DbClient,
  agent: string,
  r: Row,
  cutoff?: RecallCutoff,
): Promise<RecallCandidate | null> {
  if (!cutoff || (!cutoff.asOf && !cutoff.excludeGenerationId)) {
    return materialize(agent, r);
  }
  const resolved = await resolveCutoffRecord(
    db,
    agent,
    r.kind,
    r.id,
    {
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      hasPostCutoffAppend: Boolean(r.has_post_cutoff_append),
    },
    cutoff,
  );
  if (resolved.status === 'skip') return null;
  if (resolved.status === 'live') return materialize(agent, r);
  if (resolved.managed) {
    return materialize(
      agent,
      {
        ...r,
        title: resolved.managed.title,
        content: resolved.managed.content,
        keywords: resolved.managed.keywords,
        version: resolved.managed.version,
        append_epoch: resolved.managed.append_epoch,
        section: resolved.managed.section,
        appends: resolved.managed.appends,
      },
      r.version,
    );
  }
  if (resolved.person) {
    const formatted = formatSocialPersonContent(resolved.person.data);
    return materialize(
      agent,
      {
        ...r,
        title: formatted.title,
        content: formatted.content,
        keywords: formatted.keywords,
        version: resolved.person.version,
      },
      r.version,
    );
  }
  if (resolved.event) {
    return materialize(
      agent,
      {
        ...r,
        person_id: resolved.event.person_id,
        title: resolved.event.title,
        content: resolved.event.content,
        keywords: resolved.event.keywords,
        occurred_at: resolved.event.occurred_at,
        version: resolved.event.version,
      },
      r.version,
    );
  }
  return null;
}
/** 128 is solely a transport page, never a corpus cap. Caller releases each page. */
export async function* recallCandidatePages(
  db: DbClient,
  agent: string,
  signal?: AbortSignal,
  options?: { cutoff?: RecallCutoff; stats?: { cutoffExcluded: number } },
): AsyncGenerator<RecallCandidate[]> {
  let after = '';
  for (;;) {
    if (signal?.aborted) throw new Error('reviewer_cancelled');
    const rows = (await db.execute<Row>(sql`SELECT * FROM (${source(agent, options?.cutoff)}) candidates WHERE id>${after} ORDER BY id LIMIT 128`)).rows;
    if (!rows.length) return;
    after = rows.at(-1)!.id;
    const out: RecallCandidate[] = [];
    for (const r of rows) {
      if (signal?.aborted) throw new Error('reviewer_cancelled');
      const candidate = await resolveRowWithCutoff(db, agent, r, options?.cutoff);
      if (!candidate) {
        if (options?.stats) options.stats.cutoffExcluded++;
        continue;
      }
      out.push(candidate);
    }
    if (out.length) yield out;
  }
}
export async function recallCandidate(db: DbClient, agent: string, id: string, cutoff?: RecallCutoff): Promise<RecallCandidate | null> {
  const rows = (await db.execute<Row>(sql`SELECT * FROM (${source(agent, cutoff)}) candidates WHERE id=${id}`)).rows;
  // Refuse ambiguous IDs across source tables rather than reading a different record.
  if (rows.length !== 1) return null;
  return resolveRowWithCutoff(db, agent, rows[0]!, cutoff);
}
export function frozenCandidate(c: RecallCandidate): FrozenMemoryItem {
  return {
    id: c.id,
    title: c.title,
    policy: 'RECALL',
    content: c.deliveryContent,
    contentHash: digest(c.deliveryContent),
    memoryVersion: c.version,
    projectionHash: c.contentHash,
    appendEpoch: c.appendEpoch,
    section: c.section,
    personId: c.personId,
    eventId: c.eventId,
    truncated: false,
  };
}
/** Cheap index work discovery: never reloads every already indexed body each poll. */
export async function recallCandidatesToIndex(db: DbClient, agent: string, fingerprint: string, after = '') {
  return (
    await db.execute<{ id: string }>(sql`WITH sources AS(
  SELECT id,version FROM managed_memory WHERE agent_id=${agent} AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND deleted_at IS NULL AND lifecycle_state='active'
  UNION ALL SELECT id,version FROM social_person_v03 WHERE agent_id=${agent} AND deleted_at IS NULL AND coalesce(data->>'read_policy','RECALL')='RECALL'
  UNION ALL SELECT e.id,e.version FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${agent} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 ) SELECT s.id FROM sources s LEFT JOIN memory_recall_embedding_v3 i ON i.agent_id=${agent} AND i.source_id=s.id WHERE s.id>${after} AND (i.source_id IS NULL OR i.version<>s.version OR i.fingerprint<>${fingerprint} OR i.state='stale') ORDER BY s.id LIMIT 128`)
  ).rows.map((r) => r.id);
}
/** One bounded metadata query immediately before a review batch, not N full-body reads. */
export async function recallCandidateStamps(db: DbClient, agent: string, ids: string[], cutoff?: RecallCutoff) {
  if (!ids.length) return new Map<string, { id: string; version: number; append_epoch: number; live_version?: number }>();
  const rows = (
    await db.execute<Row>(
      sql`SELECT * FROM (${source(agent, cutoff)}) candidates WHERE id IN(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
    )
  ).rows;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const out = new Map<string, { id: string; version: number; append_epoch: number; live_version?: number }>();
  for (const row of rows) {
    if (counts.get(row.id) !== 1) continue;
    const resolved = await resolveRowWithCutoff(db, agent, row, cutoff);
    if (!resolved) continue;
    out.set(row.id, {
      id: row.id,
      version: resolved.version,
      append_epoch: resolved.appendEpoch,
      live_version: row.version,
    });
  }
  return out;
}
