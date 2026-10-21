import type {FastifyInstance} from 'fastify';
import type {Database} from '../db/db.js';
import {ConversationRepository,GenerationRepository} from '../repository/index.js';
import {requireSession} from '../routes/session-guard.js';
import {AppError} from '../errors/AppError.js';
import type {ManagedMemoryService} from './service.js';
import type {MemoryRecallSnapshot} from '../memory-recall/types.js';

/** Only frozen bytes are read here. Never consult current memories or rerun recall. */
export function frozenMemoryView(raw:unknown,systemPrompt:string) {
 if(!raw||typeof raw!=='object')return {status:'unavailable',reason:'历史生成没有保存记忆快照',items:[]};
 const snapshot=raw as MemoryRecallSnapshot;
 if(snapshot.schemaVersion!==1||!Array.isArray(snapshot.items))return {status:'incompatible',reason:'历史快照格式暂不支持',items:[]};
 if(snapshot.mode==='off'||snapshot.status==='disabled')return {status:'disabled',items:[]};
 if(!['completed','empty'].includes(snapshot.status))return {status:'unavailable',reason:'该轮未获得可用的记忆快照',items:[]};
 if(snapshot.toolName!=='managed_memory')return {status:'incompatible',reason:'历史外接记忆格式暂不支持',items:[]};
 const always=new Set<string>();
 const prompt=snapshot.promptSections?.always;
 if(prompt&&systemPrompt.endsWith(prompt)){
  try{const start=prompt.indexOf('\n[');const entries=JSON.parse(prompt.slice(start+1)) as Array<{id:string}>;for(const entry of entries)always.add(entry.id);}catch{/* Old malformed prompt cannot justify a policy claim. */}
 }
 const reference=snapshot.renderedReference;
 const items=snapshot.items.filter(item=>typeof item.content==='string').flatMap(item=>{
  const policy=item.policy??(always.has(item.id)?'ALWAYS':snapshot.promptSections?.recall?.includes('='+item.id+']')?'RECALL':null);
  if(!policy)return [];
  if(policy==='ALWAYS'&&(!prompt||!systemPrompt.endsWith(prompt)))return [];
  // Truncation can cut an individual item or omit the whole RECALL reference.
  // In that case show only the exact frozen reference below, not its unsubmitted tail.
  if(policy==='RECALL'&&(!reference||snapshot.contextTruncated||!reference.includes(item.content)))return [];
  return [{id:item.id,policy,title:item.title??null,section:item.section??null,content:item.content,
    matched_keyword:item.matchedKeyword??null,person_id:item.personId??null,event_id:item.eventId??null,
    memory_version:item.memoryVersion??null,truncated:item.truncated}];
 });
 return {status:items.length||reference?'available':'empty',items,truncated:snapshot.truncated||snapshot.contextTruncated,
  context_truncated:snapshot.contextTruncated,partial_reference:snapshot.contextTruncated?reference??null:null,
  frozen_at:snapshot.completedAt,legacy_metadata:items.some(item=>!item.policy||!item.section)};
}
export function registerMemorySnapshotRoute(app:FastifyInstance,deps:{db:Database;service:ManagedMemoryService}) {
 app.get('/api/v1/conversations/:conversation_id/generations/:generation_id/memory-snapshot',async(req,reply)=>{
  const session=requireSession(req);await deps.service.authorizeUser(session.userId);
  reply.header('cache-control','private, no-store').header('pragma','no-cache').header('vary','Cookie');
  const p=req.params as {conversation_id:string;generation_id:string};
  const conversation=await new ConversationRepository(deps.db).findById(p.conversation_id);
  const generation=await new GenerationRepository(deps.db).findById(p.generation_id);
  if(!conversation||conversation.deletedAt||!generation||generation.conversationId!==conversation.id||generation.agentId!==conversation.agentId)
    throw new AppError('not_found',{message:'该轮记忆快照不可读取'});
  const snapshot=generation.runtimeSnapshot as {memory_recall?:unknown};
  return {generation_id:generation.id,conversation_id:conversation.id,agent_id:conversation.agentId,generation_status:generation.status,
    memory:frozenMemoryView(snapshot.memory_recall,generation.systemPromptSnapshot)};
 });
}
