import {sql} from 'drizzle-orm';
import {projection} from '../memory-retrieval/projection.js';
import type {DbClient} from '../db/db.js';
import type {Source,Candidate,CheckConfig} from './types.js';
import {midnight,previousDay,ref} from './types.js';
/** Fixed profile slots and the marked intimacy PIN are never inspector inputs. */
export const checkableMemory = sql`m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb)`;
/** Read current body and effective append epoch only. No revisions, chat or session access. */
export async function sources(db:DbClient,agent:string,ids:string[],includeInactive=false):Promise<Source[]>{
 if(!ids.length)return[];
 return(await db.execute<Source>(sql`SELECT m.id,m.title,m.section,m.fixed_slot,m.version,m.append_epoch,m.keywords,m.created_at,m.updated_at,m.lifecycle_state,m.deleted_at,
  char_length(b.body)::int AS char_count,md5(m.title||E'\n'||b.body||E'\n'||m.keywords::text) AS content_hash,left(b.body,12000) AS body
  FROM managed_memory m CROSS JOIN LATERAL(SELECT m.content||COALESCE((SELECT E'\n'||string_agg(a.content,E'\n' ORDER BY a.created_at,a.id) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 h WHERE h.memory_id=m.id AND h.action='clear' AND h.before_state->>'format' IS DISTINCT FROM '2' AND h.created_at>=a.created_at))),'') AS body)b
  WHERE m.agent_id=${agent} AND m.id IN(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) AND (${includeInactive} OR (${checkableMemory} AND m.deleted_at IS NULL AND m.lifecycle_state='active')) ORDER BY m.id`)).rows;
}
export async function selectCandidates(db:DbClient,agent:string,c:CheckConfig,day:string):Promise<{items:Candidate[];metrics:Record<string,unknown>}>{
 const items:Candidate[]=[],cutoff=midnight(previousDay(day,14),c.timezone);
 for(const [kind,n]of[['stale_review',c.old_quota],['too_long',c.long_quota]]as const){
  if(!n)continue;
  const ids=(await db.execute<{id:string}>(sql`SELECT m.id FROM managed_memory m LEFT JOIN memory_check_item_v2 i ON i.agent_id=m.agent_id AND i.memory_id=m.id AND i.kind=${kind}
   WHERE m.agent_id=${agent} AND ${checkableMemory} AND m.deleted_at IS NULL AND m.lifecycle_state='active'
   AND (${kind!=='stale_review'} OR m.created_at<${cutoff})
   AND (${kind!=='too_long'} OR char_length(m.content)+COALESCE((SELECT sum(char_length(a.content))+count(*) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 h WHERE h.memory_id=m.id AND h.action='clear' AND h.before_state->>'format' IS DISTINCT FROM '2' AND h.created_at>=a.created_at))),0)>850)
   AND (length(trim(m.content))>0 OR EXISTS(SELECT 1 FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch))
   ORDER BY i.last_reviewed_at ASC NULLS FIRST,md5(${day}||m.id),m.id LIMIT ${n}`)).rows;
  for(const s of await sources(db,agent,ids.map(x=>x.id))){if(!s.body.trim())continue;const prior=items.find(x=>x.refs.length===1&&x.refs[0]!.id===s.id);const evidence=kind==='stale_review'?{created_at:s.created_at,older_than_days:14}:{unicode_characters:s.char_count,soft_threshold:850};if(prior){prior.kinds.push(kind);Object.assign(prior.evidence,evidence);}else items.push({kinds:[kind],refs:[ref(s)],evidence,check_kind:kind});}
 }
 // Twenty least-reviewed seeds, at most forty local edges. Never compare every memory pair.
 const seeds=(await db.execute<{id:string}>(sql`SELECT m.id FROM managed_memory m LEFT JOIN memory_check_item_v2 i ON i.agent_id=m.agent_id AND i.memory_id=m.id AND i.kind='semantic' WHERE m.agent_id=${agent} AND ${checkableMemory} AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND length(trim(m.content))>0 ORDER BY i.last_reviewed_at NULLS FIRST,md5(${day}||m.id) LIMIT 20`)).rows;
 const pairs=new Map<string,{ids:string[];method:string}>();
 for(const seed of seeds){if(pairs.size>=40||!c.pair_quota)break;
  const neighbors=(await db.execute<{id:string}>(sql`SELECT m.id FROM managed_memory m JOIN managed_memory s ON s.id=${seed.id} AND s.agent_id=m.agent_id WHERE m.agent_id=${agent} AND ${checkableMemory} AND s.fixed_slot IS NULL AND NOT(s.section='INTIMACY' AND s.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND m.id<>s.id AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND (m.keywords ?| ARRAY(SELECT jsonb_array_elements_text(s.keywords)) OR EXISTS(SELECT 1 FROM memory_relation_v2 r WHERE r.agent_id=m.agent_id AND r.removed_at IS NULL AND ((r.from_memory_id=m.id AND r.to_memory_id=s.id) OR (r.to_memory_id=m.id AND r.from_memory_id=s.id)))) ORDER BY m.id LIMIT 2`)).rows;
  for(const n of neighbors){const ids=[seed.id,n.id].sort();pairs.set(ids.join(':'),{ids,method:'keywords_or_relation'});}
 }
 // Reuse ready, current, consent-fingerprinted vectors. No new Embedding request here.
 let vectorUsed=false;
 try{await db.transaction(async vectorDb=>{const db=vectorDb;const ready=(await db.execute(sql`SELECT 1 FROM pg_class WHERE (SELECT count(*) FROM pg_trigger WHERE tgname IN ('memory_vector_memory_v2','memory_vector_append_v2') AND tgenabled='O')=2 AND oid=to_regclass('public.memory_embedding_value_v2') AND has_table_privilege(current_user,oid,'SELECT')`)).rows.length;if(ready)for(const seed of seeds.slice(0,4)){
  const near=(await db.execute<{id:string;from_hash:string;to_hash:string}>(sql`SELECT m.id,ai.content_hash AS from_hash,bi.content_hash AS to_hash FROM memory_embedding_value_v2 a JOIN memory_embedding_index_v2 ai ON ai.memory_id=a.memory_id AND ai.agent_id=a.agent_id AND ai.state='ready' AND ai.fingerprint=a.fingerprint JOIN memory_embedding_value_v2 b ON b.agent_id=a.agent_id AND b.memory_id<>a.memory_id AND b.fingerprint=a.fingerprint JOIN memory_embedding_index_v2 bi ON bi.memory_id=b.memory_id AND bi.agent_id=b.agent_id AND bi.state='ready' AND bi.fingerprint=b.fingerprint JOIN managed_memory m ON m.id=b.memory_id AND m.agent_id=b.agent_id AND m.version=bi.memory_version JOIN managed_memory s ON s.id=a.memory_id AND s.agent_id=a.agent_id AND s.version=ai.memory_version JOIN memory_function_model_v2 f ON f.purpose='embedding' AND f.verified_fingerprint=a.fingerprint WHERE a.agent_id=${agent} AND a.memory_id=${seed.id} AND ${checkableMemory} AND s.fixed_slot IS NULL AND NOT(s.section='INTIMACY' AND s.keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND s.lifecycle_state='active' AND s.deleted_at IS NULL AND m.lifecycle_state='active' AND m.deleted_at IS NULL AND ai.dimensions=bi.dimensions AND ai.append_epoch=s.append_epoch AND bi.append_epoch=m.append_epoch ORDER BY a.embedding <=> b.embedding LIMIT 2`)).rows;
  for(const n of near){if(pairs.size>=40)break;const from=await projection(db,agent,seed.id),to=await projection(db,agent,n.id);if(from?.hash!==n.from_hash||to?.hash!==n.to_hash)continue;const ids=[seed.id,n.id].sort();if(!pairs.has(ids.join(':')))pairs.set(ids.join(':'),{ids,method:'ready_vector'});vectorUsed=true;}
 }});}catch{/* A savepoint rolls back optional vector errors without aborting the outer snapshot. Optional vector values/privileges may be unavailable; local candidates remain. */}
 for(const pair of [...pairs.values()].slice(0,c.pair_quota)){const ss=await sources(db,agent,pair.ids);if(ss.length===2)items.push({kinds:['possible_conflict'],refs:ss.map(ref),evidence:{screening:pair.method,requires_inspector:true},check_kind:'semantic'});}
 return{items,metrics:{objective_candidates:items.filter(x=>x.check_kind!=='semantic').length,pair_candidates:items.filter(x=>x.check_kind==='semantic').length,vector_used:vectorUsed,bounded_seeds:seeds.length}};
}
