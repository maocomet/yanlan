import {sql} from 'drizzle-orm';
import type {FastifyInstance} from 'fastify';
import type {RecallReviewerService} from './service.js';
import {requireSession} from '../../routes/session-guard.js';
import {AppError} from '../../errors/AppError.js';
import {GenerationRepository,ConversationRepository} from '../../repository/index.js';
import {frozenMemoryView} from '../../managed-memory/snapshot-route.js';
import type {MemoryRecallSnapshot} from '../../memory-recall/types.js';
import {projection} from '../projection.js';
import {ManagedMemoryService} from '../../managed-memory/service.js';
interface CandidateMeta {id:string;version:number;append_epoch:number;content_hash:string}
interface Evidence {schema_version?:number;selected_ids?:string[];candidates?:CandidateMeta[];vector_status?:string;vector_reason?:string}
export function registerRecallCompareRoutes(app:FastifyInstance,s:RecallReviewerService){
 const rate=new Map<string,{at:number;n:number}>();
 const base='/api/v1/conversations/:conversation_id/generations/:generation_id/memory-compare';
 async function context(req:Parameters<typeof requireSession>[0]&{params:unknown},reply:{header:(k:string,v:string)=>unknown}){
  const user=requireSession(req).userId;await s.retrieval.authorize(user);
  const now=Date.now();for(const[k,v]of rate)if(now-v.at>60000)rate.delete(k);const counter=rate.get(user)??{at:now,n:0};if(++counter.n>90)throw new AppError('rate_limit',{message:'对照读取过于频繁，请稍后再试'});rate.set(user,counter);
  reply.header('cache-control','private, no-store');reply.header('pragma','no-cache');reply.header('vary','Cookie');
  const p=req.params as {conversation_id:string;generation_id:string;memory_id?:string;side?:string};
  const c=await new ConversationRepository(s.db).findById(p.conversation_id),g=await new GenerationRepository(s.db).findById(p.generation_id);
  if(!c||c.deletedAt||c.internalTaskId||!g||g.conversationId!==c.id||g.agentId!==c.agentId)throw new AppError('not_found',{message:'本轮对照不可读取'});
  await s.retrieval.assertAgent(c.agentId);
  const run=(await s.db.execute<{status:string;private_evidence:Evidence;metrics:Record<string,unknown>;created_at:Date}>(sql`SELECT status,private_evidence,metrics,created_at FROM memory_reviewer_run_v1 WHERE generation_id=${g.id} AND agent_id=${g.agentId} AND created_at>now()-interval '7 days'`)).rows[0];
  const snapshot=(g.runtimeSnapshot as {memory_recall?:MemoryRecallSnapshot}).memory_recall;
  return{p,c,g,run,snapshot};
 }
 app.get(base,async(req,reply)=>{
  const {g,c,run,snapshot}=await context(req,reply),view=frozenMemoryView(snapshot,g.systemPromptSnapshot);
  const actual=view.items.map(item=>{
   const frozen=snapshot?.items.find(i=>i.id===('id' in item?item.id:undefined));
   return{...item,...(frozen?.projectionHash?{id:frozen.id}:{}),viewable:!!frozen?.projectionHash};
  });
  const chosen=run?.status==='completed'&&['selected','empty'].includes(String(run.metrics.reason))?run.private_evidence.selected_ids??[]:[];
  const participation=g.parentGenerationId?undefined:(g.runtimeSnapshot as {recall_shadow?:{config_version:number}}).recall_shadow;
  let pending:null|{status:string;reason:string;selected:never[]}=null;
  if(!run&&participation){
   const config=await s.config(c.agentId),age=Date.now()-(g.finishedAt??g.createdAt).getTime();
   const reason=age>7*86400000?'expired':config.mode!=='shadow'||config.version!==participation.config_version?'configuration_changed':age>300000?'queue_expired_no_retry':g.status==='completed'?'queued':g.status==='pending'||g.status==='running'?'not_ready':'generation_not_completed';
   pending={status:reason==='queued'?'queued':reason==='not_ready'?'not_ready':reason==='expired'?'expired':'skipped',reason,selected:[]};
  }
  const selected=[];
  for(const id of chosen){const meta=run!.private_evidence.candidates?.find(m=>m.id===id),live=await projection(s.db,c.agentId,id);
   if(meta&&live?.version===meta.version&&live.append_epoch===meta.append_epoch&&live.hash===meta.content_hash)selected.push({id,title:live.title,section:live.section,viewable:true});else selected.push({id,title:'记忆已变更 / 不可查看',viewable:false});
  }
  return{generation_id:g.id,conversation_id:c.id,agent_id:g.agentId,memory:{...view,items:actual},actual_algorithm:snapshot?.retrieval?.algorithm??'classic_keyword',
   shadow:run?{status:run.status,reason:run.metrics.reason??null,vector_status:run.private_evidence.vector_status??null,vector_reason:run.private_evidence.vector_reason??null,selected}:pending};
 });
 app.get(base+'/diagnostics',async(req,reply)=>{
  const {g,c,run,snapshot}=await context(req,reply);
  // Private IDs/ranks only on this authenticated, on-demand route; never in ordinary diagnostics/export.
  return{generation_id:g.id,conversation_id:c.id,agent_id:g.agentId,actual:{algorithm:snapshot?.retrieval?.algorithm??'classic_keyword',status:frozenMemoryView(snapshot,g.systemPromptSnapshot).status,items:(snapshot?.items??[]).filter(i=>i.policy==='RECALL'&&!!snapshot?.renderedReference?.includes(i.content)).map(i=>({id:i.id,version:i.memoryVersion??null,content_hash:i.contentHash,truncated:i.truncated}))},status:run?.status??'not_participating_or_expired',metrics:run?.metrics??null,evidence:run?.private_evidence??null};
 });
 app.get(base+'/:side/:memory_id',async(req,reply)=>{
  const {p,g,c,run,snapshot}=await context(req,reply);
  let meta:CandidateMeta|undefined;
  if(p.side==='shadow'&&run?.status==='completed'&&['selected','empty'].includes(String(run.metrics.reason))&&run.private_evidence.selected_ids?.includes(p.memory_id!))meta=run.private_evidence.candidates?.find(c=>c.id===p.memory_id);
  if(p.side==='actual'){const item=snapshot?.items.find(i=>i.id===p.memory_id&&i.policy==='RECALL');const shown=frozenMemoryView(snapshot,g.systemPromptSnapshot);if(item?.projectionHash&&item.memoryVersion!==undefined&&shown.items.some(i=>'id' in i&&i.id===item.id))meta={id:item.id,version:item.memoryVersion,append_epoch:item.appendEpoch!,content_hash:item.projectionHash};}
  if(!meta)throw new AppError('not_found',{message:'记忆历史版本不可查看'});
  return s.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM managed_memory WHERE id=${meta!.id} AND agent_id=${g.agentId} FOR SHARE`);
   const live=await projection(db,c.agentId,meta!.id);
   if(!live||live.version!==meta!.version||live.append_epoch!==meta!.append_epoch||live.hash!==meta!.content_hash)throw new AppError('version_conflict',{message:'记忆已变更 / 不可查看',userMessage:'记忆已变更 / 不可查看'});
   // Existing authorized memory reader, no replacement with a different revision.
   return{memory:await new ManagedMemoryService(db).get(c.agentId,meta!.id)};
  });
 });
}
