import{MemoryRelationService}from'../managed-memory/relations.js';
import{validateMemoryArguments}from'../managed-memory/declarations.js';
import{socialEntity,validateSocial,socialBase,socialBody,socialPreview,applySocial}from'./social-review.js';
import{sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import{ManagedMemoryService,isImportantMemory,assertActiveMemory,SECTIONS}from'../managed-memory/service.js';
import{AppError}from'../errors/AppError.js';
import{ulid}from'../types/ulid.js';
import{computeCcConfigHash}from'../cc-worker/session-coordinator.js';
export type ProposalKind='create'|'append'|'modify'|'delete';
export interface ReviewRow extends Record<string,unknown>{id:string;agent_id:string;conversation_id:string;task_id:string;kind:ProposalKind;target_id:string|null;target_version:number|null;base_snapshot:Record<string,unknown>|null;payload:Record<string,unknown>;source_ids:string[];status:string;version:number}
const fail=(message:string):never=>{throw new AppError('validation_error',{message,userMessage:message});};
export function record(v:unknown):Record<string,unknown>{if(!v||typeof v!=='object'||Array.isArray(v))return fail('参数必须为对象');return v as Record<string,unknown>;}
export function boundedText(v:unknown,max=20000):string{if(typeof v!=='string'||!v.trim()||v.length>max)return fail('文字为空或超过长度限制');return v.trim();}
export class MemoryReviewService{
 constructor(private db:DbClient){}
 async list(agent:string,before?:string,limit=40,kind?:string){
  if(!Number.isInteger(limit)||limit<1||limit>80)fail('分页大小必须为 1–80');
  const rows=(await this.db.execute(sql`SELECT p.*,a.name AS agent_name,t.mode,t.target_day,t.created_at AS task_created_at,t.snapshot->>'conversation_title' AS conversation_title FROM memory_review_v1 p JOIN rotation_task_v1 t ON t.id=p.task_id JOIN ai_actor a ON a.id=p.agent_id WHERE p.agent_id=${agent} AND p.status='pending' AND (${!before} OR p.id<${before??''}) AND (${!kind} OR p.kind=${kind??''}) ORDER BY p.id DESC LIMIT ${limit+1}`)).rows;
  const count=(await this.db.execute(sql`SELECT count(*)::int AS n FROM memory_review_v1 WHERE agent_id=${agent} AND status='pending'`)).rows[0]?.n;
  return{proposals:rows.slice(0,limit).map(p=>this.view(p as ReviewRow)),pending_count:Number(count??0),next_cursor:rows.length>limit?rows[limit-1]?.id:null};
 }
 view(p:ReviewRow){if(p.payload.entity==='memory_relation'){
 const req=record(p.payload.request),sources=(p.base_snapshot?.sources??[]) as Record<string,unknown>[];
 const describe=(m:Record<string,unknown>)=>String(m.title??'')+'\n'+String(m.content??'')+'\n'+(Array.isArray(m.appends)?m.appends.map(a=>String(record(a).content??'')).join('\n'):'');
 const op=String(p.payload.operation);const proposed=op==='split'?(req.parts as Record<string,unknown>[]).map(describe).join('\n\n'):op==='merge'?describe(record(req.result)):op==='create_related'?describe(req):'关系：'+String(req.kind)+(req.remove?'（移除）':'');
 return{...p,original_preview:sources.map(describe).join('\n\n'),result_preview:proposed+'\n'+(req.retain_sources===false?'原记忆保留历史，标记为被取代。':'原记忆保留。')+'\n原因：'+String(req.reason??'')};
 }if(socialEntity(p.payload))return{...p,original_preview:socialBody(p.base_snapshot),result_preview:socialPreview(p)};const old=p.base_snapshot;
 const appends=(Array.isArray(old?.appends)?old.appends:[]) as Array<{id?:unknown;content?:unknown}>;
 const appendEdits=Array.isArray(p.payload.append_edits)?p.payload.append_edits as Array<{append_id:string;action:string;after?:string}>:[];
 const editedAppends=appends.flatMap(a=>{
  const ch=appendEdits.find(e=>e.append_id===a.id);
  if(ch?.action==='delete')return [];
  if(ch?.action==='edit')return [String(ch.after??'')];
  return [String(a.content??'')];
 });
 const body=old?[String(old.content??''),...appends.map(a=>String(record(a).content??''))].filter(Boolean).join('\n'):'';
 return{...p,original_preview:body,result_preview:p.payload.clear_current?'（清空当前正文与有效追加，保留资料卡及完整历史）':p.kind==='delete'?'（建议删除此普通记忆）':p.kind==='append'?[body,String(p.payload.content??'')].filter(Boolean).join('\n'):[String(p.payload.content??''),...(p.payload.change_kind==='withdrawal'?[]:editedAppends)].filter(Boolean).join('\n')};}
 async get(agent:string,id:string,client=this.db):Promise<ReviewRow>{const p=(await client.execute<ReviewRow>(sql`SELECT * FROM memory_review_v1 WHERE id=${id} AND agent_id=${agent} AND status<>'draft'`)).rows[0];if(!p)throw new AppError('not_found',{message:'审核提案不存在'});return p;}
 private validate(kind:ProposalKind,p:Record<string,unknown>){
  if(!['create','append','modify','delete'].includes(kind))fail('提案类型非法');
  if(p.entity==='memory_relation'){if(Object.keys(p).some(k=>!['entity','operation','request'].includes(k)))fail('关联提案字段非法');const op=String(p.operation);if(!['link','split','merge','create_related'].includes(op))fail('关联操作非法');validateMemoryArguments(op==='create_related'?'memory_create':'memory_'+op,p.request);return;}
  if(validateSocial(kind,p))return;
  const keys=['entity','content','title','section','keywords','read_policy','reason','change_kind','clear_current','append_edits'];if(Object.keys(p).some(k=>!keys.includes(k)))fail('提案包含未知字段');
  if(p.clear_current!==undefined&&p.clear_current!==true)fail('清空标记非法');
  if(kind!=='delete'&&!p.clear_current&&!(kind==='modify'&&p.content===''))boundedText(p.content);
  if(p.title!==undefined)boundedText(p.title,200);
  if(p.reason!==undefined)boundedText(p.reason,2000);
  if(p.keywords!==undefined&&(!Array.isArray(p.keywords)||p.keywords.length>30||p.keywords.some(k=>typeof k!=='string'||!k.trim()||k.length>100||k.startsWith('__yanlan_'))))fail('记忆关键词非法');
  if(p.read_policy!==undefined&&!['ALWAYS','RECALL','MANUAL'].includes(String(p.read_policy)))fail('读取规则非法');
  if(p.append_edits!==undefined&&(!Array.isArray(p.append_edits)||p.append_edits.some(e=>!e||typeof e!=='object'||!['edit','delete'].includes(String((e as Record<string,unknown>).action))||typeof (e as Record<string,unknown>).append_id!=='string')))fail('追加修改字段非法');
  if(kind==='create'){
   boundedText(p.title,200);if(!SECTIONS.includes(p.section as typeof SECTIONS[number])||['AI_PROFILE','USER_PROFILE','ANNIVERSARIES'].includes(String(p.section)))fail('不能重复创建固定资料');
   if((p.read_policy??'RECALL')==='RECALL'&&(!Array.isArray(p.keywords)||!p.keywords.length))fail('条件召回记忆需要关键词');
  }
 }
 async stage(taskId:string,raw:unknown):Promise<{id?:string;duplicate:boolean}>{
  const o=record(raw),kind=String(o.kind)as ProposalKind,payload=record(o.payload);this.validate(kind,payload);
  return this.db.transaction(async db=>{
   const t=(await db.execute(sql`SELECT * FROM rotation_task_v1 WHERE id=${taskId} AND status='running' AND NOT cancel_requested FOR UPDATE`)).rows[0];if(!t)throw new AppError('invalid_state',{message:'整理任务已结束或取消'});
   const isAutoV1=t.mode==='auto'||(t.snapshot as Record<string,unknown>|null)?.auto_v1===true;
   const range=record(t.range_snapshot),sourceIds=isAutoV1?range.source_ids:o.source_ids;
   if(!Array.isArray(sourceIds)||!sourceIds.length||sourceIds.length>(isAutoV1?100000:50)||sourceIds.some(id=>typeof id!=='string'||!(range.source_ids as string[]).includes(id)))fail('必须引用当前冻结范围内的真实消息');
   const sources=[...new Set(sourceIds as string[])].sort();const memory=new ManagedMemoryService(db);
   let base:Record<string,unknown>|null=null,target:string|null=null,version:number|null=null;
   if(payload.entity==='memory_relation'){const sources=await new MemoryRelationService(db).inspect(String(t.agent_id),String(payload.operation),record(payload.request),db,{allowImplicitVersions:true});base={section:sources[0]!.section,sources};target=sources[0]!.id;version=sources[0]!.version;}else if(kind!=='create'){
    target=boundedText(o.target_id,100);base={...await (socialEntity(payload)?socialBase(db,String(t.agent_id),target,socialEntity(payload)!):memory.get(String(t.agent_id),target))};version=Number(base.version);
    if(o.target_version!==version)throw new AppError('version_conflict',{message:'目标记忆已更新，请重新读取'});
    if(!socialEntity(payload))assertActiveMemory(base as never);
    if(payload.clear_current&&!isImportantMemory(base as never))fail('只有固定资料可清空');
    if(kind==='delete'&&isImportantMemory(base as never))fail('固定资料不能提交删除建议');
    if(kind==='append'&&!socialEntity(payload)&&isImportantMemory(base as never))fail('固定资料不支持追加记录，请提交修改完整原文的建议');
    delete base.revisions;
   }
   // Repeated day/manual coverage must not reproduce already formalized identical facts.
   if(kind==='create'&&!socialEntity(payload)&&payload.entity!=='memory_relation'){
    const exists=(await db.execute(sql`SELECT id FROM managed_memory WHERE agent_id=${String(t.agent_id)} AND deleted_at IS NULL AND section=${String(payload.section)} AND title=${String(payload.title)} AND content=${String(payload.content)} LIMIT 1`)).rows[0];if(exists)return{duplicate:true};
   }
   if(kind==='modify'&&!payload.clear_current&&!socialEntity(payload)&&payload.entity!=='memory_relation'&&Object.entries(payload).every(([k,v])=>k==='entity'?v==='memory':JSON.stringify(base?.[k])===JSON.stringify(v)))return{duplicate:true};
   if(kind==='append'&&Array.isArray(base?.appends)&&base.appends.some(a=>record(a).content===payload.content))return{duplicate:true};
   const digest=computeCcConfigHash([taskId,kind,target,version,payload,sources]);
   const same=await db.execute(sql`SELECT id FROM memory_review_v1 WHERE agent_id=${String(t.agent_id)} AND kind=${kind} AND target_id IS NOT DISTINCT FROM ${target} AND target_version IS NOT DISTINCT FROM ${version} AND payload=${JSON.stringify(payload)}::jsonb AND (status='pending' OR (status='draft' AND task_id=${taskId})) LIMIT 1`);
   if(same.rows.length)return{id:String(same.rows[0]!.id),duplicate:true};
   const id=ulid();const saved=await db.execute(sql`INSERT INTO memory_review_v1(id,agent_id,conversation_id,task_id,kind,target_id,target_version,base_snapshot,payload,source_ids,dedupe_hash) VALUES(${id},${String(t.agent_id)},${String(t.conversation_id)},${taskId},${kind},${target},${version},${JSON.stringify(base)}::jsonb,${JSON.stringify(payload)}::jsonb,${JSON.stringify(sources)}::jsonb,${digest}) ON CONFLICT(agent_id,dedupe_hash) DO NOTHING RETURNING id`);
   return{id:saved.rows[0]?.id as string|undefined,duplicate:!saved.rows.length};
  });
 }
 async edit(agent:string,id:string,raw:unknown,user:string){
  const o=record(raw);return this.db.transaction(async db=>{
   const p=await this.lock(db,agent,id,o.expected_version);const payload=record(o.payload);this.validate(p.kind,payload);if((payload.entity??'memory')!==(p.payload.entity??'memory'))fail('提案不能改变记忆实体类型');
   let base=p.base_snapshot,version=p.target_version;
   if(payload.entity==='memory_relation'){
    const refs=(p:Record<string,unknown>)=>{const req=record(p.request),op=String(p.operation);return JSON.stringify([op,(op==='link'?[req.from_id,req.to_id]:op==='split'?[req.id]:((op==='merge'?req.sources:req.related_to)as Record<string,unknown>[]).map(r=>r.id)).map(String).sort()]);};
    if(refs(payload)!==refs(p.payload))fail('编辑提案不能更换关联操作或来源；请创建新提案');
   }

   if(o.refresh_base===true&&payload.entity==='memory_relation'){
    const req=record(payload.request),op=String(payload.operation),memory=new ManagedMemoryService(db);
    const refs=op==='link'?[String(req.from_id),String(req.to_id)]:op==='split'?[String(req.id)]:((op==='merge'?req.sources:req.related_to) as Record<string,unknown>[]).map(r=>String(r.id));
    const sources=[];for(const id of refs)sources.push(await memory.get(agent,id,db));const versions=new Map(sources.map(r=>[r.id,r.version]));
    if(op==='link'){req.from_version=versions.get(String(req.from_id));req.to_version=versions.get(String(req.to_id));}
    else if(op==='split')req.expected_version=versions.get(String(req.id));
    else for(const ref of (op==='merge'?req.sources:req.related_to)as Record<string,unknown>[])ref.expected_version=versions.get(String(ref.id));
    base={section:sources[0]!.section,sources};version=sources[0]!.version;
   }else if(o.refresh_base===true&&p.target_id){base={...await (socialEntity(payload)?socialBase(db,agent,p.target_id,socialEntity(payload)!):new ManagedMemoryService(db).get(agent,p.target_id))};delete base.revisions;version=Number(base.version);}
   await db.execute(sql`UPDATE memory_review_v1 SET payload=${JSON.stringify(payload)}::jsonb,base_snapshot=${JSON.stringify(base)}::jsonb,target_version=${version},version=version+1,audit=audit||${JSON.stringify([{action:'edit',user_id:user,before:{payload:p.payload,base_snapshot:p.base_snapshot,version:p.version},at:new Date().toISOString()}])}::jsonb WHERE id=${id}`);
   return this.view(await this.get(agent,id,db));
  });
 }
 private async lock(db:DbClient,agent:string,id:string,expected:unknown):Promise<ReviewRow>{
  await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);
  const p=(await db.execute<ReviewRow>(sql`SELECT * FROM memory_review_v1 WHERE id=${id} AND agent_id=${agent} FOR UPDATE`)).rows[0];
  if(!p||p.status==='draft')throw new AppError('not_found',{message:'提案不存在'});
  if(p.status!=='pending')throw new AppError('invalid_state',{message:'此提案已审核'});
  if(expected!==p.version)throw new AppError('version_conflict',{message:'提案已变化，请重新打开'});return p;
 }
 async decide(agent:string,id:string,raw:unknown,user:string,approve:boolean){
  const o=record(raw);return this.db.transaction(async db=>{
   const p=await this.lock(db,agent,id,o.expected_version);let applied:string|null=null;
   if(approve){
    const memory=new ManagedMemoryService(db);if((await memory.settings(agent)).memory!=='managed')fail('记忆已关闭，请先开启记忆再通过提案');
    const section=p.base_snapshot?.section??p.payload.section;
    if((section==='USER_OPINIONS'||p.payload.entity==='memory_relation'&&(record(p.payload.request).section==='USER_OPINIONS'||((p.base_snapshot?.sources??[])as Record<string,unknown>[]).some(r=>r.section==='USER_OPINIONS')))&&o.confirm_user_opinion!==true)fail('用户观点需要本人明确确认');
    if(p.payload.entity==='memory_relation'){
     const req=record(p.payload.request),op=String(p.payload.operation);
     const current=await new MemoryRelationService(db).inspect(agent,op,req,db,{allowImplicitVersions:true}),base=(p.base_snapshot?.sources??[])as Record<string,unknown>[];
     if(current.length!==base.length||current.some(r=>!base.some(b=>b.id===r.id&&b.version===r.version)))throw new AppError('version_conflict',{message:'提案基准已变化，请重新读取基准'});
     const versionMap=new Map(current.map(r=>[r.id,r.version]));
     const enriched:Record<string,unknown>={...req,operation_key:'rotation-review:'+p.id};
     if(op==='link'){enriched.from_version=versionMap.get(String(req.from_id));enriched.to_version=versionMap.get(String(req.to_id));if(enriched.remove){const rel=(await db.execute(sql`SELECT version FROM memory_relation_v2 WHERE agent_id=${agent} AND removed_at IS NULL AND ((from_memory_id=${String(req.from_id)} AND to_memory_id=${String(req.to_id)}) OR (kind='same_topic' AND from_memory_id=${String(req.to_id)} AND to_memory_id=${String(req.from_id)})) AND kind=${String(req.kind)} LIMIT 1`)).rows[0];if(rel)enriched.relation_version=Number(rel.version);}}
     else if(op==='split')enriched.expected_version=versionMap.get(String(req.id));
     else if(op==='merge')enriched.sources=(req.sources as Record<string,unknown>[]).map(s=>({...s,expected_version:versionMap.get(String(s.id))}));
     else if(op==='create_related')enriched.related_to=(req.related_to as Record<string,unknown>[]).map(r=>({...r,expected_version:versionMap.get(String(r.id))}));
     const result=await new MemoryRelationService(db).mutate(agent,op,enriched,'user:'+user+':rotation-review:'+p.id);applied=String((result.created as Record<string,unknown>[])[0]?.id??p.target_id);}
    else if(socialEntity(p.payload)){applied=await applySocial(db,agent,p,'user:'+user+':rotation-review:'+p.id);}else{
    let action:string=p.payload.clear_current?'clear':p.kind==='modify'?'update':p.kind;
    const {append_edits:appendEdits,...cleanPayload}=p.payload;
    let args:Record<string,unknown>={...cleanPayload,id:p.target_id,expected_version:p.target_version};
    if(Array.isArray(appendEdits)&&appendEdits.length>0){
     const oldBody=String(p.base_snapshot?.content??'');
     const nextBody=String(cleanPayload.content??oldBody);
     const edits:unknown[]=(appendEdits as Array<{append_id:string;action:string;after?:string}>).map(e=>e.action==='delete'?{append_id:e.append_id,delete:true}:{append_id:e.append_id,content:e.after});
     if(nextBody!==oldBody){
      if(oldBody==='')edits.push({append_to_body:nextBody});
      else edits.push({old_text:oldBody,new_text:nextBody});
     }
     delete args.content;
     args.edits=edits;
    }
    if(!p.payload.clear_current&&p.kind==='modify'&&['AI_OPINIONS','USER_OPINIONS'].includes(String(section))){action='change_opinion';args={...args,...(args.edits?{}:{new_content:p.payload.content}),change_kind:p.payload.change_kind??'change',reason:p.payload.reason??'用户审核通过整理提案'};}
    const duplicate=p.kind==='create'?(await db.execute(sql`SELECT id FROM managed_memory WHERE agent_id=${agent} AND section=${String(p.payload.section)} AND title=${String(p.payload.title)} AND content=${String(p.payload.content)} AND deleted_at IS NULL LIMIT 1`)).rows[0]:undefined;
    if(duplicate)applied=String(duplicate.id);
    else{const result=await memory.mutateInTransaction(db,agent,action,args,'user:'+user+':rotation-review:'+p.id) as Record<string,unknown>;applied=String(result.id??p.target_id??'');}
    }
   }
   await db.execute(sql`UPDATE memory_review_v1 SET status=${approve?'approved':'rejected'},applied_memory_id=${applied},reviewed_at=now(),version=version+1,audit=audit||${JSON.stringify([{action:approve?'approved':'rejected',user_id:user,at:new Date().toISOString(),proposal_version:p.version}])}::jsonb WHERE id=${id}`);
   return{decided:true,status:approve?'approved':'rejected',applied_memory_id:applied};
  });
 }
}
