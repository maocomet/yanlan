import {sql} from 'drizzle-orm';
import {ulid} from '../../types/ulid.js';
import {RecallReviewerService,type ReviewerConfig} from './service.js';
import {ReviewerError} from './core.js';
import {ChatRuntimeError} from '../../runtime/errors.js';
/** Independent bounded post-generation consumer. Never resumes a Claude Session or writes chat/memory. */
export class RecallReviewerWorker{
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;private stopped=false;private controller=new AbortController();
 constructor(readonly service:RecallReviewerService){}
 start(){this.timer=setInterval(()=>{void this.tick().catch(()=>undefined);},5000);this.timer.unref();}
 async close(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.controller.abort();await this.work;}
 async tick(){if(this.work||this.stopped)return;this.work=this.run();try{await this.work;}finally{this.work=undefined;}}
 private async run(){
  const s=this.service,db=s.db;
  const configs=(await db.execute<ReviewerConfig>(sql`SELECT c.* FROM memory_reviewer_config_v1 c JOIN ai_actor a ON a.id=c.agent_id WHERE c.mode='shadow' AND a.status='active' LIMIT 128`)).rows;
  s.enabled.clear();for(const c of configs)s.enabled.add(c.agent_id);
  await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='uncertain',lease_token=NULL,metrics='{"reason":"execution_uncertain_no_retry","context_modified":false}',updated_at=now() WHERE status='running' AND lease_until<clock_timestamp()`);
  // A stale queue is not permission to start a delayed paid request after a long outage.
  await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='skipped',metrics='{"reason":"queue_expired_no_retry","context_modified":false}',updated_at=now() WHERE status='queued' AND created_at<now()-interval '5 minutes'`);
  await db.execute(sql`DELETE FROM memory_reviewer_run_v1 WHERE generation_id IN (SELECT generation_id FROM memory_reviewer_run_v1 WHERE created_at<now()-interval '7 days' AND status NOT IN ('queued','running') ORDER BY created_at LIMIT 100)`);
  if(!configs.length)return;
  await db.execute(sql`INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,fingerprint)
 SELECT g.id,g.agent_id,c.version,c.fingerprint FROM generation g JOIN conversation v ON v.id=g.conversation_id JOIN memory_reviewer_config_v1 c ON c.agent_id=g.agent_id
 WHERE c.mode='shadow' AND g.status='completed' AND g.parent_generation_id IS NULL AND g.created_at>=c.updated_at AND g.finished_at>now()-interval '5 minutes' AND (g.runtime_snapshot->'recall_shadow' IS NULL OR (g.runtime_snapshot->'recall_shadow'->>'protocol'='2' AND (g.runtime_snapshot->'recall_shadow'->>'config_version')::int=c.version))
 AND g.runtime_snapshot->'wakeup' IS NULL AND g.runtime_snapshot->'reading' IS NULL AND g.runtime_snapshot->'maintenance_task_id' IS NULL AND v.deleted_at IS NULL AND v.internal_task_id IS NULL
 AND (SELECT count(*) FROM memory_reviewer_run_v1 dayrun WHERE dayrun.agent_id=g.agent_id AND dayrun.created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')<100
 AND NOT EXISTS(SELECT 1 FROM memory_reviewer_run_v1 old WHERE old.generation_id=g.id) ORDER BY g.finished_at LIMIT 20 ON CONFLICT DO NOTHING`);
  const lease=ulid(),job=await db.transaction(async tx=>{
   const lock=(await tx.execute<{ok:boolean}>(sql`SELECT pg_try_advisory_xact_lock(20261114,42) ok`)).rows[0];if(!lock?.ok)return;
   if(Number((await tx.execute<{n:string}>(sql`SELECT count(*) n FROM memory_reviewer_run_v1 WHERE status='running'`)).rows[0]?.n??0)>=2)return;
   const row=(await tx.execute<{generation_id:string;agent_id:string;config_version:number}>(sql`SELECT r.generation_id,r.agent_id,r.config_version FROM memory_reviewer_run_v1 r WHERE r.status='queued' AND NOT EXISTS(SELECT 1 FROM memory_reviewer_run_v1 live WHERE live.agent_id=r.agent_id AND live.status='running') ORDER BY r.created_at FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];if(!row)return;
   await tx.execute(sql`UPDATE memory_reviewer_run_v1 SET status='running',lease_token=${lease},lease_until=now()+interval '45 seconds' WHERE generation_id=${row.generation_id}`);return row;
  });if(!job)return;
  const controller=new AbortController(),signal=AbortSignal.any([this.controller.signal,controller.signal,AbortSignal.timeout(25000)]);s.bindController(job.agent_id,controller);
  const watch=setInterval(()=>{void s.config(job.agent_id).then(c=>{if(c.mode!=='shadow'||c.version!==job.config_version)controller.abort();}).catch(()=>controller.abort());},500);watch.unref();
  try{
   const config=await s.config(job.agent_id);if(config.version!==job.config_version)throw new ReviewerError('reviewer_configuration_changed');
   const metrics=await s.run(job.generation_id,job.agent_id,config,lease,signal);
   await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='completed',metrics=${JSON.stringify(metrics)}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND status='running' AND lease_token=${lease}`);
  }catch(error){
   const code=error instanceof ReviewerError?error.code:error instanceof ChatRuntimeError?'reviewer_'+error.kind:'reviewer_unavailable';
   await db.execute(sql`UPDATE memory_reviewer_run_v1 SET status='failed',metrics=${JSON.stringify({reason:code,context_modified:false,selected_count:0,...(error instanceof ReviewerError?error.diagnostics:{})})}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND status='running' AND lease_token=${lease}`);
  }finally{clearInterval(watch);s.unbindController(job.agent_id);}
 }
}
