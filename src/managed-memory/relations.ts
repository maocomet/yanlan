import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import {AppError} from '../errors/AppError.js';
import {ulid} from '../types/ulid.js';
import {digest} from '../memory-retrieval/projection.js';
import {ManagedMemoryService,isImportantMemory,assertActiveMemory} from './service.js';
import {validateMemoryArguments} from './declarations.js';
import {
  checkToolIdempotency,
  deriveOperationKey,
  getReadBasis,
  hashJson,
  recordReadBasis,
  sanitizeMemoryForModel,
  saveToolIdempotency,
  type TrustedToolScope,
} from './read-basis.js';

export const RELATION_KINDS=['same_topic','continues','revises','split_from'] as const;
export const RELATION_ACTIONS=['link','split','merge'] as const;
type Row=Record<string,unknown>;
const bad=(message:string):never=>{throw new AppError('validation_error',{message,userMessage:message});};
const conflict=():never=>{throw new AppError('version_conflict',{message:'记忆版本已变化，请重新读取',userMessage:'记忆已更新，请重新读取后再操作'});};

function hasExplicitRefVersions(action:string,args:Row):boolean{
  if(action==='link')return args.from_version!==undefined||args.to_version!==undefined||args.relation_version!==undefined;
  if(action==='split')return args.expected_version!==undefined;
  if(action==='merge')return Array.isArray(args.sources)&&(args.sources as Row[]).some(s=>s&&typeof s==='object'&&s.expected_version!==undefined);
  if(action==='create_related')return Array.isArray(args.related_to)&&(args.related_to as Row[]).some(r=>r&&typeof r==='object'&&r.expected_version!==undefined);
  return false;
}

function collectRefs(action:string,args:Row):Array<{id:unknown;expected_version?:unknown}>{
  if(action==='link')return [{id:args.from_id,expected_version:args.from_version},{id:args.to_id,expected_version:args.to_version}];
  if(action==='split')return [{id:args.id,expected_version:args.expected_version}];
  if(action==='merge')return ((args.sources as Array<{id:unknown;expected_version?:unknown}>)??[]);
  return ((args.related_to as Array<{id:unknown;expected_version?:unknown}>)??[]);
}

/** No external calls; actor lock + existing memory CAS/history + immutable relation provenance. */
export class MemoryRelationService{
 constructor(private readonly db:DbClient){}
 async list(agent:string,ids?:string[]){
  await new ManagedMemoryService(this.db).settings(agent);
  return(await this.db.execute(sql`SELECT r.*,a.version AS from_current_version,b.version AS to_current_version,a.title AS from_title,a.section AS from_section,a.lifecycle_state AS from_state,b.title AS to_title,b.section AS to_section,b.lifecycle_state AS to_state
   FROM memory_relation_v2 r JOIN managed_memory a ON a.id=r.from_memory_id AND a.agent_id=r.agent_id JOIN managed_memory b ON b.id=r.to_memory_id AND b.agent_id=r.agent_id
   WHERE r.agent_id=${agent} AND r.removed_at IS NULL AND a.deleted_at IS NULL AND b.deleted_at IS NULL
    AND (${!ids} OR r.from_memory_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids??[])}::jsonb)) OR r.to_memory_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids??[])}::jsonb)))
   ORDER BY r.id DESC LIMIT ${ids?20:500}`)).rows;
 }
 async page(agent:string,after=''){
  await new ManagedMemoryService(this.db).settings(agent);
  if(after&&!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(after))bad('分页位置无效');
  const rows=(await this.db.execute(sql`SELECT r.*,a.version AS from_current_version,b.version AS to_current_version,a.title AS from_title,a.section AS from_section,a.lifecycle_state AS from_state,b.title AS to_title,b.section AS to_section,b.lifecycle_state AS to_state
   FROM memory_relation_v2 r JOIN managed_memory a ON a.id=r.from_memory_id AND a.agent_id=r.agent_id JOIN managed_memory b ON b.id=r.to_memory_id AND b.agent_id=r.agent_id
   WHERE r.agent_id=${agent} AND r.id>${after} AND r.removed_at IS NULL AND a.deleted_at IS NULL AND b.deleted_at IS NULL ORDER BY r.id LIMIT 101`)).rows;
  return {relations:rows.slice(0,100),next_cursor:rows.length>100?String(rows[99]!.id):null};
 }
 /** Also used at proposal staging/approval; never trusts model supplied ownership or base snapshots. */
 async inspect(agent:string,action:string,args:Row,db=this.db,options:{allowImplicitVersions?:boolean}={}){
  const explicit=hasExplicitRefVersions(action,args);
  if(!options.allowImplicitVersions&&action!=='create_related'&&(typeof args.operation_key!=='string'||!args.operation_key.trim()||typeof args.reason!=='string'||!args.reason.trim()))bad('操作标识和原因不能为空');
  if(action!=='create_related'&&action!=='link'&&(typeof args.reason!=='string'||!args.reason.trim()))bad('拆分或合并原因不能为空');
  if(action==='create_related')validateMemoryArguments('memory_create',args);
  else validateMemoryArguments('memory_'+action,args);
  const refs=collectRefs(action,args);
  if(!refs?.length)bad('缺少来源记忆');
  if(new Set(refs.map(r=>r.id)).size!==refs.length)bad('来源记忆不能重复');
  const memory=new ManagedMemoryService(db),rows=[];
  for(const ref of [...refs].sort((a,b)=>String(a.id).localeCompare(String(b.id)))){
   const row=await memory.get(agent,String(ref.id),db,true);
   if(explicit||!options.allowImplicitVersions){
     if(row.version!==ref.expected_version)conflict();
   }
   if(action!=='link'&&isImportantMemory(row))bad('固定资料不可拆分、合并或作为关联新建的改写来源；可单独建立关系');
   assertActiveMemory(row);
   rows.push(await memory.get(agent,row.id,db));
  }
  if(action==='link'&&args.from_id===args.to_id)bad('不能关联自身');
  if(action==='merge'&&new Set(rows.map(r=>r.section)).size!==1)bad('仅可合并同一分类的记忆，避免混合不同观点归属');
  return rows;
 }
 async mutate(agent:string,action:string,raw:unknown,source='tool',scope?:TrustedToolScope|null):Promise<Row>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))bad('参数必须为对象');const args=raw as Row;
  return this.db.transaction(async db=>{
   const actor=(await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} AND status='active' FOR UPDATE`)).rows[0];if(!actor)throw new AppError('not_found',{message:'助手不存在'});
   if(!source.startsWith('user:')){const settings=await new ManagedMemoryService(db).settings(agent);if(settings.memory!=='managed'||settings.tools['memory_'+(action==='create_related'?'create':action)]===false||action==='create_related'&&settings.tools.memory_link===false)throw new AppError('forbidden',{message:'当前助手未授权关联操作'});}
   const explicit=hasExplicitRefVersions(action,args);
   const assistantMode=!source.startsWith('user:')&&!explicit&&!!scope;
   const opKey=deriveOperationKey(scope,args.operation_key);
   const key=String(args.operation_key??opKey??source+':'+digest(args)),requestHash=digest([action,args]);
   if(opKey){
    const priorTool=await checkToolIdempotency(db,agent,opKey,requestHash);
    if(priorTool!==undefined)return priorTool as Row;
   }
   const prior=(await db.execute(sql`SELECT before_state FROM memory_mutation_v03 WHERE agent_id=${agent} AND action='relation_operation' AND before_state->>'operation_key'=${key} LIMIT 1`)).rows[0]?.before_state as Row|undefined;
   if(prior){if(prior.request_hash!==requestHash)bad('操作标识已用于不同请求');return prior.result as Row;}

   if(!explicit&&!scope){
    if(action!=='create_related'||args.expected_version===undefined)bad('缺少可信执行范围或显式版本号');
   }

   const rows=await this.inspect(agent,action,args,db,{allowImplicitVersions:!explicit&&!!scope});
   const memory=new ManagedMemoryService(db);

   // Assistant read-basis verification when explicit versions are omitted.
   if(!explicit&&scope){
    let anyUnread=false,anyConflict=false;
    for(const r of rows){
     const basis=await getReadBasis(db,scope,'memory',r.id);
     if(!basis||!basis.complete)anyUnread=true;
     else if(basis.read_version!==r.version)anyConflict=true;
    }
    if(anyUnread||anyConflict){
     const cards=[];
     for(const r of rows){
      const card=await memory.toolCardPayload(agent,r.id,db);
      await recordReadBasis(db,scope,'memory',r.id,{
       version:r.version,
       appendEpoch:r.append_epoch,
       contentHash:hashJson({content:r.content,appends:r.appends??[]}),
       snapshot:{...(card as Record<string,unknown>),version:r.version,append_epoch:r.append_epoch,delivered_up_to:r.content.length},
       complete:true,
      });
      cards.push(sanitizeMemoryForModel(card));
     }
     return {
      ok:false,
      status:anyUnread?'needs_read':'conflict',
      reason:anyUnread?'执行关联/拆分/合并前尚未读取相关记忆最新内容，已为你返回最新卡片，请确认后再提交。':'相关记忆自读取后已被更新，已为你返回最新卡片，请核对后再提交。',
      next_step:'请查看返回的 memories 后重新调用工具，无需填写版本号。',
      memories:cards,
     };
    }
   }

   const relationIds:string[]=[],created:Row[]=[];
   const connect=async(from:string,to:string,kind:string,fromVersion:number,toVersion:number):Promise<{missing?:boolean}>=>{
    if(kind==='same_topic'&&from>to){[from,to]=[to,from];[fromVersion,toVersion]=[toVersion,fromVersion];}
    const old=(await db.execute(sql`SELECT id,version FROM memory_relation_v2 WHERE agent_id=${agent} AND from_memory_id=${from} AND to_memory_id=${to} AND kind=${kind} AND removed_at IS NULL FOR UPDATE`)).rows[0];
    if(args.remove===true){
     if(!old){
      if(assistantMode)return {missing:true};
      bad('关系不存在');
     }
     if(args.relation_id!==undefined&&String(old!.id)!==String(args.relation_id)){
      if(assistantMode)return {missing:true};
      bad('关系标识不匹配');
     }
     if(args.relation_version!==undefined&&args.relation_version!==old!.version)conflict();
     if(!assistantMode&&explicit&&args.relation_version===undefined)conflict();
     await db.execute(sql`UPDATE memory_relation_v2 SET removed_at=now(),version=version+1 WHERE id=${String(old!.id)}`);
     relationIds.push(String(old!.id));
     return {};
    }
    if(old){relationIds.push(String(old.id));return {};}
    const id=ulid();
    await db.execute(sql`INSERT INTO memory_relation_v2(id,agent_id,from_memory_id,to_memory_id,kind,from_version,to_version,source,reason,group_id,position) VALUES(${id},${agent},${from},${to},${kind},${fromVersion},${toVersion},${source},${String(args.reason??'')},${args.group_id?String(args.group_id):null},${typeof args.position==='number'?args.position:null})`);
    relationIds.push(id);
    return {};
   };

   const inheritedKeywords=[...new Set(rows.flatMap(r=>Array.isArray(r.keywords)?r.keywords.filter((k):k is string=>typeof k==='string'&&!k.startsWith('__yanlan_')):[]))].slice(0,30);
   const make=async(spec:Row,section:string)=>{
    const kws=Array.isArray(spec.keywords)&&spec.keywords.length?spec.keywords:inheritedKeywords;
    const pol=typeof spec.read_policy==='string'?spec.read_policy:rows[0]?.read_policy??'RECALL';
    const next=await memory.mutateInTransaction(db,agent,'create',{section,title:spec.title,content:spec.content,keywords:kws,read_policy:pol},source,undefined) as Row;
    created.push(next);
    return next;
   };

   if(action==='link'){
    const fromRow=rows.find(r=>r.id===String(args.from_id))!;
    const toRow=rows.find(r=>r.id===String(args.to_id))!;
    const linkRes=await connect(fromRow.id,toRow.id,String(args.kind),fromRow.version,toRow.version);
    if(linkRes.missing){
     return {ok:false,status:'no_match',reason:'指定关系不存在或已被移除，未做修改。'};
    }
   }else if(action==='create_related'){
    const next=await make(args,String(args.section));
    for(const ref of args.related_to as Row[]){
     const targetRow=rows.find(r=>r.id===String(ref.id))!;
     await connect(String(next.id),targetRow.id,String(ref.kind),Number(next.version),targetRow.version);
    }
   }else{
    if(action==='split'){
     for(const part of args.parts as Row[]){
      const next=await make(part,rows[0]!.section);
      await connect(String(next.id),rows[0]!.id,'split_from',Number(next.version),rows[0]!.version);
     }
    }else{
     const next=await make(args.result as Row,rows[0]!.section);
     for(const old of rows)await connect(String(next.id),old.id,'continues',Number(next.version),old.version);
    }
    if(args.retain_sources===false)for(const old of rows){
     const changed=(await db.execute(sql`UPDATE managed_memory SET lifecycle_state='superseded',version=version+1,updated_at=now() WHERE id=${old.id} AND agent_id=${agent} AND version=${old.version} RETURNING id`)).rows;if(!changed.length)conflict();
     const after=await memory.get(agent,old.id,db);
     await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agent},${old.id},'supersede',${JSON.stringify({format:2,before:old,after,source,reason:args.reason,related_ids:created.map(n=>n.id)})}::jsonb)`);
    }
   }

   if(scope){
    for(const c of created){
     const card=await memory.toolCardPayload(agent,String(c.id),db);
     await recordReadBasis(db,scope,'memory',String(c.id),{version:Number(c.version),appendEpoch:0,contentHash:hashJson({content:c.content,appends:[]}),snapshot:{...(card as Record<string,unknown>),version:c.version,append_epoch:0,delivered_up_to:String(c.content??'').length},complete:true});
    }
   }

   const result:Row={
    ...(assistantMode?{ok:true,status:'applied'}:{}),
    created:created.map(r=>({id:r.id,title:r.title,...(assistantMode?{}:{version:r.version})})),
    relation_ids:relationIds,
    source_ids:rows.map(r=>r.id),
    superseded:args.retain_sources===false,
    soft_threshold:850,
   };
   await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agent},${rows[0]!.id},'relation_operation',${JSON.stringify({operation_key:key,request_hash:requestHash,result,source,reason:args.reason,format:2,before:rows[0],after:await memory.get(agent,rows[0]!.id,db),sources:rows,action,request:args})}::jsonb)`);
   if(opKey)await saveToolIdempotency(db,agent,opKey,'memory_'+action,requestHash,result);
   return result;
  });
 }
}
