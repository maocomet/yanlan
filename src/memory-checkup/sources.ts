import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import type {Source,Candidate,CheckConfig} from './types.js';
import {midnight,previousDay,ref} from './types.js';
/** Fixed profile slots and the marked intimacy PIN are never inspector inputs. */
export const checkableMemory = sql`m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)`;
/** Read current body and effective append epoch only. No revisions, chat or session access. */
export async function sources(db:DbClient,agent:string,ids:string[],includeInactive=false):Promise<Source[]>{
 if(!ids.length)return[];
 return(await db.execute<Source>(sql`SELECT m.id,m.title,m.section,m.fixed_slot,m.version,m.append_epoch,m.keywords,m.created_at,m.updated_at,m.lifecycle_state,m.deleted_at,
  char_length(b.body)::int AS char_count,md5(m.title||E'\n'||b.body||E'\n'||m.keywords::text) AS content_hash,b.body AS body
  FROM managed_memory m CROSS JOIN LATERAL(SELECT m.content||COALESCE((SELECT E'\n'||string_agg(a.content,E'\n' ORDER BY a.created_at,a.id) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND a.deleted_at IS NULL AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 h WHERE h.memory_id=m.id AND h.action='clear' AND h.before_state->>'format' IS DISTINCT FROM '2' AND h.created_at>=a.created_at))),'') AS body)b
  WHERE m.agent_id=${agent} AND m.id IN(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) AND (${includeInactive} OR (${checkableMemory} AND m.deleted_at IS NULL AND m.lifecycle_state='active')) ORDER BY m.id`)).rows;
}
export async function selectCandidates(db:DbClient,agent:string,c:CheckConfig,day:string,now=new Date()):Promise<{items:Candidate[];metrics:Record<string,unknown>}>{
 const items:Candidate[]=[];
 const chosen:string[]=[];
 const cutoff=midnight(previousDay(day,14),c.timezone);
 for(const group of ['old','long','random'] as const){
  const predicate=group==='old'?sql`m.created_at<${cutoff}`:group==='long'?sql`char_length(m.content)+coalesce((SELECT sum(char_length(a.content)+1) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND a.deleted_at IS NULL AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 h WHERE h.memory_id=m.id AND h.action='clear' AND h.before_state->>'format' IS DISTINCT FROM '2' AND h.created_at>=a.created_at))),0)>850`:sql`true`;
  const limit=group==='old'?Math.min(4,c.old_quota):group==='long'?c.long_quota:5;
  const ids=await db.execute<{id:string}>(sql`
    SELECT m.id FROM managed_memory m
    LEFT JOIN memory_check_item_v2 i ON i.memory_id=m.id AND i.agent_id=m.agent_id AND i.kind='stale_review'
    WHERE m.agent_id=${agent} AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND ${checkableMemory}
    AND ${predicate} AND m.id NOT IN(SELECT jsonb_array_elements_text(${JSON.stringify(chosen)}::jsonb))
    AND NOT EXISTS(SELECT 1 FROM memory_todo_v2 t WHERE t.agent_id=m.agent_id
      AND t.status IN ('handled','kept') AND t.resolved_at > ${new Date(now.getTime()-14*86400000)}
      AND t.memory_refs @> jsonb_build_array(jsonb_build_object('id',m.id)))
    ORDER BY ${group==='old'?sql`i.last_reviewed_at ASC NULLS FIRST,`:sql``} md5(${day}||m.id),m.id LIMIT ${limit}`);
  for(const memory of await sources(db,agent,ids.rows.map(row=>row.id))){
   if(!memory.body.trim())continue;
   chosen.push(memory.id);
   items.push({refs:[ref(memory)],kinds:[group==='old'?'stale_review':'mixed_events'],
    check_kind:group==='old'?'stale_review':'semantic',evidence:{}});
  }
 }
 return {items,metrics:{objective_candidates:items.filter(item=>item.check_kind==='stale_review').length,
   semantic_candidates:items.filter(item=>item.check_kind==='semantic').length}};
}
