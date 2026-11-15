import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { digest } from './projection.js';
import type { Candidate } from './scoring-experiment/types.js';
import type { FrozenMemoryItem } from '../memory-recall/types.js';

export interface RecallCandidate extends Candidate {section:string;personId?:string;eventId?:string}
interface Row extends Record<string,unknown>{id:string;kind:Candidate['kind'];title:string;content:string;keywords:string[];version:number;append_epoch:number;section:string;person_id:string|null;occurred_at:string|null;appends:{content:string;created_at:string}[]}
/** Shared eligibility for paging and exact-ID reads. IDs are opaque; no name-based joins. */
function source(agent:string) { return sql`
 SELECT m.id,'managed_memory'::text kind,m.title,m.content,m.keywords,m.version,m.append_epoch,m.section,NULL::text person_id,NULL::text occurred_at,
 coalesce((SELECT jsonb_agg(jsonb_build_object('content',a.content,'created_at',a.created_at) ORDER BY a.created_at,a.id) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.memory_id=a.memory_id AND c.action='clear' AND c.before_state->>'format' IS DISTINCT FROM '2' AND c.created_at>=a.created_at))),'[]') appends
 FROM managed_memory m WHERE m.agent_id=${agent} AND m.read_policy='RECALL' AND m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]') AND m.deleted_at IS NULL AND m.lifecycle_state='active'
 UNION ALL
 SELECT p.id,'social_person',coalesce(p.data->>'name',''),concat_ws(chr(10),'人物：'||coalesce(p.data->>'name',''),CASE WHEN jsonb_typeof(p.data->'aliases')='array' AND jsonb_array_length(p.data->'aliases')>0 THEN '别名：'||(SELECT string_agg(value,'、') FROM jsonb_array_elements_text(p.data->'aliases')) END,
 CASE WHEN p.data->>'first_impression' IS NOT NULL THEN '第一印象：'||(p.data->>'first_impression') END,CASE WHEN p.data->>'opinion' IS NOT NULL THEN '对人物的看法：'||(p.data->>'opinion') END,CASE WHEN p.data->>'met_how' IS NOT NULL THEN '认识方式：'||(p.data->>'met_how') END,CASE WHEN p.data->>'contact' IS NOT NULL THEN '联系方式：'||(p.data->>'contact') END),
 jsonb_build_array(coalesce(p.data->>'name',''))||CASE WHEN jsonb_typeof(p.data->'aliases')='array' THEN p.data->'aliases' ELSE '[]'::jsonb END,p.version,0,'SOCIAL_PERSON',p.id,NULL,'[]'::jsonb
 FROM social_person_v03 p WHERE p.agent_id=${agent} AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 UNION ALL
 SELECT e.id,'social_event',e.title,e.content,e.keywords,e.version,0,'SOCIAL_EVENT',e.person_id,e.occurred_at::text,'[]'::jsonb
 FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id
 WHERE e.agent_id=${agent} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 `; }
function materialize(agent:string,r:Row):RecallCandidate{
 const body=[r.content,...r.appends.map(a=>a.content)].filter(Boolean).join('\n');
 const deliveryContent=r.kind==='social_event'?'人物事件：'+r.title+'\n'+(r.occurred_at!==null?'发生时间（Unix毫秒）：'+r.occurred_at+'\n':'')+body:r.content+r.appends.map(a=>'\n[追加 '+new Date(a.created_at).toISOString()+'] '+a.content).join('');
 const contentHash=digest([r.title,r.keywords.join('、'),body].join('\n'));
 const stamp={version:r.version,appendEpoch:r.append_epoch,contentHash};
 return {...stamp,id:r.id,agentId:agent,kind:r.kind,title:r.title,section:r.section,keywords:r.keywords,body,deliveryContent,authorized:true,deleted:false,lifecycle:'active',readPolicy:'RECALL',live:stamp,...(r.person_id?{personId:r.person_id}:{}),...(r.kind==='social_event'?{eventId:r.id}:{}),...(r.occurred_at!==null?{occurredAt:new Date(Number(r.occurred_at)).toISOString()}:{}),...(r.kind==='social_person'&&r.title?{entities:[r.title]}:{})};
}
/** 128 is solely a transport page, never a corpus cap. Caller releases each page. */
export async function* recallCandidatePages(db:DbClient,agent:string,signal?:AbortSignal):AsyncGenerator<RecallCandidate[]>{
 let after='';
 for(;;){
  if(signal?.aborted)throw new Error('reviewer_cancelled');
  const rows=(await db.execute<Row>(sql`SELECT * FROM (${source(agent)}) candidates WHERE id>${after} ORDER BY id LIMIT 128`)).rows;
  if(!rows.length)return;
  yield rows.map(r=>materialize(agent,r));
  after=rows.at(-1)!.id;
 }
}
export async function recallCandidate(db:DbClient,agent:string,id:string):Promise<RecallCandidate|null>{
 const rows=(await db.execute<Row>(sql`SELECT * FROM (${source(agent)}) candidates WHERE id=${id}`)).rows;
 // Refuse ambiguous IDs across source tables rather than reading a different record.
 return rows.length===1?materialize(agent,rows[0]!):null;
}
export function frozenCandidate(c:RecallCandidate):FrozenMemoryItem{return{id:c.id,title:c.title,policy:'RECALL',content:c.deliveryContent,contentHash:digest(c.deliveryContent),memoryVersion:c.version,projectionHash:c.contentHash,appendEpoch:c.appendEpoch,section:c.section,personId:c.personId,eventId:c.eventId,truncated:false};}
/** Cheap index work discovery: never reloads every already indexed body each poll. */
export async function recallCandidatesToIndex(db:DbClient,agent:string,fingerprint:string,after=''){
 return(await db.execute<{id:string}>(sql`WITH sources AS(
  SELECT id,version FROM managed_memory WHERE agent_id=${agent} AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND deleted_at IS NULL AND lifecycle_state='active'
  UNION ALL SELECT id,version FROM social_person_v03 WHERE agent_id=${agent} AND deleted_at IS NULL AND coalesce(data->>'read_policy','RECALL')='RECALL'
  UNION ALL SELECT e.id,e.version FROM social_event_v03 e JOIN social_person_v03 p ON p.id=e.person_id AND p.agent_id=e.agent_id WHERE e.agent_id=${agent} AND e.deleted_at IS NULL AND p.deleted_at IS NULL AND coalesce(p.data->>'read_policy','RECALL')='RECALL'
 ) SELECT s.id FROM sources s LEFT JOIN memory_recall_embedding_v3 i ON i.agent_id=${agent} AND i.source_id=s.id WHERE s.id>${after} AND (i.source_id IS NULL OR i.version<>s.version OR i.fingerprint<>${fingerprint} OR i.state='stale') ORDER BY s.id LIMIT 128`)).rows.map(r=>r.id);
}
/** One bounded metadata query immediately before a review batch, not N full-body reads. */
export async function recallCandidateStamps(db:DbClient,agent:string,ids:string[]){
 const rows=(await db.execute<{id:string;version:number;append_epoch:number}>(sql`SELECT id,version,append_epoch FROM (${source(agent)}) candidates WHERE id IN(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`)).rows;
 const counts=new Map<string,number>();for(const row of rows)counts.set(row.id,(counts.get(row.id)??0)+1);
 return new Map(rows.filter(row=>counts.get(row.id)===1).map(row=>[row.id,row]));
}
