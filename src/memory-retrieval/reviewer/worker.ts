import {sql} from 'drizzle-orm';
import {retrievalOwner as owner,retrievalOwnerIsDead as provenDead} from '../process-owner.js';
import {ulid} from '../../types/ulid.js';
import {RecallReviewerService} from './service.js';
import {ReviewerError} from './core.js';
import {ChatRuntimeError} from '../../runtime/errors.js';
/** Durable jobs. A slow model/expired lease is not proof a live request failed. */
export class RecallReviewerWorker{
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;private stopped=false;private controller=new AbortController();private executions=new Set<Promise<void>>();
 constructor(readonly service:RecallReviewerService){}
 start(){this.timer=setInterval(()=>{void this.tick().catch(()=>undefined);},1000);this.timer.unref();}
 async close(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.controller.abort();await this.work;await Promise.allSettled([...this.executions]);}
 async tick(){if(this.work||this.stopped)return;this.work=this.run();try{await this.work;}finally{this.work=undefined;}}
 private async run(target=''){
  const s=this.service,db=s.db;
  // Legacy jobs have no owner proof; report uncertainty, never fail/retry their paid request.
  await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='uncertain',lease_token=NULL,metrics=metrics||'{"reason":"legacy_owner_unknown_no_retry"}'::jsonb WHERE status='running' AND owner_token IS NULL AND lease_until<clock_timestamp()`);
  for(const r of (await db.execute<{generation_id:string;owner_token:string|null;outbound_started_at:unknown;query_started_at:unknown}>(sql`SELECT generation_id,owner_token,outbound_started_at,query_started_at FROM memory_reviewer_run_v1 WHERE status='running'`)).rows){
   if(provenDead(r.owner_token)){
    const unsafe=(await db.execute(sql`SELECT 1 FROM memory_reviewer_run_v1 x WHERE x.generation_id=${r.generation_id} AND ((x.query_started_at IS NOT NULL AND x.query_result IS NULL) OR EXISTS(SELECT 1 FROM memory_reviewer_batch_v1 b WHERE b.generation_id=x.generation_id AND b.status IN ('running','uncertain'))) `)).rows.length>0;
    await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status=${unsafe?'uncertain':'queued'},lease_token=NULL,owner_token=NULL,metrics=metrics||${JSON.stringify({reason:unsafe?'execution_uncertain_no_retry':'recovered_from_checkpoint'})}::jsonb WHERE generation_id=${r.generation_id} AND owner_token=${r.owner_token} AND status='running'`);
   }
  }
  // Catch up frozen opt-in generations after an outage, with transport pagination only.
  await db.execute(sql`INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,fingerprint)
   SELECT g.id,g.agent_id,c.version,c.fingerprint FROM generation g JOIN conversation v ON v.id=g.conversation_id JOIN memory_reviewer_config_v1 c ON c.agent_id=g.agent_id JOIN ai_actor a ON a.id=g.agent_id
   WHERE c.mode='shadow' AND a.status='active' AND g.status='completed' AND (g.parent_generation_id IS NULL OR g.runtime_snapshot->>'last_turn_rebuild'='true') AND g.runtime_snapshot->'recall_shadow' IS NOT NULL AND g.runtime_snapshot->'maintenance_task_id' IS NULL AND v.deleted_at IS NULL AND v.internal_task_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM memory_reviewer_run_v1 old WHERE old.generation_id=g.id) ORDER BY g.finished_at LIMIT 128 ON CONFLICT DO NOTHING`);
  const lease=ulid(),job=await db.transaction(async tx=>{
   const lock=(await tx.execute<{ok:boolean}>(sql`SELECT pg_try_advisory_xact_lock(20261114,42) ok`)).rows[0];if(!lock?.ok)return;
   // A physical concurrency bound is not a daily fee quota. Shadow runs serialize to 1 at a time while active retains slot 2.
   const counts=(await tx.execute<{total:string;shadow:string}>(sql`SELECT count(*) total, count(*) FILTER(WHERE execution_mode='shadow') shadow FROM memory_reviewer_run_v1 WHERE status='running'`)).rows[0];
   if(Number(counts?.total??0)>=2)return;
   const shadowRunning=Number(counts?.shadow??0);
   const row=(await tx.execute<{generation_id:string;agent_id:string;config_version:number}>(sql`SELECT r.generation_id,r.agent_id,r.config_version FROM memory_reviewer_run_v1 r WHERE r.status='queued' AND (${target}='' OR r.generation_id=${target}) AND (r.execution_mode='active' OR ${shadowRunning}=0) ORDER BY CASE WHEN r.execution_mode='active' THEN 0 ELSE 1 END,r.created_at FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];if(!row)return;
   await tx.execute(sql`UPDATE memory_reviewer_run_v1 SET status='running',lease_token=${lease},owner_token=${owner},heartbeat_at=now(),lease_until=now()+interval '45 seconds' WHERE generation_id=${row.generation_id}`);return row;
  });if(!job)return;
  const execution=this.execute(job,lease);this.executions.add(execution);try{await execution;}finally{this.executions.delete(execution);}
 }
 private async execute(job:{generation_id:string;agent_id:string},lease:string){
  const s=this.service,db=s.db,controller=new AbortController(),signal=AbortSignal.any([this.controller.signal,controller.signal]);s.bindController(job.generation_id,controller);
  const heartbeat=setInterval(()=>{void db.execute(sql`UPDATE memory_reviewer_run_v1 SET heartbeat_at=now(),lease_until=now()+interval '45 seconds' WHERE generation_id=${job.generation_id} AND status='running' AND lease_token=${lease} AND EXISTS(SELECT 1 FROM generation g JOIN conversation c ON c.id=g.conversation_id AND c.agent_id=g.agent_id JOIN ai_actor a ON a.id=g.agent_id WHERE g.id=${job.generation_id} AND g.agent_id=${job.agent_id} AND c.internal_task_id IS NULL AND g.status IN ('pending','running','completed') AND c.deleted_at IS NULL AND a.status='active' AND (memory_reviewer_run_v1.execution_mode='shadow' AND g.status='completed' OR memory_reviewer_run_v1.execution_mode='active' AND g.status IN ('pending','running') AND c.current_epoch_id IS NOT DISTINCT FROM g.runtime_snapshot->>'context_epoch_id')) RETURNING generation_id`).then(result=>{if(!result.rows.length)controller.abort();}).catch(()=>undefined);},10000);heartbeat.unref();
  try{
   const metrics=await s.run(job.generation_id,job.agent_id,await s.config(job.agent_id),lease,signal);
   await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='completed',metrics=${JSON.stringify(metrics)}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND status='running' AND lease_token=${lease}`);
  }catch(error){
   const databaseCode=(error as {cause?:{code?:unknown}})?.cause?.code;
   const code=error instanceof ReviewerError?error.code:error instanceof ChatRuntimeError?'reviewer_'+error.kind:typeof databaseCode==='string'&&/^[A-Z0-9]{5}$/.test(databaseCode)?'reviewer_database_'+databaseCode:'reviewer_unavailable';
   await db.execute(sql`UPDATE memory_reviewer_batch_v1 SET status='uncertain',updated_at=now() WHERE generation_id=${job.generation_id} AND status='running'`);
   const batchSummary=(await db.execute<{completed:number;failed:number;uncertain:number}>(sql`SELECT count(*) FILTER(WHERE status='completed')::int completed, count(*) FILTER(WHERE status='failed')::int failed, count(*) FILTER(WHERE status='uncertain')::int uncertain FROM memory_reviewer_batch_v1 WHERE generation_id=${job.generation_id}`)).rows[0];
   await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='failed',metrics=metrics||${JSON.stringify({reason:code,context_modified:false,selected_count:0,batches_completed:batchSummary?.completed??0,batches_failed:batchSummary?.failed??0,batches_uncertain:batchSummary?.uncertain??0,...(error instanceof ReviewerError?error.diagnostics:{})})}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND status='running' AND lease_token=${lease}`);
  }finally{clearInterval(heartbeat);s.unbindController(job.generation_id);}
 }
 /** Active-mode Lifecycle waits outside its create transaction. Other chats and SSE remain free. */
 async waitFor(id:string){
  let attempt:Promise<void>|undefined;
  for(;;){
   const row=(await this.service.db.execute<{status:string;generation_status:string}>(sql`SELECT r.status,g.status generation_status FROM memory_reviewer_run_v1 r JOIN generation g ON g.id=r.generation_id WHERE r.generation_id=${id}`)).rows[0];
   if(!row||!['queued','running'].includes(row.status))return;
   if(this.stopped||!['pending','running'].includes(row.generation_status)){
    this.service.cancel(id);
    await this.service.db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='skipped',metrics=metrics||'{"reason":"generation_cancelled"}'::jsonb WHERE generation_id=${id} AND status='queued'`);return;
   }
   // An active request can use the second physical slot instead of waiting behind
   // an unrelated slow shadow. Database claims remain the shared authority.
   if(!attempt)attempt=this.run(id).catch(()=>undefined).finally(()=>{attempt=undefined;});
   await new Promise<void>(resolve=>setTimeout(resolve,100));
  }
 }
}
