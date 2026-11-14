import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import {AppError} from '../errors/AppError.js';
import {ulid} from '../types/ulid.js';
import {digest} from '../memory-retrieval/projection.js';
import {ManagedMemoryService,isImportantMemory,assertActiveMemory} from './service.js';
import {validateMemoryArguments} from './declarations.js';

export const RELATION_KINDS=['same_topic','continues','revises','split_from'] as const;
export const RELATION_ACTIONS=['link','split','merge'] as const;
type Row=Record<string,unknown>;
const bad=(message:string):never=>{throw new AppError('validation_error',{message,userMessage:message});};
const conflict=():never=>{throw new AppError('version_conflict',{message:'记忆版本已变化，请重新读取',userMessage:'记忆已更新，请重新读取后再操作'});};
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
 async inspect(agent:string,action:string,args:Row,db=this.db){
  if(action!=='create_related'&&(typeof args.operation_key!=='string'||!args.operation_key.trim()||typeof args.reason!=='string'||!args.reason.trim()))bad('操作标识和原因不能为空');
  if(action==='create_related')validateMemoryArguments('memory_create',args);
  else validateMemoryArguments('memory_'+action,args);
  const refs=action==='link'?[{id:args.from_id,expected_version:args.from_version},{id:args.to_id,expected_version:args.to_version}]:action==='split'?[{id:args.id,expected_version:args.expected_version}]:action==='merge'?args.sources as Row[]:args.related_to as Row[];
  if(!refs?.length)bad('缺少来源记忆');
  if(new Set(refs.map(r=>r.id)).size!==refs.length)bad('来源记忆不能重复');
  const memory=new ManagedMemoryService(db),rows=[];
  for(const ref of [...refs].sort((a,b)=>String(a.id).localeCompare(String(b.id)))){
   const row=await memory.get(agent,String(ref.id),db,true);if(row.version!==ref.expected_version)conflict();
   if(action!=='link'&&isImportantMemory(row))bad('固定资料不可拆分、合并或作为关联新建的改写来源；可单独建立关系');
   assertActiveMemory(row);
   rows.push(await memory.get(agent,row.id,db));
  }
  if(action==='link'&&args.from_id===args.to_id)bad('不能关联自身');
  if(action==='merge'&&new Set(rows.map(r=>r.section)).size!==1)bad('仅可合并同一分类的记忆，避免混合不同观点归属');
  return rows;
 }
 async mutate(agent:string,action:string,raw:unknown,source='tool'):Promise<Row>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))bad('参数必须为对象');const args=raw as Row;
  return this.db.transaction(async db=>{
   const actor=(await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} AND status='active' FOR UPDATE`)).rows[0];if(!actor)throw new AppError('not_found',{message:'助手不存在'});
   if(!source.startsWith('user:')){const settings=await new ManagedMemoryService(db).settings(agent);if(settings.memory!=='managed'||settings.tools['memory_'+(action==='create_related'?'create':action)]===false||action==='create_related'&&settings.tools.memory_link===false)throw new AppError('forbidden',{message:'当前助手未授权关联操作'});}
   const key=String(args.operation_key??source+':'+digest(args)),requestHash=digest([action,args]);
   const prior=(await db.execute(sql`SELECT before_state FROM memory_mutation_v03 WHERE agent_id=${agent} AND action='relation_operation' AND before_state->>'operation_key'=${key} LIMIT 1`)).rows[0]?.before_state as Row|undefined;
   if(prior){if(prior.request_hash!==requestHash)bad('操作标识已用于不同请求');return prior.result as Row;}
   const rows=await this.inspect(agent,action,args,db),memory=new ManagedMemoryService(db),relationIds:string[]=[],created:Row[]=[];
   const connect=async(from:string,to:string,kind:string,fromVersion:number,toVersion:number)=>{
    if(kind==='same_topic'&&from>to){[from,to]=[to,from];[fromVersion,toVersion]=[toVersion,fromVersion];}
    const old=(await db.execute(sql`SELECT id,version FROM memory_relation_v2 WHERE agent_id=${agent} AND from_memory_id=${from} AND to_memory_id=${to} AND kind=${kind} AND removed_at IS NULL FOR UPDATE`)).rows[0];
    if(args.remove===true){if(!old)bad('关系不存在');if(args.relation_version!==old!.version)conflict();await db.execute(sql`UPDATE memory_relation_v2 SET removed_at=now(),version=version+1 WHERE id=${String(old!.id)}`);relationIds.push(String(old!.id));return;}
    if(old){relationIds.push(String(old.id));return;}
    const id=ulid();await db.execute(sql`INSERT INTO memory_relation_v2(id,agent_id,from_memory_id,to_memory_id,kind,from_version,to_version,source,reason,group_id,position) VALUES(${id},${agent},${from},${to},${kind},${fromVersion},${toVersion},${source},${String(args.reason??'')},${args.group_id?String(args.group_id):null},${typeof args.position==='number'?args.position:null})`);relationIds.push(id);
   };
   const make=async(spec:Row,section:string)=>{const next=await memory.mutate(agent,'create',{section,title:spec.title,content:spec.content,keywords:spec.keywords,read_policy:spec.read_policy},source) as Row;created.push(next);return next;};
   if(action==='link')await connect(String(args.from_id),String(args.to_id),String(args.kind),Number(args.from_version),Number(args.to_version));
   else if(action==='create_related'){
    const next=await make(args,String(args.section));for(const r of args.related_to as Row[])await connect(String(next.id),String(r.id),String(r.kind),Number(next.version),Number(r.expected_version));
   }else{
    if(action==='split')for(const part of args.parts as Row[]){const next=await make(part,rows[0]!.section);await connect(String(next.id),rows[0]!.id,'split_from',Number(next.version),rows[0]!.version);}
    else{const next=await make(args.result as Row,rows[0]!.section);for(const old of rows)await connect(String(next.id),old.id,'continues',Number(next.version),old.version);}
    if(args.retain_sources===false)for(const old of rows){
     const changed=(await db.execute(sql`UPDATE managed_memory SET lifecycle_state='superseded',version=version+1,updated_at=now() WHERE id=${old.id} AND agent_id=${agent} AND version=${old.version} RETURNING id`)).rows;if(!changed.length)conflict();
     const after=await memory.get(agent,old.id,db);await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agent},${old.id},'supersede',${JSON.stringify({format:2,before:old,after,source,reason:args.reason,related_ids:created.map(n=>n.id)})}::jsonb)`);
    }
   }
   const result={created:created.map(r=>({id:r.id,title:r.title,version:r.version})),relation_ids:relationIds,source_ids:rows.map(r=>r.id),superseded:args.retain_sources===false,soft_threshold:850};
   await db.execute(sql`INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES(${ulid()},${agent},${rows[0]!.id},'relation_operation',${JSON.stringify({operation_key:key,request_hash:requestHash,result,source,reason:args.reason,format:2,before:rows[0],after:await memory.get(agent,rows[0]!.id,db),sources:rows,action,request:args})}::jsonb)`);
   return result;
  });
 }
}
