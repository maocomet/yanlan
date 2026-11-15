import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import type {GenerationCreateInput} from '../chat/types.js';
import type {MemoryRecallRequest} from '../memory-recall/types.js';
import {buildRecallMemoryPrompt} from '../managed-memory/prompts.js';
import {projection} from './projection.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import type {MemoryRetrievalService} from './service.js';
export interface HybridPrefetch { reason:string; vectors:never[]; elapsedMs:number }
/** Exact full metadata evidence using ordered scalar JSON records instead of materializing a JSONB array.
 * Keep old-turn edits/selections observable; no probabilistic sampling, cache or new revision table. */
export function hybridHistoryEvidenceQuery(id:string){
 return sql`SELECT c.agent_id,c.current_epoch_id,c.last_message_at,r.updated_at AS runtime_updated,
 (SELECT md5(coalesce(string_agg(json_build_array(g.id,g.status,g.finished_at)::text,chr(10) ORDER BY g.id),'')) FROM generation g WHERE g.conversation_id=c.id) AS generations,
 (SELECT md5(coalesce(string_agg(json_build_array(s.message_id,s.generation_id,s.version)::text,chr(10) ORDER BY s.message_id),'')) FROM chat_turn_selection s JOIN message m ON m.id=s.message_id WHERE m.conversation_id=c.id) AS selection
 FROM conversation c JOIN runtime_config r ON r.agent_id=c.agent_id WHERE c.id=${id} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL`;
}
/** Classic recall remains unchanged. Active V1 freezes ALWAYS here, then finalizes
 * private recall asynchronously before Lifecycle dispatch, outside the create transaction. */
export class HybridRecallService {
 constructor(private readonly service:MemoryRetrievalService,private readonly observe?:(agent:string,generationId:string,keyword:string[],vector:string[])=>void){}
 async prepare(_input:GenerationCreateInput,_edit?:unknown):Promise<HybridPrefetch|undefined>{void _input;void _edit;return undefined;}
 async recall(req:MemoryRecallRequest,_prefetch:HybridPrefetch|undefined,db:DbClient,_triggerIds:string[],_effectiveIds:string[]){
  void _triggerIds;void _effectiveIds;
  const snapshot=await new ManagedMemoryService(db).recall(req);
  if((await this.service.config(req.agentId,db)).mode==='active'&&snapshot.mode!=='off'){snapshot.items=snapshot.items.filter(i=>i.policy!=='RECALL');snapshot.promptSections={always:snapshot.promptSections?.always??'',recall:buildRecallMemoryPrompt([])};snapshot.retrieval={algorithm:'recall-v1',mode:'active',reason:'review_pending',keywordCount:0,vectorCount:0,candidateCount:0,elapsedMs:0};}
  for(const item of snapshot.items.filter(i=>i.policy==='RECALL')){const p=await projection(db,req.agentId,item.id);if(p&&p.version===item.memoryVersion){item.projectionHash=p.hash;item.appendEpoch=p.append_epoch;}}
  if(req.generationId)try{this.observe?.(req.agentId,req.generationId,snapshot.items.filter(i=>i.policy==='RECALL').map(i=>i.id),[]);}catch{/* Chat is authoritative. */}
  return snapshot;
 }
}
