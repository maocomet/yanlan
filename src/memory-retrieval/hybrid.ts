import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import type {GenerationCreateInput} from '../chat/types.js';
import type {MemoryRecallRequest} from '../memory-recall/types.js';
import {ContextAssembler} from '../context/assembler.js';
import {TriggerSelector} from '../context/trigger-selector.js';
import {HistoryBuilder} from '../context/history.js';
import {AgentProfileRepository,ConversationRepository,GenerationRepository,GenerationMessageLinkRepository,MessageRepository,RuntimeConfigRepository,ProviderModelRepository} from '../repository/index.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {resolveContextBudget} from '../context/budget.js';
import {digest,fuse,projection} from './projection.js';
import {EmbeddingError} from './embedding.js';
import {MemoryRetrievalService} from './service.js';

interface QuerySource {id:string;content:string;revision:number;role:string}
interface QueryPlan {agentId:string;triggers:string[];sources:QuerySource[];query:string;historyKey:string}
interface EditQuery {messageId:string;originalContent:string;content:string}
interface VectorCandidate {memory_id:string;memory_version:number;append_epoch:number;content_hash:string;distance:number}
export interface HybridPrefetch {plan?:QueryPlan;configVersion?:number;fingerprint?:string;vectors:VectorCandidate[];reason:string;elapsedMs:number;inputTokens?:number|null}

/** Exact full metadata evidence using ordered scalar JSON records instead of materializing a JSONB array.
 * Keep old-turn edits/selections observable; no probabilistic sampling, cache or new revision table. */
export function hybridHistoryEvidenceQuery(id:string){
 return sql`SELECT c.agent_id,c.current_epoch_id,c.last_message_at,r.updated_at AS runtime_updated,
 (SELECT md5(coalesce(string_agg(json_build_array(g.id,g.status,g.finished_at)::text,chr(10) ORDER BY g.id),'')) FROM generation g WHERE g.conversation_id=c.id) AS generations,
 (SELECT md5(coalesce(string_agg(json_build_array(s.message_id,s.generation_id,s.version)::text,chr(10) ORDER BY s.message_id),'')) FROM chat_turn_selection s JOIN message m ON m.id=s.message_id WHERE m.conversation_id=c.id) AS selection
 FROM conversation c JOIN runtime_config r ON r.agent_id=c.agent_id WHERE c.id=${id} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL`;
}
async function historyKey(db:DbClient,id:string){
 const row=(await db.execute(hybridHistoryEvidenceQuery(id))).rows[0];
 return row?digest(row):undefined;
}
async function sourceVersions(db:DbClient,ids:string[]){return(await db.execute<{message_id:string;revision:number}>(sql`SELECT message_id,max(revision_seq)::integer AS revision FROM message_revision WHERE message_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) GROUP BY message_id`)).rows;}
async function revalidate(db:DbClient,conversationId:string,plan:QueryPlan,ids?:string[],edit?:EditQuery){
 if(await historyKey(db,conversationId)!==plan.historyKey)return false;
 const messages=new MessageRepository(db),triggers=await new TriggerSelector({messages}).select(conversationId,ids);
 if(digest(triggers.map(t=>t.id))!==digest(plan.triggers))return false;
 const rows=await messages.listByIds(plan.sources.map(s=>s.id)),versions=await sourceVersions(db,plan.sources.map(s=>s.id));
 return plan.sources.every(s=>{const r=rows.find(r=>r.id===s.id);if(!r||r.conversationId!==conversationId||r.deletedAt||r.hidden||r.sourceEvent!==null)return false;
  if(edit?.messageId===r.id&&r.content!==edit.originalContent)return false;
  const changed=edit?.messageId===r.id&&edit.content!==r.content;
  return s.content===(changed?edit.content:r.content)&&s.revision===(versions.find(v=>v.message_id===s.id)?.revision??0)+(changed?1:0);
 });
}

/** Reads the SAME selected history/Epoch implementation, without loading attachment bodies or tool results into the query. */
async function queryPlan(db:DbClient,conversationId:string,ids?:string[],edit?:EditQuery):Promise<QueryPlan|undefined>{
 const conversation=await new ConversationRepository(db).findById(conversationId);
 if(!conversation||conversation.deletedAt||conversation.internalTaskId)return;
 const key=await historyKey(db,conversationId);if(!key)return;
 const config=await new RuntimeConfigRepository(db).findByAgent(conversation.agentId);if(!config)return;
 const metadata=config.providerConnectionId?await new ProviderModelRepository(db).findByConnectionAndModel(config.providerConnectionId,config.model):undefined;
 const budget=resolveContextBudget({runtimeType:config.runtimeType,model:config.model,contextLength:metadata?.contextLength,params:config.params as Record<string,unknown>??{},capabilities:config.capabilities as Record<string,unknown>??{},tools:[]});
 const messages=new MessageRepository(db);
 const assembler=new ContextAssembler({client:db,agentProfile:new AgentProfileRepository(db),triggerSelector:new TriggerSelector({messages}),historyBuilder:new HistoryBuilder({client:db,generations:{listCompletedByConversation:(id,triggers)=>new GenerationRepository(db).listCompletedByConversation(id,triggers,4)},links:new GenerationMessageLinkRepository(db)})});
 const assembled=await assembler.assemble({agentId:conversation.agentId,conversationId,triggerMessageIds:ids,tokenBudget:budget.inputTokens,excludeTriggerRounds:config.runtimeType!=='external',retainInterruptedTriggerHistory:!edit,unsupportedAttachments:'placeholder'});
 if(!assembled.triggerMessageIds.length)return;
 const historical=assembled.messages.filter(m=>!m.isTrigger&&['user','assistant'].includes(m.role)).slice(-4);
 const wanted=[...historical,...assembled.messages.filter(m=>m.isTrigger)];
 const rows=await messages.listByIds(wanted.map(m=>m.messageId));
 const versions=await sourceVersions(db,rows.map(r=>r.id));
 if(edit&&rows.find(r=>r.id===edit.messageId)?.content!==edit.originalContent)return;
 const sources=wanted.flatMap(m=>{
  const row=rows.find(r=>r.id===m.messageId);
  // Only human chat prose, never wrappers, summaries, control events, attachments, reasoning or tool output.
  if(!row||row.hidden||row.deletedAt||row.sourceEvent!==null||row.conversationId!==conversationId||!['user','assistant'].includes(row.role))return [];
  if(!m.isTrigger&&m.content!==row.content&&!m.content.startsWith(row.content+'\n'))return [];
  const changed=edit?.messageId===row.id&&edit.content!==row.content;
  return [{id:row.id,content:changed?edit.content:row.content,revision:(versions.find(v=>v.message_id===row.id)?.revision??0)+(changed?1:0),role:row.role}];
 });
 if(!assembled.triggerMessageIds.every(id=>sources.some(s=>s.id===id)))return;
 const query=Array.from(sources.map(s=>s.role+': '+s.content).join('\n')).slice(-2000).join('');
 if(!query.trim())return;
 return{agentId:conversation.agentId,triggers:assembled.triggerMessageIds,sources,query,historyKey:key};
}

/** Network only in prepare(), BEFORE generation/conversation/agent transaction locks. */
export class HybridRecallService{
 constructor(private readonly service:MemoryRetrievalService,private readonly observe?:(agent:string,generationId:string,keyword:string[],vector:string[])=>void){}
 async prepare(input:GenerationCreateInput,edit?:EditQuery):Promise<HybridPrefetch|undefined>{
  if(input.wakeup||input.reading)return;
  const db=this.service.db;
  try{
   const conversation=await new ConversationRepository(db).findById(input.conversationId);if(!conversation||conversation.internalTaskId)return;
   const config=await this.service.config(conversation.agentId);if(config.mode!=='active'||await new GenerationRepository(db).findActiveByConversation(input.conversationId))return;
   const start=Date.now(),controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
   let result:HybridPrefetch={vectors:[],reason:'preflight_unavailable',elapsedMs:0,configVersion:config.version};
   const run=async()=>{
    const plan=await queryPlan(db,input.conversationId,input.triggerMessageIds,edit);result={...result,plan};if(!plan)return result;
    const allowed=await this.service.permitted(plan.agentId,'query');if(!allowed)return{...result,reason:'query_not_authorized'};
    result={...result,fingerprint:allowed.r.fingerprint};
    if(!await this.service.vectorAvailable())return{...result,reason:'vector_unavailable'};
    const out=await this.service.request(plan.agentId,'query',plan.query,controller.signal,{version:config.version,fingerprint:allowed.r.fingerprint},async()=>{
     // No source plaintext leaves after an already-observable edit/delete/Epoch change.
     if(controller.signal.aborted||!await revalidate(db,input.conversationId,plan,input.triggerMessageIds,edit))throw new EmbeddingError('query_plan_changed');
    });
    if(controller.signal.aborted)throw new EmbeddingError('embedding_timeout');
    const rows=(await db.execute<VectorCandidate&Record<string,unknown>>(sql`SELECT i.memory_id,i.memory_version,i.append_epoch,i.content_hash,(v.embedding <=> ${JSON.stringify(out.vector)}::public.vector) AS distance FROM memory_embedding_index_v2 i JOIN public.memory_embedding_value_v2 v USING(agent_id,memory_id) JOIN managed_memory m ON m.id=i.memory_id AND m.agent_id=i.agent_id WHERE i.agent_id=${plan.agentId} AND i.fingerprint=${out.fingerprint} AND v.fingerprint=i.fingerprint AND i.dimensions=${out.vector.length} AND i.state='ready' AND m.version=i.memory_version AND m.append_epoch=i.append_epoch AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND m.read_policy='RECALL' ORDER BY distance,i.memory_id LIMIT 20`)).rows;
    return{...result,vectors:rows.filter(r=>Number.isFinite(Number(r.distance))&&Number(r.distance)<=.35),reason:'hybrid',inputTokens:out.tokens};
   };
   try{
    const pending=run(); // Promise.race observes late failures; aborted/unknown requests are never retried.
    const deadline=new Promise<HybridPrefetch>(resolve=>{timer=setTimeout(()=>{controller.abort();resolve({...result,vectors:[],reason:'embedding_timeout'});},800);});
    return{...await Promise.race([pending,deadline]),elapsedMs:Date.now()-start};
   }catch(e){return{...result,vectors:[],reason:e instanceof EmbeddingError?e.code:'retrieval_unavailable',elapsedMs:Date.now()-start};}
   finally{if(timer)clearTimeout(timer);}
  }catch{return undefined;}
 }
 /** Local revalidation only. Never fetches or decrypts a key under generation locks. */
 async recall(req:MemoryRecallRequest,prefetch:HybridPrefetch|undefined,db:DbClient,triggerIds:string[],effectiveIds:string[]){
  const managed=new ManagedMemoryService(db),config=await this.service.config(req.agentId,db);
  if(config.mode!=='active')return managed.recall(req);
  const current=prefetch?.plan;
  const unchanged=current&&await revalidate(db,req.conversationId,current,triggerIds);
  let reason=prefetch?.reason??'preflight_unavailable';const valid:VectorCandidate[]=[];
  const allowed=await this.service.permitted(req.agentId,'query',db);
  if(!current){reason=prefetch?.reason??'preflight_unavailable';}
  else if(!unchanged||current.agentId!==req.agentId||current.sources.some(s=>!effectiveIds.includes(s.id))){reason='query_plan_changed';}
  else if(!allowed){reason='query_not_authorized';}
  else if(allowed.c.version!==prefetch?.configVersion||allowed.r.fingerprint!==prefetch?.fingerprint){reason='configuration_changed';}
  else if(reason==='hybrid'){
   for(const candidate of prefetch?.vectors??[]){
    await db.execute(sql`SELECT id FROM managed_memory WHERE id=${candidate.memory_id} AND agent_id=${req.agentId} FOR UPDATE`);
    await db.execute(sql`SELECT id FROM memory_append_v03 WHERE memory_id=${candidate.memory_id} FOR SHARE`);
    const p=await projection(db,req.agentId,candidate.memory_id);if(p?.version===candidate.memory_version&&p.append_epoch===candidate.append_epoch&&p.hash===candidate.content_hash)valid.push(candidate);}
  }
  const snapshot=await managed.recall(req,{query:unchanged?current!.query:req.triggerText,vectorIds:valid.map(c=>c.memory_id)});
  const always=snapshot.items.filter(i=>i.policy==='ALWAYS'),recall=snapshot.items.filter(i=>i.policy==='RECALL');
  const keyword=recall.filter(i=>i.matchedKeyword).map(i=>i.id),vectors=valid.map(i=>i.memory_id);
  const ids=fuse(keyword,vectors,20);snapshot.items=[...always,...ids.flatMap(id=>{const item=recall.find(i=>i.id===id);return item?[item]:[];})];
  snapshot.retrieval={algorithm:'hybrid-v1',mode:'active',reason,keywordCount:keyword.length,vectorCount:vectors.length,candidateCount:ids.length,elapsedMs:prefetch?.elapsedMs??0,inputTokens:prefetch?.inputTokens??null};
  if(req.generationId)try{this.observe?.(req.agentId,req.generationId,keyword,vectors);}catch{/* Observation can never fail a chat transaction. */}
  return snapshot;
 }
}
