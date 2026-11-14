import {sql} from 'drizzle-orm';
import {digest,projection} from '../projection.js';
import {EmbeddingError} from '../embedding.js';
import type {VectorEvidence,Candidate} from '../scoring-experiment/types.js';
import type {RecallReviewerService,ReviewerConfig} from './service.js';
import {shadowSource} from './source.js';
import {ReviewerError} from './core.js';
/** One paid current-sentence query at most, never invoked by the comparison GET. */
export async function currentVector(s:RecallReviewerService,id:string,agent:string,config:ReviewerConfig,lease:string,source:Awaited<ReturnType<typeof shadowSource>>,pool:Candidate[],signal:AbortSignal){
 const empty=(reason:string)=>({evidence:[] as VectorEvidence[],status:'unavailable',reason,indexed:0,total:pool.length,input_tokens:null as number|null,fingerprint:null as string|null,config_version:null as number|null});
 if(!pool.length)return empty('empty_corpus');
 const query=await s.retrieval.permitted(agent,'query'),index=await s.retrieval.permitted(agent,'index');
 if(!query||!index)return empty('embedding_not_authorized');
 if(!await s.retrieval.vectorAvailable())return empty('vector_unavailable');
 const validate=async()=>{
  const c=await s.config(agent),p=await s.retrieval.permitted(agent,'query'),i=await s.retrieval.permitted(agent,'index');
  if(c.mode!=='shadow'||c.version!==config.version||p?.c.version!==query.c.version||p.r.fingerprint!==query.r.fingerprint||i?.r.fingerprint!==query.r.fingerprint||(await shadowSource(s.db,id,agent)).sourceKey!==source.sourceKey||signal.aborted)throw new ReviewerError('reviewer_source_or_consent_changed');
  if(!(await s.db.execute(sql`SELECT 1 FROM memory_reviewer_run_v1 WHERE generation_id=${id} AND agent_id=${agent} AND status='running' AND lease_token=${lease} AND lease_until>clock_timestamp()`)).rows.length)throw new ReviewerError('reviewer_cancelled');
 };
 try{
  await validate();
  const out=await s.retrieval.request(agent,'query',source.query.current,AbortSignal.any([signal,AbortSignal.timeout(8000)]),{version:query.c.version,fingerprint:query.r.fingerprint},async()=>{
   await validate();
   const marked=await s.db.execute(sql`UPDATE memory_reviewer_run_v1 SET query_started_at=now() WHERE generation_id=${id} AND status='running' AND lease_token=${lease} AND query_started_at IS NULL AND lease_until>clock_timestamp() RETURNING generation_id`);
   if(!marked.rows.length)throw new ReviewerError('reviewer_query_already_started');
  });
  await validate();
  // Validate ALL usable projections before distance ranking. Stale rows cannot displace live top20.
  const rows=(await s.db.execute<{id:string;version:number;append_epoch:number;content_hash:string;distance:number}>(sql`SELECT i.memory_id id,i.memory_version version,i.append_epoch,i.content_hash,(v.embedding <=> ${JSON.stringify(out.vector)}::public.vector) distance FROM memory_embedding_index_v2 i JOIN public.memory_embedding_value_v2 v USING(agent_id,memory_id) JOIN managed_memory m ON m.id=i.memory_id AND m.agent_id=i.agent_id WHERE i.agent_id=${agent} AND i.fingerprint=${out.fingerprint} AND v.fingerprint=i.fingerprint AND i.dimensions=${out.vector.length} AND i.state='ready' AND m.version=i.memory_version AND m.append_epoch=i.append_epoch AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND m.read_policy='RECALL' ORDER BY distance,i.memory_id`)).rows;
  const byId=new Map(pool.map(c=>[c.id,c]));
  const live=[];
  for(const row of rows){if(signal.aborted)throw new ReviewerError('reviewer_cancelled');const c=byId.get(row.id);if(!c||row.version!==c.version||row.append_epoch!==c.appendEpoch||row.content_hash!==c.contentHash)continue;const p=await projection(s.db,agent,row.id);if(p?.hash===c.contentHash&&Number.isFinite(Number(row.distance)))live.push(row);}
  await validate();
  const evidence:VectorEvidence={provenance:'current',queryHash:digest(source.query.current),sourceKey:source.sourceKey,hits:live.filter(r=>Number(r.distance)<=.35).slice(0,20).map(r=>({id:r.id,stamp:{version:r.version,appendEpoch:r.append_epoch,contentHash:r.content_hash},distance:Number(r.distance)}))};
  return{evidence:[evidence],status:live.length===pool.length?'complete':'partial',reason:live.length?'current_query':'index_incomplete',indexed:live.length,total:pool.length,input_tokens:out.tokens,fingerprint:out.fingerprint,config_version:out.configVersion};
 }catch(error){
  // Source/consent/lease changes invalidate the WHOLE run. Network failure degrades evidence only.
  if(error instanceof ReviewerError)throw error;
  await validate();return empty(error instanceof EmbeddingError?error.code:signal.aborted?'embedding_cancelled':'embedding_unavailable');
 }
}
