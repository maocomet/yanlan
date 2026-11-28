import {sql} from 'drizzle-orm';
import {AppError} from '../errors/AppError.js';
import {ManagedMemoryService,isImportantMemory,assertActiveMemory} from '../managed-memory/service.js';
import {MEMORY_TOOL_NAMES,validateMemoryArguments} from '../managed-memory/declarations.js';
import {appendToBody,applyPartialEdits,type AppendChange} from '../managed-memory/partial-edit.js';
import {
  getReadBasis,
  hashJson,
  latestMemoryChangeMeta,
  recordReadBasis,
  resolveToolScope,
  sanitizeMemoryForModel,
  sanitizeSocialForModel,
} from '../managed-memory/read-basis.js';
import {computeCcConfigHash} from '../cc-worker/session-coordinator.js';
import {MemoryRelationService} from '../managed-memory/relations.js';
import {MemoryReviewService,record} from './review.js';
import {socialBase} from './social-review.js';
import type {RotationService} from './service.js';
import type {NormalizedToolCall,NormalizedToolResult} from '../runtime/types.js';

export const NATIVE_MEMORY_TOOLS=new Set(MEMORY_TOOL_NAMES);
export const nativeWrite=(name:string)=>NATIVE_MEMORY_TOOLS.has(name)&&!name.endsWith('_get')&&!name.endsWith('_search');

function applyAppendChangesToList(
  baseAppends:Array<{id:string;content:string;created_at?:unknown}>,
  changes:AppendChange[],
){
  let next=baseAppends.map(a=>({...a}));
  for(const ch of changes){
    if(ch.action==='delete')next=next.filter(a=>a.id!==ch.append_id);
    else if(ch.action==='edit')next=next.map(a=>a.id===ch.append_id?{...a,content:ch.after!}:a);
  }
  return next;
}

function projectDraftCard(
  baseCard:Record<string,unknown>,
  draft:{id:string;kind:string;payload:Record<string,unknown>},
):Record<string,unknown>{
  const payload=draft.payload;
  const baseAppends=(Array.isArray(baseCard.appends)?baseCard.appends:[]) as Array<{id:string;content:string;created_at?:unknown}>;
  let appends=baseAppends;
  if(Array.isArray(payload.append_edits))appends=applyAppendChangesToList(appends,payload.append_edits as AppendChange[]);
  if(draft.kind==='append'&&typeof payload.content==='string'){
    appends=[...appends,{id:'draft-append-'+draft.id,content:payload.content,created_at:new Date().toISOString()}];
  }
  return{
    ...baseCard,
    title:payload.title??baseCard.title,
    section:payload.section??baseCard.section,
    keywords:payload.keywords??baseCard.keywords,
    read_policy:payload.read_policy??baseCard.read_policy,
    content:draft.kind==='append'?baseCard.content:(payload.content??baseCard.content),
    appends,
  };
}

/** Only the persisted, active, frozen automatic-maintenance capability may redirect writes.
 * Ordinary chat never enters this function. No frontend flag or tool argument grants this capability. */
export async function stageNativeWrite(service:RotationService,call:NormalizedToolCall):Promise<NormalizedToolResult>{
 try{
  const result=await service.db.transaction(async db=>{
   const row=(await db.execute(sql`SELECT g.id AS generation_id,g.conversation_id,g.agent_id,g.runtime_snapshot,t.id AS task_id,t.agent_id AS task_agent,t.range_snapshot FROM tool_call c JOIN generation g ON g.id=c.generation_id JOIN conversation v ON v.id=g.conversation_id JOIN rotation_part_v1 p ON p.generation_id=g.id JOIN rotation_task_v1 t ON t.id=p.task_id AND v.internal_task_id=t.id WHERE c.id=${call.toolCallId} AND c.tool_name=${call.toolName} AND c.status='running' AND g.status IN ('pending','running','streaming') AND (t.mode='auto' OR (t.mode='manual' AND t.snapshot->>'auto_v1'='true')) AND t.status='running' AND NOT t.cancel_requested FOR UPDATE OF t`)).rows[0];
   const snapshot=row?.runtime_snapshot as {maintenance_task_id?:string;tools?:{name:string}[]}|undefined;
   if(!row||row.agent_id!==row.task_agent||snapshot?.maintenance_task_id!==row.task_id||!snapshot?.tools?.some(t=>t.name===call.toolName)||!nativeWrite(call.toolName))throw new AppError('forbidden',{message:'Untrusted maintenance write'});
   const agent=String(row.agent_id),settings=await service.memory.settings(agent);
   if(settings.memory!=='managed'||settings.tools[call.toolName]===false)throw new AppError('forbidden',{message:'记忆工具当前未授权'});
   const args=validateMemoryArguments(call.toolName,call.arguments??{}),memory=new ManagedMemoryService(db);
   const scope=await resolveToolScope(db,call.toolCallId)??{
     scopeKey:`${agent}:${String(row.conversation_id)}:${String(row.generation_id)}`,
     generationId:String(row.generation_id),
     conversationId:String(row.conversation_id),
     agentId:agent,
     toolCallId:call.toolCallId,
     maintenanceTaskId:String(row.task_id),
   };
   if(call.toolName==='memory_create'&&args.related_to&&settings.tools.memory_link===false)throw new AppError('forbidden',{message:'当前助手未授权关联工具'});
   if(['memory_link','memory_split','memory_merge'].includes(call.toolName)||call.toolName==='memory_create'&&args.related_to){
    const operation=call.toolName==='memory_create'?'create_related':call.toolName.slice(7);
    const hasExplicit=call.toolName==='memory_link'?(args.from_version!==undefined||args.to_version!==undefined):call.toolName==='memory_split'?args.expected_version!==undefined:call.toolName==='memory_merge'?Array.isArray(args.sources)&&(args.sources as Record<string,unknown>[]).some(s=>s.expected_version!==undefined):Array.isArray(args.related_to)&&(args.related_to as Record<string,unknown>[]).some(r=>r.expected_version!==undefined);
    const sources=await new MemoryRelationService(db).inspect(agent,operation,args,db,{allowImplicitVersions:!hasExplicit});
    if(!hasExplicit){
     let anyUnread=false,anyConflict=false;
     for(const r of sources){
      const basis=await getReadBasis(db,scope,'memory',r.id);
      if(!basis||!basis.complete)anyUnread=true;
      else if(basis.read_version!==r.version)anyConflict=true;
     }
     if(anyUnread||anyConflict){
      const cards=[];
      for(const r of sources){
       const card=await memory.toolCardPayload(agent,r.id,db);
       await recordReadBasis(db,scope,'memory',r.id,{version:r.version,appendEpoch:r.append_epoch,contentHash:hashJson({content:r.content,appends:r.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:r.version,append_epoch:r.append_epoch,delivered_up_to:r.content.length},complete:true});
       cards.push(sanitizeMemoryForModel(card));
      }
      return{ok:false,status:anyUnread?'needs_read':'conflict',reason:anyUnread?'提交关联/拆分/合并建议前尚未读取相关记忆，已返回最新卡片，请核对后再提交。':'相关记忆版本已变化，已返回最新卡片，请核对后再提交。',memories:cards,formal_memory_modified:false};
     }
    }
    const staged=await new MemoryReviewService(db).stage(String(row.task_id),{kind:'modify',payload:{entity:'memory_relation',operation,request:args}});
    return{...staged,ok:true,status:'staged',id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
   }
   let kind:'create'|'append'|'modify'|'delete',payload:Record<string,unknown>,target:string|undefined,version:number|undefined;
   if(call.toolName.startsWith('memory_')){
    const action=call.toolName.slice(7);kind=action==='create'?'create':action==='append'?'append':action==='delete'?'delete':'modify';
    const base=action==='create'?null:record(await memory.get(agent,String(args.id),db,false,false,false));
    if(base){
     const baseId=String(base.id),baseVer=Number(base.version);
     assertActiveMemory(base as never);
     const existingDraft=(await db.execute<{id:string;kind:string;target_version:number|null;payload:Record<string,unknown>;version:number}>(sql`SELECT id,kind,target_version,payload,version FROM memory_review_v1 WHERE task_id=${String(row.task_id)} AND agent_id=${agent} AND target_id=${baseId} AND status='draft' AND COALESCE(payload->>'entity','memory')='memory' ORDER BY id DESC LIMIT 1`)).rows[0];
     if(args.no_change===true&&(action==='update'||action==='change_opinion')){
      const card=await memory.toolCardPayload(agent,baseId,db);
      await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String(base.content??'').length},complete:true});
      return{ok:true,status:'skipped',changed:false,id:baseId,reason:typeof args.reason==='string'?args.reason:'',formal_memory_modified:false};
     }
     if(args.expected_version!==undefined){
      if(args.expected_version!==baseVer||!Number.isSafeInteger(args.expected_version))throw new AppError('version_conflict',{message:'目标记忆已更新，请重新读取'});
     }else{
      const basis=await getReadBasis(db,scope,'memory',baseId);
      const card=await memory.toolCardPayload(agent,baseId,db);
      if(!basis||!basis.complete){
       const projected=existingDraft?projectDraftCard(card as Record<string,unknown>,existingDraft):card;
       await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(projected as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String((projected as Record<string,unknown>).content??'').length,...(existingDraft?{draft_id:existingDraft.id}:{})},complete:true});
       return{ok:false,status:'needs_read',reason:'暂存修改建议前尚未读取该记忆最新内容，已为你返回当前卡片，请查看后再决定或传入 no_change:true 放弃。',next_step:'请查看返回的 memory 后重新调用工具，无需填写版本号。',memory:sanitizeMemoryForModel(projected),formal_memory_modified:false};
      }
      if(basis.read_version!==baseVer){
       const meta=await latestMemoryChangeMeta(db,agent,baseId);
       await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(card as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String(base.content??'').length},complete:true});
       return{ok:false,status:'conflict',reason:'目标记忆自读取后已被更新，已返回最新卡片，请核对后再决定或传入 no_change:true 放弃。',...(meta?{changes:meta}:{}),memory:sanitizeMemoryForModel(card),formal_memory_modified:false};
      }
      if(existingDraft&&basis.snapshot?.draft_id!==existingDraft.id){
       const projected=projectDraftCard(card as Record<string,unknown>,existingDraft);
       await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(projected as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String((projected as Record<string,unknown>).content??'').length,draft_id:existingDraft.id},complete:true});
       return{ok:false,status:'conflict',reason:'本轮整理已对该记忆暂存过草稿，已返回包含此前草稿的当前视图，请确认后再修改或传入 no_change:true 放弃。',memory:sanitizeMemoryForModel(projected),formal_memory_modified:false};
      }
     }
     if(action==='delete'&&isImportantMemory(base as never))throw new AppError('validation_error',{message:'固定资料不可删除'});
     if(action==='update'&&['AI_OPINIONS','USER_OPINIONS'].includes(String(base.section)))throw new AppError('validation_error',{message:'观点修订请使用 memory_change_opinion'});
     if(action==='change_opinion'&&!['AI_OPINIONS','USER_OPINIONS'].includes(String(base.section)))throw new AppError('validation_error',{message:'仅观点分类可使用观点修订'});
     if(action==='clear'&&!isImportantMemory(base as never))throw new AppError('validation_error',{message:'清空仅用于固定资料'});

     const card=await memory.toolCardPayload(agent,baseId,db);
     const effective=existingDraft?projectDraftCard(card as Record<string,unknown>,existingDraft):card as Record<string,unknown>;

     if(action==='append'){
      if(typeof args.content!=='string'||!args.content.trim())throw new AppError('validation_error',{message:'补充正文不能为空'});
      if(isImportantMemory(base as never)){
       kind='modify';
       payload={content:appendToBody(String(effective.content??''),args.content)};
      }else{
       payload={content:args.content};
      }
     }else if(action==='update'||action==='change_opinion'){
      payload={};
      for(const k of ['section','title','keywords','read_policy','reason','change_kind'])if(args[k]!==undefined)payload[k]=args[k];
      if(isImportantMemory(base as never)){delete payload.section;delete payload.title;delete payload.keywords;delete payload.read_policy;}
      if(args.edits!==undefined){
       const editRes=applyPartialEdits({body:String(effective.content??''),appends:(Array.isArray(effective.appends)?effective.appends:[]) as Array<{id:string;content:string}>,edits:args.edits as unknown[],allowEmptyBody:action==='change_opinion'&&args.change_kind==='withdrawal'});
       if(!editRes.ok)return{ok:false,status:editRes.status,reason:editRes.message,...(editRes.anchor?{anchor:editRes.anchor}:{}),...(editRes.match_count?{match_count:editRes.match_count}:{}),...(editRes.candidates?{candidates:editRes.candidates}:{}),formal_memory_modified:false};
       const mergedAppends=new Map<string,AppendChange>();
       if(Array.isArray(existingDraft?.payload.append_edits))for(const ch of existingDraft.payload.append_edits as AppendChange[])mergedAppends.set(ch.append_id,ch);
       for(const ch of editRes.appendChanges){
        const prev=mergedAppends.get(ch.append_id);
        mergedAppends.set(ch.append_id,prev?{...ch,before:prev.before}:ch);
       }
       payload.content=editRes.nextBody;
       if(mergedAppends.size>0)payload.append_edits=[...mergedAppends.values()];
      }else if(action==='change_opinion'){
       if(args.change_kind!=='withdrawal'&&(typeof args.new_content!=='string'||!args.new_content.trim()))throw new AppError('validation_error',{message:'非撤回观点需要新正文'});
       payload.content=args.new_content??'';
      }else{
       payload.content=args.content===undefined?String(effective.content??''):args.content;
      }
      const noMetaChange=['section','title','keywords','read_policy'].every(k=>payload[k]===undefined||JSON.stringify(payload[k])===JSON.stringify(effective[k]));
      if(payload.content===effective.content&&!payload.append_edits&&noMetaChange){
       return{ok:true,status:'no_change',changed:false,memory:sanitizeMemoryForModel(effective),formal_memory_modified:false};
      }
     }else if(action==='clear'){
      payload={content:'',clear_current:true};
     }else{
      payload={};
     }

     target=baseId;version=baseVer;
     if(existingDraft&&existingDraft.kind!=='delete'&&kind!=='delete'&&!(kind==='append'&&existingDraft.kind==='modify')){
      const mergedPayload={...existingDraft.payload,...payload};
      if(existingDraft.kind==='modify'&&kind==='modify'){
       const range=record(row.range_snapshot),sourceIds=range.source_ids as string[];
       const digest=computeCcConfigHash([String(row.task_id),'modify',target,version,mergedPayload,sourceIds]);
       await db.execute(sql`UPDATE memory_review_v1 SET payload=${JSON.stringify(mergedPayload)}::jsonb,dedupe_hash=${digest},version=version+1 WHERE id=${existingDraft.id}`);
       const updatedView=projectDraftCard(card as Record<string,unknown>,{id:existingDraft.id,kind:'modify',payload:mergedPayload});
       await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(updatedView as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String(updatedView.content??'').length,draft_id:existingDraft.id},complete:true});
       return{id:existingDraft.id,duplicate:false,merged:true,ok:true,status:'staged',staged:true,pending_review:true,formal_memory_modified:false,memory:sanitizeMemoryForModel(updatedView)};
      }
     }
     const staged=await new MemoryReviewService(db).stage(String(row.task_id),{kind,payload,target_id:target,target_version:version});
     if(staged.id&&kind!=='delete'){
      const updatedView=projectDraftCard(card as Record<string,unknown>,{id:staged.id,kind,payload});
      await recordReadBasis(db,scope,'memory',baseId,{version:baseVer,appendEpoch:Number(base.append_epoch??0),contentHash:hashJson({content:base.content,appends:base.appends??[]}),snapshot:{...(updatedView as Record<string,unknown>),version:baseVer,append_epoch:base.append_epoch,delivered_up_to:String(updatedView.content??'').length,draft_id:staged.id},complete:true});
     }
     return{...staged,ok:true,status:'staged',id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
    }
    payload={};for(const k of ['section','title','content','keywords','read_policy','reason'])if(args[k]!==undefined)payload[k]=args[k];
    payload.read_policy??='RECALL';
    const staged=await new MemoryReviewService(db).stage(String(row.task_id),{kind:'create',payload});
    return{...staged,ok:true,status:'staged',id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
   }else{
    const entity=call.toolName.startsWith('social_person_')?'person':'event';
    const action=call.toolName.split('_').at(-1)!;kind=action==='create'?'create':action==='delete'?'delete':'modify';
    const base=action==='create'?null:await socialBase(db,agent,String(args.id),entity);
    if(base){
     const entityKind=entity==='person'?'social_person':'social_event';
     const baseId=String(args.id),baseVer=Number(base.version);
     if(args.no_change===true&&action==='update'){
      await recordReadBasis(db,scope,entityKind,baseId,{version:baseVer,contentHash:hashJson(base),snapshot:base,complete:true});
      return{ok:true,status:'skipped',changed:false,id:baseId,reason:typeof args.reason==='string'?args.reason:'',formal_memory_modified:false};
     }
     if(args.expected_version!==undefined){
      if(args.expected_version!==baseVer)throw new AppError('version_conflict',{message:'社交资料已更新，请重新读取'});
     }else{
      const basis=await getReadBasis(db,scope,entityKind,baseId);
      if(!basis||!basis.complete){
       await recordReadBasis(db,scope,entityKind,baseId,{version:baseVer,contentHash:hashJson(base),snapshot:base,complete:true});
       return{ok:false,status:'needs_read',reason:'暂存修改建议前尚未读取该社交记录，已返回最新记录，请核对后再提交或传入 no_change:true 放弃。',...(entity==='person'?{person:sanitizeSocialForModel(base)}:{event:sanitizeSocialForModel(base)}),formal_memory_modified:false};
      }
      if(basis.read_version!==baseVer){
       await recordReadBasis(db,scope,entityKind,baseId,{version:baseVer,contentHash:hashJson(base),snapshot:base,complete:true});
       return{ok:false,status:'conflict',reason:'社交资料自读取后已更新，已返回最新记录，请核对后再决定。',...(entity==='person'?{person:sanitizeSocialForModel(base)}:{event:sanitizeSocialForModel(base)}),formal_memory_modified:false};
      }
     }
    }
    payload={entity};for(const [k,v]of Object.entries(args))if(!['id','expected_version','no_change'].includes(k))payload[k==='first_impression'?'content':k]=v;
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
   return{...staged,ok:true,status:'staged',id:staged.id??null,staged:true,pending_review:true,formal_memory_modified:false};
  });
  return{status:'completed',result};
 }catch(error){return{status:'failed',error:{code:'tool_error',message:error instanceof AppError?error.userMessage??error.message:'后台记忆建议保存失败；正式记忆未修改'}};}
}
