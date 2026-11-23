import {sql} from 'drizzle-orm';
import {digest} from '../projection.js';
import {EmbeddingError} from '../embedding.js';
import type {VectorEvidence,Candidate} from '../scoring-experiment/types.js';
import type {RecallReviewerService,ReviewerConfig} from './service.js';
import {shadowSource} from './source.js';
import {isPureDeictic,lacksRetrievalCue,needsDisambiguation} from '../scoring-experiment/query.js';
import {ReviewerError} from './core.js';

export const VECTOR_STRONG_DISTANCE = 0.35;
export const VECTOR_CALIBRATED_MAX_DISTANCE = 0.40;
export const VECTOR_CALIBRATED_MARGIN = 0.08;
export const VECTOR_CALIBRATED_MAX_RANK = 8;

/** One paid current-sentence query per frozen job. No short local deadline, no paid GET. */
export async function currentVector(s:RecallReviewerService,id:string,agent:string,config:ReviewerConfig,lease:string,source:Awaited<ReturnType<typeof shadowSource>>,_pool:Candidate[],signal:AbortSignal){
 const empty=(reason:string)=>({evidence:[] as VectorEvidence[],status:'unavailable',reason,indexed:0,total:0,input_tokens:null as number|null,fingerprint:null as string|null,config_version:null as number|null});
 const prior=(await s.db.execute<{query_result:unknown;query_started_at:unknown}>(sql`SELECT query_result,query_started_at FROM memory_reviewer_run_v1 WHERE generation_id=${id} AND lease_token=${lease}`)).rows[0];
 if(prior?.query_result)return prior.query_result as {evidence:VectorEvidence[];status:string;reason:string;indexed:number;total:number;input_tokens:number|null;fingerprint:string|null;config_version:number|null};
 if(prior?.query_started_at)throw new ReviewerError('reviewer_query_uncertain_no_retry');
 const save=async(result:ReturnType<typeof empty>)=>{await s.db.execute(sql`UPDATE memory_reviewer_run_v1 SET query_result=${JSON.stringify(result)}::jsonb WHERE generation_id=${id} AND lease_token=${lease} AND status='running'`);return result;};
 if(lacksRetrievalCue(source.query.current)||((isPureDeictic(source.query.current)||needsDisambiguation(source.query.current))&&!source.query.auxiliary))return save(empty('query_without_retrieval_cue'));
 const p=await s.retrieval.permitted(agent,'query');
 if(!p)return save(empty((await s.retrieval.model('embedding')).selection?'embedding_unavailable':'embedding_model_unconfigured'));
 if(!await s.retrieval.vectorAvailable())return save(empty('vector_unavailable'));
 try{
  const out=await s.retrieval.request(agent,'query',source.query.current,signal,{version:p.c.version,fingerprint:p.r.fingerprint},async()=>{
   const marked=await s.db.execute(sql`UPDATE memory_reviewer_run_v1 SET query_started_at=now() WHERE generation_id=${id} AND agent_id=${agent} AND status='running' AND lease_token=${lease} AND query_started_at IS NULL RETURNING generation_id`);
   if(!marked.rows.length)throw new ReviewerError('reviewer_query_already_started');
  });
  // Eligibility/stamps are checked once during streaming scoring. No projection N+1 reread.
  const rows=(await s.db.execute<{id:string;version:number;append_epoch:number;content_hash:string;distance:number}>(sql`WITH embeddings AS (
    SELECT i.memory_id id,i.memory_version version,i.append_epoch,i.content_hash,v.embedding FROM memory_embedding_index_v2 i JOIN public.memory_embedding_value_v2 v USING(agent_id,memory_id) WHERE i.agent_id=${agent} AND i.fingerprint=${out.fingerprint} AND v.fingerprint=i.fingerprint AND i.state='ready' AND i.dimensions=${out.vector.length}
    UNION ALL SELECT e.source_id,e.version,e.append_epoch,e.content_hash,e.embedding::text::public.vector FROM memory_recall_embedding_v3 e WHERE e.agent_id=${agent} AND e.fingerprint=${out.fingerprint} AND e.state='ready' AND jsonb_array_length(e.embedding)=${out.vector.length}
   ) SELECT DISTINCT ON(id) id,version,append_epoch,content_hash,(embedding <=> ${JSON.stringify(out.vector)}::public.vector) distance FROM embeddings ORDER BY id,version DESC`)).rows;
  rows.sort((a,b)=>Number(a.distance)-Number(b.distance)||(a.id<b.id?-1:1));
  const evidence:VectorEvidence={provenance:'current',queryHash:digest(source.query.current),sourceKey:source.sourceKey,hits:rows.filter(r=>Number.isFinite(Number(r.distance))&&Number(r.distance)>=0&&Number(r.distance)<=VECTOR_CALIBRATED_MAX_DISTANCE).map(r=>({id:r.id,stamp:{version:r.version,appendEpoch:r.append_epoch,contentHash:r.content_hash},distance:Number(r.distance)}))};
  const result={evidence:[evidence],status:'available',reason:'current_query',indexed:rows.length,total:rows.length,input_tokens:out.tokens,fingerprint:out.fingerprint,config_version:config.version};
  await s.db.execute(sql`UPDATE memory_reviewer_run_v1 SET query_result=${JSON.stringify(result)}::jsonb WHERE generation_id=${id} AND lease_token=${lease} AND status='running'`);return result;
 }catch(error){
  if(error instanceof ReviewerError)throw error;
  if(signal.aborted)throw new ReviewerError('reviewer_cancelled');
  const result=empty(error instanceof EmbeddingError?error.code:'embedding_unavailable');
  await s.db.execute(sql`UPDATE memory_reviewer_run_v1 SET query_result=${JSON.stringify(result)}::jsonb WHERE generation_id=${id} AND lease_token=${lease} AND status='running'`);return result;
 }
}
