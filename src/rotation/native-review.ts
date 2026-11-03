import {sql} from 'drizzle-orm';
import {AppError} from '../errors/AppError.js';
import {ManagedMemoryService,isImportantMemory} from '../managed-memory/service.js';
import {MEMORY_TOOL_NAMES,validateMemoryArguments} from '../managed-memory/declarations.js';
import {MemoryReviewService,record} from './review.js';
import {socialBase} from './social-review.js';
import type {RotationService} from './service.js';
import type {NormalizedToolCall,NormalizedToolResult} from '../runtime/types.js';

export const NATIVE_MEMORY_TOOLS=new Set(MEMORY_TOOL_NAMES);
export const nativeWrite=(name:string)=>NATIVE_MEMORY_TOOLS.has(name)&&!name.endsWith('_get')&&!name.endsWith('_search');
/** Only the persisted, active, frozen automatic-maintenance capability may redirect writes.
 * Ordinary chat never enters this function. No frontend flag or tool argument grants this capability. */
export async function stageNativeWrite(service:RotationService,call:NormalizedToolCall):Promise<NormalizedToolResult>{
 try{
  const result=await service.db.transaction(async db=>{
   const row=(await db.execute(sql`SELECT g.agent_id,g.runtime_snapshot,t.id AS task_id,t.agent_id AS task_agent FROM tool_call c JOIN generation g ON g.id=c.generation_id JOIN conversation v ON v.id=g.conversation_id JOIN rotation_part_v1 p ON p.generation_id=g.id JOIN rotation_task_v1 t ON t.id=p.task_id AND v.internal_task_id=t.id WHERE c.id=${call.toolCallId} AND c.tool_name=${call.toolName} AND c.status='running' AND g.status IN ('pending','running','streaming') AND t.mode='auto' AND t.status='running' AND NOT t.cancel_requested FOR UPDATE OF t`)).rows[0];
   const snapshot=row?.runtime_snapshot as {maintenance_task_id?:string;tools?:{name:string}[]}|undefined;
   if(!row||row.agent_id!==row.task_agent||snapshot?.maintenance_task_id!==row.task_id||!snapshot?.tools?.some(t=>t.name===call.toolName)||!nativeWrite(call.toolName))throw new AppError('forbidden',{message:'Untrusted maintenance write'});
   const agent=String(row.agent_id),settings=await service.memory.settings(agent);
   if(settings.memory!=='managed'||settings.tools[call.toolName]===false)throw new AppError('forbidden',{message:'记忆工具当前未授权'});
   const args=validateMemoryArguments(call.toolName,call.arguments??{}),memory=new ManagedMemoryService(db);
   if(call.toolName==='memory_create'&&args.related_to&&settings.tools.memory_link===false)throw new AppError('forbidden',{message:'当前助手未授权关联工具'});
   if(['memory_link','memory_split','memory_merge'].includes(call.toolName)||call.toolName==='memory_create'&&args.related_to){
    const operation=call.toolName==='memory_create'?'create_related':call.toolName.slice(7);
    const staged=await new MemoryReviewService(db).stage(String(row.task_id),{kind:'modify',payload:{entity:'memory_relation',operation,request:args}});
    return{...staged,id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
   }
   let kind:'create'|'append'|'modify'|'delete',payload:Record<string,unknown>,target:string|undefined,version:number|undefined;
   if(call.toolName.startsWith('memory_')){
    const action=call.toolName.slice(7);kind=action==='create'?'create':action==='append'?'append':action==='delete'?'delete':'modify';
    const base=action==='create'?null:record(await memory.get(agent,String(args.id)));
    if(base&&(args.expected_version!==base.version||!Number.isSafeInteger(args.expected_version)))throw new AppError('version_conflict',{message:'目标记忆已更新，请重新读取'});
    if(action==='append'&&isImportantMemory(base as never))throw new AppError('validation_error',{message:'固定资料不支持追加记录，请使用 memory_update 编辑完整原文'});
    if(action==='delete'&&isImportantMemory(base as never))throw new AppError('validation_error',{message:'固定资料不可删除'});
    if(action==='update'&&['AI_OPINIONS','USER_OPINIONS'].includes(String(base?.section)))throw new AppError('validation_error',{message:'观点修订请使用 memory_change_opinion'});
    if(action==='change_opinion'&&!['AI_OPINIONS','USER_OPINIONS'].includes(String(base?.section)))throw new AppError('validation_error',{message:'仅观点分类可使用观点修订'});
    if(action==='clear'&&!isImportantMemory(base as never))throw new AppError('validation_error',{message:'清空仅用于固定资料'});
    payload={};for(const k of ['section','title','content','keywords','read_policy','reason','change_kind'])if(args[k]!==undefined)payload[k]=args[k];
    if(action==='update'&&payload.content===undefined)payload.content=base?.content??'';
    if(action==='change_opinion'){if(args.change_kind!=='withdrawal'&&(typeof args.new_content!=='string'||!args.new_content.trim()))throw new AppError('validation_error',{message:'非撤回观点需要新正文'});payload.content=args.new_content;}
    if(action==='clear')payload={content:'',clear_current:true};
    if(action==='create')payload.read_policy??='RECALL';
    target=typeof args.id==='string'?args.id:undefined;version=base?Number(base.version):undefined;
   }else{
    const entity=call.toolName.startsWith('social_person_')?'person':'event';
    const action=call.toolName.split('_').at(-1)!;kind=action==='create'?'create':action==='delete'?'delete':'modify';
    const base=action==='create'?null:await socialBase(db,agent,String(args.id),entity);
    if(base&&args.expected_version!==base.version)throw new AppError('version_conflict',{message:'社交资料已更新，请重新读取'});
    payload={entity};for(const [k,v]of Object.entries(args))if(!['id','expected_version'].includes(k))payload[k==='first_impression'?'content':k]=v;
    if(kind!=='delete'&&payload.content===undefined)payload.content=entity==='person'?String((base?.data as Record<string,unknown>|undefined)?.first_impression??''):String(base?.content??'');
    // Native person creation legitimately allows a name without first-impression text.
    if(entity==='person'&&kind==='create'&&payload.content==='')payload.content='';
    if(entity==='event'&&kind==='create'){
     const id=String(args.person_id);
     const person=(await db.execute(sql`SELECT id FROM social_person_v03 WHERE id=${id} AND agent_id=${agent} AND deleted_at IS NULL`)).rows[0];
     if(!person){const proposal=(await db.execute(sql`SELECT id FROM memory_review_v1 WHERE id=${id} AND agent_id=${agent} AND task_id=${String(row.task_id)} AND kind='create' AND payload->>'entity'='person' AND status IN ('draft','pending')`)).rows[0];if(!proposal)throw new AppError('not_found',{message:'关联人物不存在或未授权'});}
    }
    target=typeof args.id==='string'?args.id:undefined;version=base?Number(base.version):undefined;
   }
   const staged=await new MemoryReviewService(db).stage(String(row.task_id),{kind,payload,target_id:target,target_version:version});
   return{...staged,id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
  });
  return{status:'completed',result};
 }catch(error){return{status:'failed',error:{code:'tool_error',message:error instanceof AppError?error.userMessage??error.message:'后台记忆建议保存失败；正式记忆未修改'}};}
}
