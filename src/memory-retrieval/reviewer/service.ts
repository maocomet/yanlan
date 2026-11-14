import { reviewerConsentFingerprint, REVIEWER_TOTAL_OUTPUT_CEILING, REVIEWER_OUTPUT_POLICY } from './budget.js';
import { sql } from 'drizzle-orm';
import type { DbClient } from '../../db/db.js';
import { MemoryRetrievalService,fail } from '../service.js';
import { ManagedMemoryService } from '../../managed-memory/service.js';
import { AppError } from '../../errors/AppError.js';
import { digest,projection } from '../projection.js';
import type { Candidate,ExperimentInput } from '../scoring-experiment/types.js';
import type { ShadowOutcome } from '../scoring-experiment/experiment.js';
import { sanitizedDiagnostics } from '../scoring-experiment/diagnostics.js';
import { randomBytes } from 'node:crypto';
import { shadowSource } from './source.js';
import { ReviewerError,parseReview,reviewerPrompt,type ReviewerRunner,type ReviewInput } from './core.js';
import { REVIEWER_POLICY_VERSION } from './policy.js';
import { currentVector } from './vector.js';
import { scoreInWorker } from './thread-runner.js';
export interface ReviewerConfig extends Record<string,unknown>{agent_id:string;version:number;mode:'off'|'shadow';consent:boolean;fingerprint:string|null;daily_requests:number;daily_tokens:number}
type Evidence={keyword:string[];vector:string[];expires:number};
export class RecallReviewerService{
 readonly enabled=new Set<string>();private observed=new Map<string,Evidence>();private controllers=new Map<string,AbortController>();
 constructor(readonly retrieval:MemoryRetrievalService,readonly runner:ReviewerRunner,private scorer:(input:ExperimentInput,signal:AbortSignal)=>Promise<ShadowOutcome>=scoreInWorker){}
 get db(){return this.retrieval.db;}
 /** Bounded metadata only; never changes or persists a Generation snapshot. OFF collects nothing. */
 observe(agent:string,generationId:string,keyword:string[],vector:string[]){if(!this.enabled.has(agent))return;for(const[id,e]of this.observed)if(e.expires<Date.now())this.observed.delete(id);while(this.observed.size>=128)this.observed.delete(this.observed.keys().next().value!);this.observed.set(generationId,{keyword:keyword.slice(0,20),vector:vector.slice(0,20),expires:Date.now()+300000});}
 async config(agent:string,db:DbClient=this.db):Promise<ReviewerConfig>{return(await db.execute<ReviewerConfig>(sql`SELECT * FROM memory_reviewer_config_v1 WHERE agent_id=${agent}`)).rows[0]??{agent_id:agent,version:0,mode:'off',consent:false,fingerprint:null,daily_requests:20,daily_tokens:40000};}
 async view(agent:string){
  await this.retrieval.assertAgent(agent);const c=await this.config(agent),r=await this.retrieval.resolved('reviewer');
  const recent=(await this.db.execute(sql`SELECT generation_id,(SELECT conversation_id FROM generation WHERE id=generation_id) conversation_id,status,metrics,created_at,updated_at FROM memory_reviewer_run_v1 WHERE agent_id=${agent} ORDER BY created_at DESC LIMIT 10`)).rows;
  const usage=(await this.db.execute(sql`SELECT requests,reserved_tokens,reserved_output,known_input_tokens,known_output_tokens FROM memory_reviewer_usage_v1 WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date`)).rows[0]??null;
  const summary=(await this.db.execute(sql`SELECT count(*)::int AS runs,count(*) FILTER(WHERE status='completed' AND metrics->>'reason' IN ('selected','empty'))::int AS reviewed,count(*) FILTER(WHERE status='completed' AND metrics->>'reason'='empty')::int AS empty,count(*) FILTER(WHERE status='failed')::int AS failed FROM memory_reviewer_run_v1 WHERE agent_id=${agent} AND created_at>now()-interval '7 days'`)).rows[0];
  const embedding=await this.retrieval.resolved('embedding'),embeddingState=!embedding?'model_unconfigured':!embedding.verified?'model_unverified':!await this.retrieval.permitted(agent,'index')||!await this.retrieval.permitted(agent,'query')?'not_authorized':!await this.retrieval.vectorAvailable()?'vector_unavailable':'authorized';
  return{embedding_state:embeddingState,summary,config:c,model:r?{name:r.connection.name,model:r.model.selection!.model,fingerprint:reviewerConsentFingerprint(r.fingerprint)}:null,state:c.mode==='off'?'off':!r?((await this.retrieval.model('reviewer')).selection?'model_unavailable':'model_unconfigured'):c.consent&&c.fingerprint===r.fingerprint?'budget_reconsent_required':!c.consent||c.fingerprint!==reviewerConsentFingerprint(r.fingerprint)?'not_authorized':'ready',recent,usage,active_supported:false};
 }
 async save(agent:string,input:{version:number;mode:string;consent:boolean;fingerprint:string|null;daily_requests:number;daily_tokens:number;output_policy?:string}){
  if(!input||Object.keys(input).some(k=>!['version','mode','consent','fingerprint','daily_requests','daily_tokens','output_policy'].includes(k))||!Number.isInteger(input.version)||input.version<0||!['off','shadow'].includes(input.mode)||typeof input.consent!=='boolean'||!Number.isInteger(input.daily_requests)||input.daily_requests<1||input.daily_requests>50||!Number.isInteger(input.daily_tokens)||input.daily_tokens<1000||input.daily_tokens>100000)fail('审核影子设置无效；实际召回审核尚未开放');
  if(input.consent&&input.output_policy!==REVIEWER_OUTPUT_POLICY)fail('审核输出预算已调整，请更新页面后重新确认费用授权');
  await this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);await this.retrieval.assertAgent(agent,db);const old=await this.config(agent,db);if(old.version!==input.version)throw new AppError('version_conflict',{message:'设置已变化，请重新读取后保存'});
   const r=await this.retrieval.resolved('reviewer',db);if(input.consent&&(!r||input.fingerprint!==reviewerConsentFingerprint(r.fingerprint)))fail('审核模型已变化，请重新核对提供商并授权');
   await db.execute(sql`INSERT INTO memory_reviewer_config_v1(agent_id,mode,consent,fingerprint,daily_requests,daily_tokens) VALUES(${agent},${input.mode},${input.consent},${input.consent?reviewerConsentFingerprint(r!.fingerprint):null},${input.daily_requests},${input.daily_tokens}) ON CONFLICT(agent_id) DO UPDATE SET version=memory_reviewer_config_v1.version+1,mode=excluded.mode,consent=excluded.consent,fingerprint=excluded.fingerprint,daily_requests=excluded.daily_requests,daily_tokens=excluded.daily_tokens,updated_at=now()`);
   await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='skipped',lease_token=NULL,metrics='{"reason":"configuration_changed","context_modified":false}' WHERE agent_id=${agent} AND status IN ('queued','running')`);
  });
  if(input.mode==='shadow')this.enabled.add(agent);else this.enabled.delete(agent);this.controllers.get(agent)?.abort();return this.view(agent);
 }
 async permitted(agent:string,expected:ReviewerConfig,db:DbClient=this.db){
  const c=await this.config(agent,db),r=await this.retrieval.resolved('reviewer',db);
  if(c.mode!=='shadow'||!c.consent||!r||c.fingerprint!==reviewerConsentFingerprint(r.fingerprint)||c.version!==expected.version||(await new ManagedMemoryService(db).settings(agent)).memory!=='managed')throw new ReviewerError('reviewer_not_authorized');
  await this.retrieval.assertAgent(agent,db);return{c,r};
 }
 async corpus(agent:string,signal?:AbortSignal):Promise<Candidate[]>{
  // A page size is a transport bound, not a limit on a partner's memory count.
  // One read-only repeatable snapshot prevents mixed versions across pages.
  return this.db.transaction(async db=>{
   await db.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
   const corpus:Candidate[]=[];let after='',footprint=0;
   for(;;){
    if(signal?.aborted)throw new ReviewerError('reviewer_cancelled');
    const rows=(await db.execute<{id:string;title:string;content:string;keywords:string[];version:number;append_epoch:number;appends:{content:string;created_at:string}[]}>(sql`SELECT m.id,m.title,m.content,m.keywords,m.version,m.append_epoch,
 coalesce((SELECT jsonb_agg(jsonb_build_object('content',a.content,'created_at',a.created_at) ORDER BY a.created_at,a.id) FROM memory_append_v03 a WHERE a.memory_id=m.id AND a.append_epoch=m.append_epoch AND (a.append_epoch>0 OR NOT EXISTS(SELECT 1 FROM memory_mutation_v03 c WHERE c.memory_id=a.memory_id AND c.action='clear' AND c.before_state->>'format' IS DISTINCT FROM '2' AND c.created_at>=a.created_at))),'[]') appends
 FROM managed_memory m WHERE m.agent_id=${agent} AND m.id>${after} AND m.read_policy='RECALL' AND m.fixed_slot IS NULL AND NOT(m.section='INTIMACY' AND m.keywords @> '["__yanlan_intimacy_preferences"]') AND m.deleted_at IS NULL AND m.lifecycle_state='active' ORDER BY m.id LIMIT 128`)).rows;
    for(const m of rows){
     const body=[m.content,...m.appends.map(a=>a.content)].filter(Boolean).join('\n');
     const contentHash=digest([m.title,m.keywords.join('、'),body].join('\n'));
     const deliveryContent=m.content+m.appends.map(a=>'\n[追加 '+new Date(a.created_at).toISOString()+'] '+a.content).join('');
     // Retain finite per-job resource protection. Never silently cut off the corpus
     // or increase the external model candidate/token/daily budget.
     footprint+=body.length+deliveryContent.length+m.title.length+m.keywords.join('').length+512;
     if(footprint>16_000_000)throw new ReviewerError('reviewer_corpus_resource_limit');
     corpus.push({id:m.id,agentId:agent,kind:'managed_memory',title:m.title,keywords:m.keywords,body,deliveryContent,version:m.version,appendEpoch:m.append_epoch,contentHash,live:{version:m.version,appendEpoch:m.append_epoch,contentHash},authorized:true,deleted:false,lifecycle:'active',readPolicy:'RECALL'});
    }
    if(rows.length<128)return corpus;
    after=rows.at(-1)!.id;
   }
  });
 }

 async run(id:string,agent:string,expected:ReviewerConfig,lease:string,signal:AbortSignal){
  const started=Date.now();
  const initial=await this.config(agent);if(initial.mode!=='shadow'||initial.version!==expected.version)throw new ReviewerError('reviewer_configuration_changed');
  if((await new ManagedMemoryService(this.db).settings(agent)).memory!=='managed')throw new ReviewerError('reviewer_memory_disabled');
  // Check revised paid-output consent BEFORE even an independently authorized query Embedding.
  if(initial.consent){const r=await this.retrieval.resolved('reviewer');if(r&&initial.fingerprint===r.fingerprint)throw new ReviewerError('reviewer_budget_consent_required');await this.permitted(agent,expected);}
  const source=await shadowSource(this.db,id,agent),pool=await this.corpus(agent,signal),captured=this.observed.get(id);this.observed.delete(id);
  const old=captured&&captured.expires>Date.now()?{keywordIds:captured.keyword,vectorIds:captured.vector}:{keywordIds:source.g.frozen_ids,vectorIds:[]};
  const vector=await currentVector(this,id,agent,expected,lease,source,pool,signal);
  const scoringStarted=Date.now();
  const experiment=await this.scorer({recallScoringExperiment:{enabled:true},scope:source.scope,query:source.query,corpus:pool,legacy:old,vectors:vector.evidence,dictionary:[...new Set(pool.flatMap(c=>c.keywords).filter(k=>Array.from(k).length>=2&&Array.from(k).length<=32))].slice(0,1000),now:new Date().toISOString()},signal);
  if(experiment.status!=='completed')throw new ReviewerError('reviewer_scoring_unavailable');
  const result=experiment.result;
  const base={context_modified:false,scoring_wall_ms:Date.now()-scoringStarted,pre_review_ms:Date.now()-started,comparison:'post_generation_shadow',...sanitizedDiagnostics(result,randomBytes(32).toString('hex')),mode:'reviewer_shadow',legacy_evidence:captured?'pre_budget_observed':'frozen_subset_only',vector_evidence:vector.status,vector_reason:vector.reason,vector_indexed:vector.indexed,vector_total:vector.total,embedding_input_tokens:vector.input_tokens,candidate_count:result.customV1.length,selected_count:0,actual_cost:null};
  const latest=await this.config(agent);
  if(latest.mode!=='shadow'||latest.version!==expected.version||(await shadowSource(this.db,id,agent)).sourceKey!==source.sourceKey)throw new ReviewerError('reviewer_source_changed');
  // Even rules-only diagnostics must not publish rankings for a changed/deleted candidate.
  for(const candidateId of new Set([...result.legacyRRF,...result.bm25RRF,...result.customV1])){
   const original=pool.find(c=>c.id===candidateId),live=await projection(this.db,agent,candidateId);
   if(!original||!live||live.version!==original.version||live.append_epoch!==original.appendEpoch||live.hash!==original.contentHash)throw new ReviewerError('reviewer_candidate_changed');
  }
  if(signal.aborted||(await new ManagedMemoryService(this.db).settings(agent)).memory!=='managed')throw new ReviewerError('reviewer_cancelled');
  const scoresById=new Map(result.scored.map(c=>[c.id,c])),rejectionsById=new Map(result.rejected.map(c=>[c.id,c.reasons]));
  const evidence={schema_version:1,source_key:source.sourceKey,query_hash:digest(source.query.current),vector_status:vector.status,vector_reason:vector.reason,embedding_fingerprint:vector.fingerprint,embedding_config_version:vector.config_version,
   candidates:pool.map(c=>({id:c.id,version:c.version,append_epoch:c.appendEpoch,content_hash:c.contentHash,
    bm25_rank:result.bm25.findIndex(x=>x.id===c.id)+1||null,vector_rank:((vector.evidence[0]?.hits.findIndex(x=>x.id===c.id)??-1)+1)||null,
    distance:vector.evidence[0]?.hits.find(x=>x.id===c.id)?.distance??null,
    custom_rank:result.customV1.indexOf(c.id)+1||null,legacy_rrf_rank:result.legacyRRF.indexOf(c.id)+1||null,bm25_rrf_rank:result.bm25RRF.indexOf(c.id)+1||null,
    score:scoresById.get(c.id)?.shadowScore??null,features:scoresById.get(c.id)?.features??null,
    reasons:rejectionsById.get(c.id)??scoresById.get(c.id)?.reasonCodes??[]})),selected_ids:[] as string[]};
  const validateVectorPermission=async()=>{
   if(!vector.fingerprint)return;
   const query=await this.retrieval.permitted(agent,'query'),index=await this.retrieval.permitted(agent,'index');
   if(query?.c.version!==vector.config_version||query.r.fingerprint!==vector.fingerprint||index?.r.fingerprint!==vector.fingerprint)throw new ReviewerError('reviewer_embedding_consent_changed');
  };
  const persist=async(selected:string[]=[])=>{
   await validateVectorPermission();
   if((await this.config(agent)).version!==expected.version||(await shadowSource(this.db,id,agent)).sourceKey!==source.sourceKey||signal.aborted)throw new ReviewerError('reviewer_source_changed');
   const done=await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET private_evidence=${JSON.stringify({...evidence,selected_ids:selected})}::jsonb WHERE generation_id=${id} AND agent_id=${agent} AND status='running' AND lease_token=${lease} AND lease_until>clock_timestamp() RETURNING generation_id`);
   if(!done.rows.length)throw new ReviewerError('reviewer_cancelled');
  };
  await persist();
  if(!result.customV1.length)return{...base,reason:'no_candidates'};
  if(!expected.consent)return{...base,reason:'rules_only_no_consent'};
  const allowed=await this.permitted(agent,expected);
  const currentPool=new Map(pool.map(c=>[c.id,c]));
  const review:ReviewInput={agentId:agent,querySourceKey:source.sourceKey,currentUserText:source.query.current,auxiliary:source.query.auxiliary,fingerprint:allowed.r.fingerprint,policyVersion:REVIEWER_POLICY_VERSION,candidates:result.customV1.slice(0,12).map(id=>{const c=currentPool.get(id)!;return{id:c.id,kind:c.kind,title:Array.from(c.title).slice(0,64).join(''),excerpt:result.reviewExcerpts?.find(e=>e.id===c.id)?.excerpt??'',version:c.version,appendEpoch:c.appendEpoch,contentHash:c.contentHash};})};
  reviewerPrompt(review);
  const validate=async(db:DbClient=this.db)=>{
   await this.permitted(agent,expected,db);await validateVectorPermission();if((await shadowSource(db,id,agent)).sourceKey!==source.sourceKey)throw new ReviewerError('reviewer_source_changed');
   for(const c of review.candidates){const p=await projection(db,agent,c.id);if(!p||p.version!==c.version||p.append_epoch!==c.appendEpoch||p.hash!==c.contentHash)throw new ReviewerError('reviewer_candidate_changed');}
   const row=(await db.execute(sql`SELECT 1 FROM memory_reviewer_run_v1 WHERE generation_id=${id} AND agent_id=${agent} AND status='running' AND lease_token=${lease} AND lease_until>clock_timestamp()`)).rows[0];if(!row||signal.aborted)throw new ReviewerError('reviewer_cancelled');
  };
  const out=await this.runner(review,signal,async(tokens,output)=>{
   if(!Number.isInteger(tokens)||tokens<1||tokens>4096||!Number.isInteger(output)||output<1||output>REVIEWER_TOTAL_OUTPUT_CEILING)throw new ReviewerError('reviewer_context_limit');
   await this.db.transaction(async db=>{
    await db.execute(sql`SET LOCAL lock_timeout='1s'`);await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);await validate(db);
    const shared=await this.retrieval.config(agent,db);
    await db.execute(sql`INSERT INTO memory_reviewer_usage_v1(agent_id,day) VALUES(${agent},(now() AT TIME ZONE 'UTC')::date) ON CONFLICT DO NOTHING`);
    const reserved=await db.execute(sql`UPDATE memory_reviewer_usage_v1 SET requests=requests+1,reserved_tokens=reserved_tokens+${tokens},reserved_output=reserved_output+${output} WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date AND requests<${expected.daily_requests} AND reserved_tokens+${tokens}<=${expected.daily_tokens}
 AND requests+1+coalesce((SELECT requests FROM memory_embedding_usage_v2 WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date),0)<=${shared.daily_requests}
 AND reserved_tokens+${tokens}+coalesce((SELECT reserved_tokens FROM memory_embedding_usage_v2 WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date),0)<=${shared.daily_tokens} RETURNING agent_id`);
    if(!reserved.rows.length)throw new ReviewerError('reviewer_daily_limit');
    const sent=await db.execute(sql`UPDATE memory_reviewer_run_v1 SET outbound_started_at=now() WHERE generation_id=${id} AND lease_token=${lease} AND outbound_started_at IS NULL RETURNING generation_id`);
    if(!sent.rows.length)throw new ReviewerError('reviewer_outbound_already_started');
   });
   await validate(); // after quota/key resolution, immediately before adapter network send
  });
  parseReview(JSON.stringify({selected_ids:out.selected_ids}),review.candidates.map(c=>c.id));await validate();await persist(out.selected_ids);
  if(out.inputTokens!==null||out.outputTokens!==null)await this.db.execute(sql`UPDATE memory_reviewer_usage_v1 SET known_input_tokens=known_input_tokens+${validUsage(out.inputTokens)},known_output_tokens=known_output_tokens+${validUsage(out.outputTokens)} WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date`);
  return{...base,...out.outputMetrics,reason:out.status,selected_count:out.selected_ids.length,legacy_selected_overlap:out.selected_ids.filter(id=>source.g.frozen_ids.includes(id)).length,reviewer_duration_ms:out.durationMs,estimated_input:out.estimatedInput,output_limit:out.outputLimit,input_tokens:out.inputTokens,output_tokens:out.outputTokens,finish_reason:out.finishReason,total_duration_ms:Date.now()-started,policy_version:REVIEWER_POLICY_VERSION,actual_cost:out.costAmount??null,currency:out.currency??null};
 }
 bindController(agent:string,c:AbortController){this.controllers.set(agent,c);}
 unbindController(agent:string){this.controllers.delete(agent);}
}
function validUsage(value:number|null){return Number.isSafeInteger(value)&&value!>=0?value:0;}
