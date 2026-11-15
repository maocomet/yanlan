import {retrievalOwner,retrievalOwnerIsDead} from './process-owner.js';
import {sql} from 'drizzle-orm';
import {ulid} from '../types/ulid.js';
import {recallCandidate,recallCandidatesToIndex} from './candidates.js';
import {EmbeddingError} from './embedding.js';
import {MemoryRetrievalService} from './service.js';
/** Unified derived index. No canonical memory/social writes; no retry of uncertain paid input. */
export class MemoryRetrievalWorker{
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;private stopped=false;private controller=new AbortController();
 constructor(private service:MemoryRetrievalService,private beforeIndexSend?:()=>Promise<void>){}
 start(){this.timer=setInterval(()=>{void this.tick().catch(()=>undefined);},1000);this.timer.unref();}
 async close(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.controller.abort();await this.work;}
 async tick(){if(this.stopped||this.work)return;this.work=this.run();try{await this.work;}finally{this.work=undefined;}}
 private async run(){for(const row of(await this.service.db.execute<{agent_id:string;source_id:string;worker_owner:string|null;outbound_started_at:unknown}>(sql`SELECT agent_id,source_id,worker_owner,outbound_started_at FROM memory_recall_embedding_v3 WHERE state='running'`)).rows)if(retrievalOwnerIsDead(row.worker_owner))await this.service.db.execute(sql`UPDATE memory_recall_embedding_v3 SET state=${row.outbound_started_at?'uncertain':'stale'},error_code='owner_terminated_no_paid_retry' WHERE agent_id=${row.agent_id} AND source_id=${row.source_id} AND worker_owner=${row.worker_owner}`);if(await this.service.vectorAvailable())await this.indexOne();}
 async indexOne(){
  const s=this.service,db=s.db;
  const agents=(await db.execute<{id:string}>(sql`SELECT a.id FROM ai_actor a WHERE a.status='active' AND (EXISTS(SELECT 1 FROM memory_retrieval_config_v2 c WHERE c.agent_id=a.id AND c.mode='active') OR EXISTS(SELECT 1 FROM memory_reviewer_config_v1 c WHERE c.agent_id=a.id AND c.mode='shadow')) ORDER BY a.id`)).rows;
  for(const a of agents){
   const allowed=await s.permitted(a.id,'index');if(!allowed)continue;
   let cursor='';
   for(;;){
    if(this.controller.signal.aborted)return;const ids=await recallCandidatesToIndex(db,a.id,allowed.r.fingerprint,cursor);if(!ids.length)break;cursor=ids.at(-1)!;
   for(const id of ids){
    const c=await recallCandidate(db,a.id,id);if(!c)continue;
    {
     if(!c.body.trim())continue;
     // Reuse valid old managed vectors; migrating index storage is not a reason to charge again.
     const reused=c.kind==='managed_memory'?(await db.execute(sql`INSERT INTO memory_recall_embedding_v3(agent_id,source_id,kind,version,append_epoch,content_hash,fingerprint,embedding,state)
      SELECT i.agent_id,i.memory_id,'managed_memory',i.memory_version,i.append_epoch,i.content_hash,i.fingerprint,v.embedding::text::jsonb,'ready' FROM memory_embedding_index_v2 i JOIN public.memory_embedding_value_v2 v USING(agent_id,memory_id)
      WHERE i.agent_id=${a.id} AND i.memory_id=${c.id} AND i.memory_version=${c.version} AND i.content_hash=${c.contentHash} AND i.fingerprint=${allowed.r.fingerprint} AND v.fingerprint=i.fingerprint AND i.state='ready'
      ON CONFLICT(agent_id,source_id) DO UPDATE SET version=excluded.version,append_epoch=excluded.append_epoch,content_hash=excluded.content_hash,fingerprint=excluded.fingerprint,embedding=excluded.embedding,state='ready',outbound_started_at=NULL,error_code=NULL RETURNING source_id`)).rows.length:0;
     if(reused)continue;
     const token=ulid();
     const claim=await db.execute(sql`INSERT INTO memory_recall_embedding_v3(agent_id,source_id,kind,version,append_epoch,content_hash,fingerprint,owner_token,worker_owner,state) VALUES(${a.id},${c.id},${c.kind},${c.version},${c.appendEpoch},${c.contentHash},${allowed.r.fingerprint},${token},${retrievalOwner},'running') ON CONFLICT(agent_id,source_id) DO UPDATE SET kind=excluded.kind,version=excluded.version,append_epoch=excluded.append_epoch,content_hash=excluded.content_hash,fingerprint=excluded.fingerprint,owner_token=excluded.owner_token,worker_owner=excluded.worker_owner,state='running',embedding=NULL,outbound_started_at=NULL,error_code=NULL,updated_at=now() WHERE memory_recall_embedding_v3.state='stale' OR memory_recall_embedding_v3.content_hash<>excluded.content_hash OR memory_recall_embedding_v3.version<>excluded.version OR memory_recall_embedding_v3.fingerprint<>excluded.fingerprint RETURNING source_id`);
     if(!claim.rows.length)continue;
     try{
      const out=await s.request(a.id,'index',[c.title,c.keywords.join('、'),c.body].join('\n'),this.controller.signal,{version:allowed.c.version,fingerprint:allowed.r.fingerprint},async()=>{
       await this.beforeIndexSend?.();const live=await recallCandidate(db,a.id,c.id);
       if(!live||live.version!==c.version||live.contentHash!==c.contentHash)throw new EmbeddingError('embedding_source_changed');
       const mark=await db.execute(sql`UPDATE memory_recall_embedding_v3 SET outbound_started_at=now() WHERE agent_id=${a.id} AND source_id=${c.id} AND owner_token=${token} AND state='running' AND outbound_started_at IS NULL RETURNING source_id`);
       if(!mark.rows.length)throw new EmbeddingError('embedding_lease_changed');
      });
      const live=await recallCandidate(db,a.id,c.id);
      const valid=live?.version===c.version&&live.contentHash===c.contentHash&&(await s.permitted(a.id,'index'))?.r.fingerprint===out.fingerprint;
      await db.execute(sql`UPDATE memory_recall_embedding_v3 SET state=${valid?'ready':'stale'},embedding=${JSON.stringify(out.vector)}::jsonb,updated_at=now() WHERE agent_id=${a.id} AND source_id=${c.id} AND owner_token=${token} AND state='running'`);
     }catch(e){await db.execute(sql`UPDATE memory_recall_embedding_v3 SET state='failed',error_code=${e instanceof EmbeddingError?e.code:'embedding_unavailable'},updated_at=now() WHERE agent_id=${a.id} AND source_id=${c.id} AND owner_token=${token}`);}
     return; // bounded concurrent requests, not a corpus/fee limit
    }
   }
   }
  }
 }
}
