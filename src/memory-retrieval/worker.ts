import {sql} from 'drizzle-orm';
import {ulid} from '../types/ulid.js';
import {projection} from './projection.js';
import {EmbeddingError} from './embedding.js';
import {MemoryRetrievalService} from './service.js';
/** Dedicated bounded shadow/index worker. Never executes a chat or mutates its snapshot/session. */
export class MemoryRetrievalWorker{
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;private stopped=false;private controller=new AbortController();
 constructor(private service:MemoryRetrievalService,private beforeIndexSend?:()=>Promise<void>){}
 start(){this.timer=setInterval(()=>{void this.tick().catch(()=>undefined);},5000);this.timer.unref();}
 async close(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.controller.abort();await this.work;}
 async tick(){if(this.stopped||this.work)return;this.work=this.run();try{await this.work;}finally{this.work=undefined;}}
 private async run(){
  const s=this.service,db=s.db;
  // Reconcile a crash between the authoritative completion commit and its non-blocking callback.
  await db.execute(sql`INSERT INTO memory_shadow_run_v2(generation_id,agent_id,status,metrics) SELECT g.id,g.agent_id,'queued',jsonb_build_object('config_version',c.version,'fingerprint',c.consents->'query'->>'fingerprint') FROM generation g JOIN conversation v ON v.id=g.conversation_id JOIN memory_retrieval_config_v2 c ON c.agent_id=g.agent_id WHERE g.status='completed' AND g.parent_generation_id IS NULL AND g.created_at>=c.updated_at AND g.runtime_snapshot->'wakeup' IS NULL AND g.runtime_snapshot->'reading' IS NULL AND g.runtime_snapshot->'maintenance_task_id' IS NULL AND v.internal_task_id IS NULL AND v.deleted_at IS NULL AND c.mode='shadow' AND c.consents->'query'->>'allowed'='true' AND NOT EXISTS(SELECT 1 FROM memory_shadow_run_v2 r WHERE r.generation_id=g.id) ORDER BY g.created_at LIMIT 20 ON CONFLICT DO NOTHING`);
  await db.execute(sql`UPDATE memory_embedding_job_v2 SET status='uncertain',error_code='execution_uncertain_no_retry',lease_token=NULL WHERE status='running' AND lease_until<now()`);
  await db.execute(sql`UPDATE memory_shadow_run_v2 SET status='uncertain',metrics='{"reason":"execution_uncertain_no_retry"}',lease_token=NULL WHERE status='running' AND lease_until<now()`);
  if(await s.vectorAvailable())await this.indexOne();
  const token=ulid();
  const job=await db.transaction(async tx=>{const row=(await tx.execute<{generation_id:string}>(sql`SELECT generation_id FROM memory_shadow_run_v2 WHERE status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];if(!row)return;await tx.execute(sql`UPDATE memory_shadow_run_v2 SET status='running',lease_token=${token},lease_until=now()+interval '60 seconds',outbound_started_at=now() WHERE generation_id=${row.generation_id}`);return row;});
  if(!job)return;
  try{const metrics=await s.shadow(job.generation_id,this.controller.signal);await db.execute(sql`UPDATE memory_shadow_run_v2 SET status=${metrics.reason==='shadow_only'?'completed':'skipped'},metrics=${JSON.stringify(metrics)}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND lease_token=${token} AND status='running'`);}
  catch(e){await db.execute(sql`UPDATE memory_shadow_run_v2 SET status='failed',metrics=${JSON.stringify({reason:e instanceof EmbeddingError?e.code:'shadow_failed'})}::jsonb,updated_at=now(),lease_until=NULL WHERE generation_id=${job.generation_id} AND lease_token=${token} AND status='running'`);}
 }
 async indexOne(){
  const s=this.service,db=s.db,token=ulid();
  const job=await db.transaction(async tx=>{const row=(await tx.execute<{agent_id:string;memory_id:string;revision:number}>(sql`SELECT * FROM memory_embedding_job_v2 WHERE status='queued' ORDER BY updated_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];if(!row)return;await tx.execute(sql`UPDATE memory_embedding_job_v2 SET status='running',attempts=attempts+1,lease_token=${token},lease_until=now()+interval '60 seconds' WHERE agent_id=${row.agent_id} AND memory_id=${row.memory_id}`);return row;});
  if(!job)return;
  try{
   const p=await projection(db,job.agent_id,job.memory_id),authorized=await s.permitted(job.agent_id,'index');if(!p||!authorized)throw new EmbeddingError('embedding_not_authorized');
   const ready=(await db.execute(sql`SELECT 1 FROM memory_embedding_index_v2 i JOIN memory_function_model_v2 f ON f.purpose='embedding' WHERE i.agent_id=${job.agent_id} AND i.memory_id=${job.memory_id} AND i.memory_version=${p.version} AND i.content_hash=${p.hash} AND i.state='ready' AND i.fingerprint=f.verified_fingerprint`)).rows.length;
   if(ready){await db.execute(sql`UPDATE memory_embedding_job_v2 SET status='completed',lease_until=NULL WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token}`);return;}
   const out=await s.request(job.agent_id,'index',p.text,this.controller.signal,{version:authorized.c.version,fingerprint:authorized.r.fingerprint},async()=>{
    // Trusted test synchronization point; no HTTP/model input can provide this hook.
    await this.beforeIndexSend?.();
    // Final bounded validation after quota/key resolution. Locks end BEFORE network I/O.
    await db.transaction(async tx=>{
     await tx.execute(sql`SET LOCAL lock_timeout='1s'`);
     await tx.execute(sql`SET LOCAL statement_timeout='2s'`);
     await tx.execute(sql`SELECT id FROM ai_actor WHERE id=${job.agent_id} FOR UPDATE`);
     const allowed=await s.permitted(job.agent_id,'index',tx);
     if(allowed?.c.version!==authorized.c.version||allowed.r.fingerprint!==authorized.r.fingerprint)throw new EmbeddingError('embedding_config_changed');
     await tx.execute(sql`SELECT id FROM managed_memory WHERE id=${job.memory_id} AND agent_id=${job.agent_id} FOR UPDATE`);
     const current=await projection(tx,job.agent_id,job.memory_id);
     if(!current||current.version!==p.version||current.append_epoch!==p.append_epoch||current.hash!==p.hash)throw new EmbeddingError('embedding_source_changed');
     const valid=await tx.execute(sql`UPDATE memory_embedding_job_v2 SET outbound_started_at=now() WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token} AND revision=${job.revision} AND status='running' AND lease_until>clock_timestamp() RETURNING memory_id`);
     if(!valid.rows.length)throw new EmbeddingError('embedding_lease_changed');
    });
   });
   await db.transaction(async tx=>{
    await tx.execute(sql`SELECT id FROM ai_actor WHERE id=${job.agent_id} FOR UPDATE`);
    await tx.execute(sql`SELECT id FROM managed_memory WHERE id=${job.memory_id} AND agent_id=${job.agent_id} FOR UPDATE`);
    const locked=(await tx.execute(sql`SELECT * FROM memory_embedding_job_v2 WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token} AND status='running' AND revision=${job.revision} FOR UPDATE`)).rows[0];
    const current=await projection(tx,job.agent_id,job.memory_id),allowed=await s.permitted(job.agent_id,'index',tx);
    if(!locked)return;
    if(current?.version!==p.version||current.hash!==p.hash||allowed?.r.fingerprint!==out.fingerprint||allowed.c.version!==out.configVersion){await tx.execute(sql`UPDATE memory_embedding_job_v2 SET status='cancelled',error_code='configuration_or_version_changed',lease_until=NULL WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token}`);return;}
    await tx.execute(sql`INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) VALUES(${job.agent_id},${job.memory_id},${p.version},${p.append_epoch},${p.hash},${out.fingerprint},${out.vector.length},'ready') ON CONFLICT(agent_id,memory_id) DO UPDATE SET memory_version=excluded.memory_version,append_epoch=excluded.append_epoch,content_hash=excluded.content_hash,fingerprint=excluded.fingerprint,dimensions=excluded.dimensions,state='ready',updated_at=now()`);
    await tx.execute(sql`INSERT INTO public.memory_embedding_value_v2(agent_id,memory_id,fingerprint,embedding) VALUES(${job.agent_id},${job.memory_id},${out.fingerprint},${JSON.stringify(out.vector)}::public.vector) ON CONFLICT(agent_id,memory_id) DO UPDATE SET fingerprint=excluded.fingerprint,embedding=excluded.embedding`);
    await tx.execute(sql`UPDATE memory_embedding_job_v2 SET status='completed',lease_until=NULL,updated_at=now() WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token}`);
   });
  }catch(e){await db.execute(sql`UPDATE memory_embedding_job_v2 SET status='failed',error_code=${e instanceof EmbeddingError?e.code:'index_failed'},lease_until=NULL,updated_at=now() WHERE agent_id=${job.agent_id} AND memory_id=${job.memory_id} AND lease_token=${token}`);}
 }
}
