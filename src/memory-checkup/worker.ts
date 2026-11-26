import {sql} from 'drizzle-orm';
import pg from 'pg';
import type {Database,DbClient} from '../db/db.js';
import {MemoryRetrievalService} from '../memory-retrieval/service.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {estimateTokens} from '../context/truncation.js';
import {ulid} from '../types/ulid.js';
import {MemoryCheckService,checkLock} from './service.js';
import {localDay,nextMidnight,type CheckRun,type CheckConfig,type Candidate} from './types.js';
import {selectCandidates,sources} from './sources.js';
import {planInspector,validateIssues,InspectorFailure,type InspectorRunner} from './inspector.js';
import {captureDiagnostic} from '../errors/diagnostic.js';
class NoSend extends Error{}
function databaseErrorCode(error:unknown):string|undefined {
 let current=error;
 for(let depth=0;depth<4 && current instanceof Error;depth++){
  if(current instanceof pg.DatabaseError && current.code && /^[A-Z0-9]{5}$/.test(current.code))return current.code;
  current=current.cause;
 }
 return undefined;
}
const protectedTables=['managed_memory','memory_append_v03','memory_revision_v03','memory_mutation_v03','memory_relation_v2','social_person_v03','social_event_v03','memory_review_v1','generation','generation_event','conversation','message','cc_session_binding','cc_generation_run'];
/** Fail closed when composed with a normal application owner connection. No runtime SET ROLE. */
export async function checkWorkerRoles(reader:Database,writer:Database){
 if((await reader.execute(sql`SHOW server_encoding`)).rows[0]?.server_encoding!=='UTF8')throw new Error('memory_check_utf8_required');
 for(const db of[reader,writer]){const unsafe=(await db.execute(sql`SELECT c.relname FROM pg_class c WHERE c.oid IN(SELECT to_regclass(jsonb_array_elements_text(${JSON.stringify(protectedTables)}::jsonb))) AND (has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE')) LIMIT 1`)).rows;if(unsafe.length)throw new Error('memory_check_requires_restricted_roles');}
 const writes=(await reader.execute(sql`SELECT 1 FROM pg_class WHERE relname IN ('memory_check_config_v2','memory_check_run_v2','memory_check_item_v2','memory_todo_v2','memory_todo_event_v2') AND (has_table_privilege(current_user,oid,'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege(current_user,oid,'INSERT,UPDATE')) LIMIT 1`)).rows;if(writes.length)throw new Error('memory_check_reader_not_readonly');
 for(const table of['memory_check_run_v2','memory_check_item_v2','memory_todo_v2','memory_todo_event_v2'])if(!(await writer.execute(sql`SELECT has_table_privilege(current_user,${table},'SELECT') AND has_table_privilege(current_user,${table},'INSERT') AND (${table==='memory_todo_event_v2'} OR has_table_privilege(current_user,${table},'UPDATE')) AS ok`)).rows[0]?.ok)throw new Error('memory_check_worker_missing_grant');
}
export async function expireStaleTodos(writer:Database,now:Date){
 const active=(await writer.execute<{agent_id:string;timezone:string;oldest_day:string}>(sql`SELECT t.agent_id,COALESCE(c.timezone,'Asia/Shanghai') AS timezone,min(t.created_day)::text AS oldest_day FROM memory_todo_v2 t LEFT JOIN memory_check_config_v2 c ON c.agent_id=t.agent_id WHERE t.status IN ('pending','deferred') GROUP BY t.agent_id,c.timezone`)).rows;
 for(const row of active){
  const day=localDay(now,row.timezone);
  if(row.oldest_day>=day)continue;
  await writer.transaction(async db=>{
   await checkLock(db,row.agent_id);
   await db.execute(sql`UPDATE memory_todo_v2 SET status='expired',version=version+1,resolved_at=${now},defer_until=NULL WHERE agent_id=${row.agent_id} AND created_day<${day}::date AND status IN ('pending','deferred')`);
  });
 }
}
export class MemoryCheckWorker{
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;private controller=new AbortController();private stopped=false;
 health='configured_not_checked';
 readonly service:MemoryCheckService;
 constructor(private reader:Database,private writer:Database,private inspector:InspectorRunner,private clock=()=>new Date()){this.service=new MemoryCheckService(writer,reader,true,()=>this.health);}
 start(){void this.tick().catch(()=>undefined);this.timer=setInterval(()=>{void this.tick().catch(()=>undefined);},30000);this.timer.unref();}
 async close(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.controller.abort();await this.work;}
 async tick(){if(this.stopped||this.work)return;this.work=this.run();try{await this.work;}catch(error){if(this.health==='ready')this.health='checkup_unavailable';throw error;}finally{this.work=undefined;}}
 private async allowed(agent:string,db:DbClient=this.reader){const c=await this.service.config(agent,db);if(!c.enabled||(await new ManagedMemoryService(db,true).settings(agent)).memory!=='managed')return null;return c;}
 private async scan(now:Date){
  const due=(await this.writer.execute<CheckConfig>(sql`SELECT * FROM memory_check_config_v2 WHERE enabled AND next_due_at<=${now} ORDER BY next_due_at LIMIT 20`)).rows;
  for(const c of due){
   const day=localDay(now,c.timezone);
   // A bounded READ ONLY snapshot; no network and no source row lock.
   const selected=await this.reader.transaction(async tx=>{await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);await tx.execute(sql`SET LOCAL statement_timeout='5s'`);return selectCandidates(tx,c.agent_id,c,day,now);});
   const retrieval=new MemoryRetrievalService(this.reader),model=await retrieval.resolved('inspector'),consent=await retrieval.config(c.agent_id);
   await this.writer.transaction(async db=>{await checkLock(db,c.agent_id);const live=await this.service.config(c.agent_id,db);if(!live.enabled||live.version!==c.version)return;
    await db.execute(sql`UPDATE memory_check_run_v2 SET status='partial',error_code='coverage_deferred_to_next_day',finished_at=${now},lease_token=NULL WHERE agent_id=${c.agent_id} AND target_day<${day}::date AND status IN ('queued','paused','retry_wait')`);
    await db.execute(sql`UPDATE memory_todo_v2 SET status='expired',version=version+1,resolved_at=${now},defer_until=NULL
     WHERE agent_id=${c.agent_id} AND created_day<${day}::date AND status IN ('pending','deferred')`);
    const snapshot={config:c,model_fingerprint:model?.fingerprint,consent_version:consent.version};
    await db.execute(sql`INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,snapshot,candidates,metrics,created_at) VALUES(${ulid()},${c.agent_id},${day},${c.timezone},${c.version},${JSON.stringify(snapshot)}::jsonb,${JSON.stringify(selected.items)}::jsonb,${JSON.stringify({...selected.metrics,missed_days:localDay(new Date(c.next_due_at!),c.timezone)!==day,estimation:'heuristic-not-tokenizer'})}::jsonb,${now}) ON CONFLICT(agent_id,target_day) DO NOTHING`);
    await db.execute(sql`UPDATE memory_check_config_v2 SET next_due_at=${nextMidnight(now,c.timezone)} WHERE agent_id=${c.agent_id} AND version=${c.version}`);
   });
  }
 }
 private async run(){
  try{await checkWorkerRoles(this.reader,this.writer);this.health='ready';}catch(error){this.health=error instanceof Error&&error.message==='memory_check_utf8_required'?'database_encoding_unsupported':'restricted_roles_required';throw new Error(this.health);}const now=this.clock();
  await this.writer.execute(sql`UPDATE memory_check_run_v2 SET status=CASE WHEN outbound_started_at IS NOT NULL AND semantic_result IS NULL THEN 'uncertain' WHEN attempts>=3 THEN 'failed' ELSE 'retry_wait' END,error_code=CASE WHEN outbound_started_at IS NOT NULL AND semantic_result IS NULL THEN 'execution_uncertain_no_retry' ELSE 'lease_recovered' END,retry_at=${now},lease_token=NULL WHERE status='running' AND lease_until<${now}`);
  await expireStaleTodos(this.writer,now);
  await this.scan(now);const token=ulid();
  const run=await this.writer.transaction(async db=>{
   await db.execute(sql`SELECT pg_advisory_xact_lock(20261103,5)`);
   if((await db.execute(sql`SELECT 1 FROM memory_check_run_v2 WHERE status='running' AND lease_until>${now} LIMIT 1`)).rows.length)return;
   const row=(await db.execute<CheckRun>(sql`SELECT r.*,r.target_day::text AS target_day FROM memory_check_run_v2 r JOIN memory_check_config_v2 c ON c.agent_id=r.agent_id AND c.enabled AND c.version=r.config_version WHERE r.status IN ('queued','retry_wait','paused') AND (r.retry_at IS NULL OR r.retry_at<=${now}) AND r.attempts<3 ORDER BY r.created_at FOR UPDATE OF r SKIP LOCKED LIMIT 1`)).rows[0];if(!row)return;
   await db.execute(sql`UPDATE memory_check_run_v2 SET status='running',attempts=attempts+1,lease_token=${token},lease_until=${new Date(now.getTime()+120000)} WHERE id=${row.id}`);return{...row,lease_token:token,attempts:row.attempts+1};
  });if(!run)return;
  let stage="preflight";
  let responseMetrics:Record<string,unknown>={};
  try{if(!await this.allowed(run.agent_id))throw new NoSend('memory_disabled');
   await this.objectives(run,now);
   const after=(await this.writer.execute<CheckRun>(sql`SELECT *,target_day::text AS target_day FROM memory_check_run_v2 WHERE id=${run.id}`)).rows[0]!;if(after.status!=='running')return;
   const queuedPairs=run.candidates.filter(c=>c.check_kind==='semantic');
   // Revalidate old frozen queues before prompts or cached semantic results are used.
   const eligible=await sources(this.reader,run.agent_id,[...new Set(queuedPairs.flatMap(c=>c.refs.map(r=>r.id)))]);
   const pairs=queuedPairs.filter(c=>c.refs.every(r=>eligible.some(m=>m.id===r.id)));
   let semantic:Candidate[]=[],semanticReason:string|null=null,partialCoverage=false;
   if(pairs.length){
    if(after.semantic_result){semantic=(after.semantic_result as {issues:Candidate[]}).issues;partialCoverage=after.metrics.partial_coverage===true;}
    else{
     const retrieval=new MemoryRetrievalService(this.reader),r=await retrieval.resolved('inspector');
     if(!r||r.fingerprint!==run.snapshot.model_fingerprint)semanticReason='inspector_not_authorized';
     else{
      const current=await sources(this.reader,run.agent_id,[...new Set(pairs.flatMap(p=>p.refs.map(r=>r.id)))]);
      if(pairs.some(p=>p.refs.some(r=>!current.some(m=>m.id===r.id&&m.version===r.version&&m.content_hash===r.content_hash))))semanticReason='source_changed';
      else{const plan=await planInspector(retrieval,run.snapshot.config,pairs,current);
       if(!plan)semanticReason='inspector_unavailable';else{
        stage="stream";
        const result=await this.inspector(plan.input,this.controller.signal,async()=>{
         const active=await this.allowed(run.agent_id),rm=await retrieval.resolved('inspector');
         if(!active||active.version!==run.config_version||rm?.fingerprint!==plan.input.fingerprint)throw new NoSend('consent_or_configuration_changed');
         const fresh=await sources(this.reader,run.agent_id,current.map(m=>m.id));if(current.some(m=>!fresh.some(f=>f.id===m.id&&f.version===m.version&&f.content_hash===m.content_hash)))throw new NoSend('source_changed');
         const busy=(await this.reader.execute(sql`SELECT 1 FROM generation WHERE agent_id=${run.agent_id} AND status IN ('pending','running','streaming') LIMIT 1`)).rows.length;if(busy)throw new NoSend('foreground_chat_priority');
         const valid=await this.writer.execute(sql`UPDATE memory_check_run_v2 SET requests=requests+1,reserved_tokens=reserved_tokens+${estimateTokens(plan.input.prompt)+estimateTokens(plan.input.system)},outbound_started_at=${this.clock()} WHERE id=${run.id} AND status='running' AND lease_token=${token} AND lease_until>${this.clock()} AND outbound_started_at IS NULL AND requests<${run.snapshot.config.request_limit} RETURNING id`);if(!valid.rows.length)throw new NoSend('quota_or_lease_changed');
        });
        responseMetrics={finish_reason:result.finish_reason,output_tokens:result.output_tokens,reasoning_tokens:result.reasoning_tokens,body_characters:result.text.length,...result.diagnostics};
        if(this.controller.signal.aborted)throw new InspectorFailure('inspector_cancelled');
        if(['length','max_tokens','content_filter','error','sensitive','network_error','model_context_window_exceeded','tool_calls'].includes(result.finish_reason??''))throw new InspectorFailure('inspector_incomplete');
        stage="revalidate";
        const latestModel=await retrieval.resolved('inspector');if(!(await this.allowed(run.agent_id))||latestModel?.fingerprint!==plan.input.fingerprint)throw new NoSend('consent_or_configuration_changed');
        stage="validate_result";
        partialCoverage=plan.partial;
        semantic=validateIssues(result.text,pairs,plan.visible);
        stage="save_result";
        const saved=await this.writer.execute(sql`UPDATE memory_check_run_v2 SET semantic_result=${JSON.stringify({issues:semantic})}::jsonb,metrics=metrics||${JSON.stringify({...responseMetrics,partial_coverage:plan.partial,semantic_checked:true})}::jsonb WHERE id=${run.id} AND lease_token=${token} AND status='running' RETURNING id`);
        if(!saved.rows.length)throw new InspectorFailure('inspector_result_lease_lost');
       }
      }
     }
    }
    stage="publish_todos";
    if(!semanticReason){await this.writer.transaction(async db=>{await checkLock(db,run.agent_id);if(!await this.validLease(db,run))throw new NoSend('consent_or_lease_changed');for(const issue of semantic){const current=await sources(this.reader,run.agent_id,issue.refs.map(r=>r.id));if(issue.refs.some(r=>!current.some(m=>m.id===r.id&&m.version===r.version&&m.content_hash===r.content_hash))){semanticReason='source_changed';continue;}if(await this.service.publish(db,run,issue,now)==='full'){semanticReason='todo_capacity';break;}}if(!semanticReason&&!partialCoverage)for(const p of pairs)await this.mark(db,run,p,now);});}
   }
   stage="finish_run";
   if(semanticReason==='todo_capacity'){await this.writer.execute(sql`UPDATE memory_check_run_v2 SET status='paused',error_code='todo_capacity',retry_at=${new Date(this.clock().getTime()+60000)},lease_token=NULL,attempts=greatest(attempts-1,0) WHERE id=${run.id} AND status='running' AND lease_token=${token}`);return;}
   semanticReason??=partialCoverage?'partial_inspector_coverage':null;
   await this.writer.execute(sql`UPDATE memory_check_run_v2 SET cursor=CASE WHEN ${!semanticReason} THEN jsonb_array_length(candidates) ELSE cursor END,status=${semanticReason?'partial':'completed'},error_code=${semanticReason},finished_at=${this.clock()},lease_token=NULL,updated_at=now() WHERE id=${run.id} AND status='running' AND lease_token=${token}`);
  }catch(error){
   const details={stage,...responseMetrics,...(error instanceof InspectorFailure?error.details:{diagnostic:captureDiagnostic(error),sqlstate:databaseErrorCode(error)})};
   const reason=error instanceof InspectorFailure || error instanceof NoSend?error.message:'inspector_'+stage+'_failed';
   // Emit before touching the database again: even a lost lease or failed writer leaves a diagnostic.
   console.warn(JSON.stringify({event:'memory_check_failure',run_id:run.id,reason,...details}));
   const row=(await this.writer.execute<CheckRun>(sql`SELECT *,target_day::text AS target_day FROM memory_check_run_v2 WHERE id=${run.id}`)).rows[0];if(!row||row.status!=='running'||row.lease_token!==token)return;
   const sent=!!row.outbound_started_at,code=!sent && !(error instanceof NoSend)?'preflight_failed':reason;
   const retry=!sent&&!(error instanceof NoSend)&&run.attempts<3;
   await this.writer.execute(sql`UPDATE memory_check_run_v2 SET status=${retry?'retry_wait':sent?'failed':'partial'},error_code=${code},metrics=metrics||${JSON.stringify({last_failure:{reason,...details}})}::jsonb,retry_at=${retry?new Date(this.clock().getTime()+run.attempts*60000):null},finished_at=${retry?null:this.clock()},lease_token=NULL WHERE id=${run.id} AND status='running' AND lease_token=${token}`);

  }
 }
 private async validLease(db:DbClient,run:CheckRun){const c=await this.service.config(run.agent_id,db);return c.enabled&&c.version===run.config_version&&(await new ManagedMemoryService(this.reader,true).settings(run.agent_id)).memory==='managed'&&(await db.execute(sql`SELECT 1 FROM memory_check_run_v2 WHERE id=${run.id} AND status='running' AND lease_token=${run.lease_token} AND lease_until>${this.clock()}`)).rows.length>0;}
 private async mark(db:DbClient,run:CheckRun,c:Candidate,now:Date){for(const r of c.refs)for(const kind of c.check_kind==='semantic'?['semantic']:c.kinds)await db.execute(sql`INSERT INTO memory_check_item_v2(agent_id,memory_id,kind,memory_version,content_hash,last_reviewed_at,run_id) VALUES(${run.agent_id},${r.id},${kind},${r.version},${r.content_hash},${now},${run.id}) ON CONFLICT(agent_id,memory_id,kind) DO UPDATE SET memory_version=excluded.memory_version,content_hash=excluded.content_hash,last_reviewed_at=excluded.last_reviewed_at,run_id=excluded.run_id`);}
 private async objectives(run:CheckRun,now:Date){
  for(let i=run.cursor;i<run.candidates.length;i++){
   const c=run.candidates[i]!;if(c.check_kind==='semantic')continue;
   const current=await sources(this.reader,run.agent_id,c.refs.map(r=>r.id));const stale=c.refs.some(r=>!current.some(m=>m.id===r.id&&m.version===r.version&&m.content_hash===r.content_hash));
   const keepGoing=await this.writer.transaction(async db=>{await checkLock(db,run.agent_id);if(!await this.validLease(db,run))return false;
    if(!stale){if(await this.service.publish(db,run,c,now)==='full'){await db.execute(sql`UPDATE memory_check_run_v2 SET status='paused',error_code='todo_capacity',retry_at=${new Date(now.getTime()+60000)},lease_token=NULL,attempts=greatest(attempts-1,0),metrics=metrics||'{"partial_coverage":true}'::jsonb WHERE id=${run.id}`);return false;}await this.mark(db,run,c,now);}
    await db.execute(sql`UPDATE memory_check_run_v2 SET cursor=${i+1},metrics=metrics||${JSON.stringify(stale?{source_changed:true}: {})}::jsonb WHERE id=${run.id}`);return true;
   });if(!keepGoing)return;
  }
 }
}
