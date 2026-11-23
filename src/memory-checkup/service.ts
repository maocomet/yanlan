import {sql} from 'drizzle-orm';
import type {Database,DbClient} from '../db/db.js';
import {AppError} from '../errors/AppError.js';
import {ulid} from '../types/ulid.js';
import {digest} from '../memory-retrieval/projection.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {MemoryRetrievalService} from '../memory-retrieval/service.js';
import {sources} from './sources.js';
import {DEFAULTS,KINDS,STATES,bad,conflict,object,nextMidnight,type CheckConfig,type CheckRun,type Candidate,type Ref} from './types.js';
export const checkLock=async(db:DbClient,agent:string)=>{await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'memory-check:'+agent},0))`);};
export type TodoDayScope=boolean|'active_today';
function todaySql(now?:Date){
 const ts=now?sql`${now.toISOString()}::timestamptz`:sql`statement_timestamp()`;
 return sql`(${ts} AT TIME ZONE COALESCE((SELECT timezone FROM memory_check_config_v2 c WHERE c.agent_id=memory_todo_v2.agent_id),'Asia/Shanghai'))::date`;
}
function dayScope(scope:TodoDayScope,now?:Date){
 return scope===true?sql`created_day=${todaySql(now)}`:sql`true`;
}
function effectiveStatusSql(scope:TodoDayScope,now?:Date){
 return scope==='active_today'?sql`CASE WHEN status IN ('pending','deferred') AND created_day<${todaySql(now)} THEN 'expired' ELSE status END`:sql`status`;
}
export interface Todo extends Record<string,unknown>{id:string;agent_id:string;version:number;status:string;issue_key:string;kinds:string[];memory_refs:Ref[];evidence:Record<string,unknown>;created_at:Date;resolution:Record<string,unknown>|null;fingerprint:string}
export class MemoryCheckService{
 constructor(readonly db:Database,readonly reader:Database=db,readonly workerConfigured=false,private workerStatus:()=>string=()=>workerConfigured?'configured_not_checked':'not_configured',private clock?:()=>Date){}
 async authorize(user:string,agent:string){await new MemoryRetrievalService(this.db).authorize(user,agent);}
 async config(agent:string,db:DbClient=this.db):Promise<CheckConfig>{return(await db.execute<CheckConfig>(sql`SELECT * FROM memory_check_config_v2 WHERE agent_id=${agent}`)).rows[0]??{agent_id:agent,...DEFAULTS};}
 async view(agent:string){await new MemoryRetrievalService(this.db).assertAgent(agent);const config=await this.config(agent),retrieval=new MemoryRetrievalService(this.db),model=await retrieval.resolved('inspector');return{config,worker_configured:this.workerConfigured,worker_state:this.workerStatus(),inspector:model?{name:model.connection.name,model:model.model.selection!.model,fingerprint:model.fingerprint,authorized:config.enabled}:null,...await this.stats(agent,this.db,'active_today'),runs:(await this.db.execute(sql`SELECT id,target_day::text,timezone,status,cursor,jsonb_array_length(candidates) AS candidate_count,metrics,error_code,requests,reserved_tokens,created_at,finished_at FROM memory_check_run_v2 WHERE agent_id=${agent} ORDER BY id DESC LIMIT 10`)).rows};}
 async stats(agent:string,db:DbClient=this.db,scope:TodoDayScope=false){const now=this.clock?.();return{counts:(await db.execute(sql`SELECT status,count(*)::int AS count FROM (SELECT ${effectiveStatusSql(scope,now)} AS status FROM memory_todo_v2 WHERE agent_id=${agent} AND ${dayScope(scope,now)}) s GROUP BY status`)).rows};}
 async save(agent:string,raw:unknown,now=new Date()){
  const {validateConfig}=await import('./types.js'),x=validateConfig(raw);
  await this.db.transaction(async db=>{await checkLock(db,agent);await new MemoryRetrievalService(this.db).assertAgent(agent,db);const old=await this.config(agent,db);if(old.version!==x.version)conflict();if(x.enabled&&(await new ManagedMemoryService(db, true).settings(agent)).memory!=='managed')bad('请先开启伙伴记忆系统');
   await db.execute(sql`INSERT INTO memory_check_config_v2(agent_id,enabled,timezone,old_quota,long_quota,pair_quota,daily_cap,active_cap,request_limit,token_limit,output_limit,next_due_at) VALUES(${agent},${x.enabled as boolean},${x.timezone as string},${Number(x.old_quota)},${Number(x.long_quota)},${Number(x.pair_quota)},${Number(x.daily_cap)},${Number(x.active_cap)},${Number(x.request_limit)},${Number(x.token_limit)},${Number(x.output_limit)},${x.enabled?nextMidnight(now,String(x.timezone)):null}) ON CONFLICT(agent_id) DO UPDATE SET version=memory_check_config_v2.version+1,enabled=excluded.enabled,timezone=excluded.timezone,old_quota=excluded.old_quota,long_quota=excluded.long_quota,pair_quota=excluded.pair_quota,daily_cap=excluded.daily_cap,active_cap=excluded.active_cap,request_limit=excluded.request_limit,token_limit=excluded.token_limit,output_limit=excluded.output_limit,next_due_at=excluded.next_due_at,updated_at=now()`);
   await db.execute(sql`UPDATE memory_check_run_v2 SET status='cancelled',error_code='configuration_changed',lease_token=NULL,finished_at=now() WHERE agent_id=${agent} AND status IN ('queued','running','paused','retry_wait')`);
  });return this.view(agent);
 }
 async list(agent:string,raw:Record<string,unknown>={},scope:TodoDayScope=false){await new MemoryRetrievalService(this.db).assertAgent(agent);const limit=Number(raw.limit??10);if(!Number.isInteger(limit)||limit<1||limit>20||raw.status!==undefined&&!STATES.includes(raw.status as never)||raw.kind!==undefined&&!KINDS.includes(raw.kind as never)||raw.before!==undefined&&(typeof raw.before!=='string'||raw.before.length>100))bad('待办筛选或分页无效');
  const now=this.clock?.();
  const rows=(await this.db.execute<Todo>(sql`SELECT id,kinds,effective_status AS status,version,memory_refs,checked_at,created_at FROM (SELECT id,kinds,version,memory_refs,checked_at,created_at,${effectiveStatusSql(scope,now)} AS effective_status FROM memory_todo_v2 WHERE agent_id=${agent} AND ${dayScope(scope,now)} AND (${raw.kind===undefined} OR kinds ? ${String(raw.kind??'')}) AND (${raw.before===undefined} OR id<${String(raw.before??'')})) t WHERE (${raw.status===undefined} OR effective_status=${String(raw.status??'')}) ORDER BY id DESC LIMIT ${limit+1}`)).rows;
  return{items:rows.slice(0,limit).map(x=>({id:x.id,kinds:x.kinds,status:x.status,version:x.version,titles:x.memory_refs.map(r=>r.title),checked_at:x.checked_at,created_at:x.created_at})),next_cursor:rows.length>limit?rows[limit-1]!.id:null,...await this.stats(agent,this.db,scope)};
 }
 async todo(agent:string,id:string,db:DbClient=this.db,scope:TodoDayScope=false):Promise<Todo>{const now=this.clock?.();const row=(await db.execute<Todo&{effective_status:string}>(sql`SELECT *,${effectiveStatusSql(scope,now)} AS effective_status FROM memory_todo_v2 WHERE agent_id=${agent} AND id=${id} AND ${dayScope(scope,now)}`)).rows[0];if(!row)throw new AppError('not_found',{message:'待办不存在'});const{effective_status,...rest}=row;return{...rest,status:effective_status,...(effective_status==='expired'&&rest.status!=='expired'?{defer_until:null}:{})};}
 /** Same safe DTO for UI and tools. Historical bodies remain in protected history, never in stale todo details. */
 async get(agent:string,id:string,scope:TodoDayScope=false){return this.reader.transaction(async db=>{
  await db.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
  await new MemoryRetrievalService(this.reader).assertAgent(agent,db);
  const t=await this.todo(agent,id,db,scope),current=await sources(db,agent,t.memory_refs.map(r=>r.id),true);
  const organizationalTodo=t.kinds.some(kind=>kind==='mixed_events'||kind==='stale_review');
  const currentMemories=current.map(m=>{
   const frozen=t.memory_refs.find(r=>r.id===m.id)!;
   const reason=m.deleted_at?'deleted':m.lifecycle_state!=='active'?'superseded':m.version!==frozen.version?'version_changed':m.content_hash!==frozen.content_hash?'content_changed':null;
   return{id:m.id,title:m.title,section:m.section,version:m.version,lifecycle_state:m.lifecycle_state,deleted:!!m.deleted_at,content_available:reason===null,revalidation_reason:reason,...(reason===null&&!organizationalTodo?{excerpt:Array.from(m.body).slice(0,1200).join(''),truncated:m.char_count>1200}:{})};
  });
  const needsRevalidation=t.memory_refs.some(r=>!currentMemories.some(m=>m.id===r.id&&m.content_available));
  // Whitelist instead of spreading the persisted row: old basis, excerpts and free-text resolutions can quote withdrawn prose.
  return{todo:{id:t.id,agent_id:t.agent_id,kinds:t.kinds,memory_refs:t.memory_refs.map(r=>({id:r.id,title:r.title,version:r.version})),status:t.status,version:t.version,created_at:t.created_at,checked_at:t.checked_at,defer_until:t.defer_until,resolved_at:t.resolved_at,evidence:needsRevalidation||organizationalTodo?{}:t.evidence},current_memories:currentMemories,needs_revalidation:needsRevalidation,evidence_withheld:needsRevalidation};
 });}

 /** Only inserts/refreshes neutral issues. This method never calls a memory mutation. */
 async publish(db:DbClient,run:CheckRun,c:Candidate,now:Date):Promise<'saved'|'duplicate'|'full'> {
  await checkLock(db,run.agent_id);
  const allowed=await sources(this.reader,run.agent_id,c.refs.map(r=>r.id));
  if(!c.refs.length||c.refs.some(r=>!allowed.some(m=>m.id===r.id&&m.version===r.version&&m.content_hash===r.content_hash)))return'duplicate';
  const refs=[...c.refs].sort((a,b)=>a.id.localeCompare(b.id)),key=refs.map(r=>r.id).join(':'),fingerprint=digest({refs,kinds:[...c.kinds].sort()});
  if((await db.execute(sql`SELECT 1 FROM memory_todo_event_v2 WHERE agent_id=${run.agent_id} AND event_key=${'check:'+run.id+':'+key}`)).rows.length)return'duplicate';
  const active=(await db.execute<Todo&{created_day:string}>(sql`SELECT *,created_day::text AS created_day FROM memory_todo_v2 WHERE agent_id=${run.agent_id} AND issue_key=${key} AND status IN ('pending','deferred') FOR UPDATE`)).rows[0];
  if(active){
   if(active.created_day<run.target_day){
    await db.execute(sql`UPDATE memory_todo_v2 SET status='expired',version=version+1,resolved_at=${now},defer_until=NULL WHERE id=${active.id}`);
   }else{
    const kinds=[...new Set([...active.kinds,...c.kinds])].sort(),mergedFingerprint=digest({refs,kinds}),evidence={...active.evidence,...c.evidence};await db.execute(sql`UPDATE memory_todo_v2 SET memory_refs=${JSON.stringify(refs)}::jsonb,kinds=${JSON.stringify(kinds)}::jsonb,evidence=${JSON.stringify(evidence)}::jsonb,fingerprint=${mergedFingerprint},checked_at=${now},version=version+1 WHERE id=${active.id}`);await this.event(db,run.agent_id,active.id,'check:'+run.id+':'+key,'checkup','refreshed',active,{refs,kinds,evidence,version:active.version+1});return'saved';
   }
  }
  const last=(await db.execute<Todo>(sql`SELECT * FROM memory_todo_v2 WHERE agent_id=${run.agent_id} AND issue_key=${key} ORDER BY id DESC LIMIT 1`)).rows[0];if(last&&['handled','kept'].includes(last.status)&&last.resolved_at&&new Date(String(last.resolved_at)).getTime()>now.getTime()-14*86400000)return'duplicate';
  const count=(await db.execute<{active:number;daily:number}>(sql`SELECT count(*) FILTER(WHERE status IN ('pending','deferred') AND created_day=${run.target_day}::date)::int AS active,count(*) FILTER(WHERE created_day=${run.target_day}::date)::int AS daily FROM memory_todo_v2 WHERE agent_id=${run.agent_id}`)).rows[0]!;
  const current=await this.config(run.agent_id,db);if(count.active>=current.active_cap||count.daily>=current.daily_cap)return'full';
  const id=ulid();await db.execute(sql`INSERT INTO memory_todo_v2(id,agent_id,run_id,issue_key,kinds,memory_refs,evidence,fingerprint,created_day,previous_id,created_at,checked_at) VALUES(${id},${run.agent_id},${run.id},${key},${JSON.stringify(c.kinds)}::jsonb,${JSON.stringify(refs)}::jsonb,${JSON.stringify(c.evidence)}::jsonb,${fingerprint},${run.target_day},${last?.id??null},${now},${now})`);await this.event(db,run.agent_id,id,'check:'+run.id+':'+key,'checkup','created',null,{refs,kinds:c.kinds,evidence:c.evidence,version:1});return'saved';
 }
 private async event(db:DbClient,agent:string,id:string,key:string,actor:string,action:string,before:unknown,after:unknown,requestHash=digest(after)) {await db.execute(sql`INSERT INTO memory_todo_event_v2(id,agent_id,todo_id,event_key,request_hash,actor,action,before_state,after_state) VALUES(${ulid()},${agent},${id},${key},${requestHash},${actor},${action},${JSON.stringify(before)}::jsonb,${JSON.stringify(after)}::jsonb)`);}
 async apply(agent:string,args:Record<string,unknown>){
  return this.db.transaction(async db=>{
   await checkLock(db,agent);
   const todo=await this.todo(agent,String(args.id),db,true);
   if(!['pending','deferred'].includes(todo.status))return {status:todo.status};
   if(todo.memory_refs.length!==1)return bad('此待办需要单条记忆');
   const ref=todo.memory_refs[0]!;
   await db.execute(sql`SELECT id FROM managed_memory WHERE agent_id=${agent} AND id=${ref.id} FOR UPDATE`);
   const [current]=await sources(db,agent,[ref.id]);
   if(!current||current.version!==ref.version||current.content_hash!==ref.content_hash)return conflict();
   const id=ref.id;
   const action=args.action;
   const tool=action==='split'?'memory_split':action==='update'&&['AI_OPINIONS','USER_OPINIONS'].includes(current.section)?'memory_change_opinion':'memory_'+action;
   const settings=await new ManagedMemoryService(db,true).settings(agent);
   if(settings.memory!=='managed'||settings.tools.apply_memory_todo===false||(action!=='keep'&&settings.tools[tool]===false))return bad('当前伙伴未启用此记忆操作');
   if(action==='delete'){
    await db.execute(sql`DELETE FROM memory_relation_v2 WHERE agent_id=${agent} AND (from_memory_id=${id} OR to_memory_id=${id})`);
    await db.execute(sql`DELETE FROM memory_append_v03 WHERE memory_id=${id}`);
    await db.execute(sql`DELETE FROM memory_revision_v03 WHERE memory_id=${id}`);
    await db.execute(sql`DELETE FROM memory_mutation_v03 WHERE agent_id=${agent} AND memory_id=${id}`);
    await db.execute(sql`DELETE FROM memory_recall_embedding_v3 WHERE agent_id=${agent} AND source_id=${id}`);
    await db.execute(sql`DELETE FROM managed_memory WHERE agent_id=${agent} AND id=${id}`);
   }else if(action==='update'||action==='split'){
    const parts=action==='split'?args.parts:[{title:current.title,content:args.content}];
    if(!Array.isArray(parts)||parts.length<(action==='split'?2:1))return bad('缺少完整记忆');
    const entries=parts.map(part=>{const item=object(part);if(typeof item.title!=='string'||!item.title.trim()||typeof item.content!=='string'||!item.content.trim())return bad('请提供标题和完整正文');return {title:item.title,content:item.content,related:item.related===true};});
    const first=entries[0]!;
    await db.execute(sql`INSERT INTO memory_revision_v03(id,memory_id,old_content,new_content,reason,source) VALUES(${ulid()},${id},${current.body},${first.content},'每日整理','memory_todo')`);
    await db.execute(sql`DELETE FROM memory_revision_v03 WHERE memory_id=${id} AND source='memory_todo' AND id NOT IN (SELECT id FROM memory_revision_v03 WHERE memory_id=${id} AND source='memory_todo' ORDER BY created_at DESC,id DESC LIMIT 3)`);
    await db.execute(sql`UPDATE managed_memory SET title=${first.title},content=${first.content},append_epoch=append_epoch+1,version=version+1,updated_at=now() WHERE id=${id} AND agent_id=${agent}`);
    for(const entry of entries.slice(1)){
     const child=ulid();
     await db.execute(sql`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy,created_at)
      SELECT ${child},agent_id,space,section,type,${entry.title},${entry.content},keywords,read_policy,created_at FROM managed_memory WHERE id=${id} AND agent_id=${agent}`);
     if(entry.related)await db.execute(sql`INSERT INTO memory_relation_v2(id,agent_id,from_memory_id,to_memory_id,kind,from_version,to_version,source,reason)
       VALUES(${ulid()},${agent},${child},${id},'split_from',1,${current.version+1},'memory_todo','拆分整理')`);
    }
   }else if(action!=='keep')return bad('未知待办操作');
   const status=action==='keep'?'kept':'handled';
   await db.execute(sql`UPDATE memory_todo_v2 SET status=${status},version=version+1,resolved_at=now(),defer_until=NULL WHERE id=${todo.id} AND agent_id=${agent}`);
   return {status};
  });
 }
 async resolve(agent:string,raw:unknown,actor:string,scope:TodoDayScope=false){const x=object(raw),id=String(x.id??''),key=String(x.operation_key??''),reason=String(x.reason??'').trim();if(typeof x.id!=='string'||typeof x.operation_key!=='string'||typeof x.reason!=='string'||!Number.isSafeInteger(x.expected_version)||Object.keys(x).some(k=>!['id','expected_version','outcome','memory_versions','reason','defer_until','operation_key'].includes(k))||!id||id.length>100||!key||key.length>100||!reason||reason.length>2000||!['handled','kept','deferred','expired'].includes(String(x.outcome))||!Array.isArray(x.memory_versions)||x.memory_versions.length>4)bad('待办处理参数不完整');
  const versions=(x.memory_versions as unknown[]).map(v=>{const r=object(v);if(Object.keys(r).some(k=>!['id','version'].includes(k))||typeof r.id!=='string'||!Number.isInteger(r.version))bad('请提供真实的记忆版本');return{id:r.id,version:Number(r.version)};});
  return this.db.transaction(async db=>{await checkLock(db,agent);await new MemoryRetrievalService(this.db).assertAgent(agent,db);const t=await this.todo(agent,id,db,scope);const hash=digest(x),prior=(await db.execute(sql`SELECT request_hash,after_state FROM memory_todo_event_v2 WHERE agent_id=${agent} AND event_key=${'resolve:'+key}`)).rows[0];if(prior){if(prior.request_hash!==hash)bad('操作标识已用于另一请求');return prior.after_state;}
   if(t.version!==x.expected_version)conflict();if(!['pending','deferred'].includes(t.status))bad('待办已处理，请重新查看');
   await db.execute(sql`SELECT id FROM managed_memory WHERE agent_id=${agent} AND id IN(SELECT jsonb_array_elements_text(${JSON.stringify(t.memory_refs.map(r=>r.id))}::jsonb)) ORDER BY id FOR UPDATE`);
   const current=await sources(db,agent,t.memory_refs.map(r=>r.id),true);if(versions.length!==t.memory_refs.length||new Set(versions.map(v=>v.id)).size!==versions.length||versions.some(v=>!current.some(m=>m.id===v.id&&m.version===v.version)))conflict();
   const changed=t.memory_refs.some(r=>!current.some(m=>m.id===r.id&&m.version===r.version&&m.content_hash===r.content_hash&&!m.deleted_at&&m.lifecycle_state==='active'));
   if(x.outcome==='kept'&&changed)bad('关联记忆已变化，请重新体检或将旧待办标为过期');
   if(x.outcome==='expired'&&!changed)bad('当前依据仍有效，可选择保留原样或暂缓；不能无依据标为过期');
   if(x.outcome==='handled'){
    if(current.some(m=>m.deleted_at||m.lifecycle_state!=='active'))bad('关联记忆已删除或被取代，请将旧待办标为过期');
    const audit=(await db.execute(sql`SELECT 1 FROM memory_mutation_v03 h WHERE h.agent_id=${agent} AND h.memory_id IN(SELECT jsonb_array_elements_text(${JSON.stringify(t.memory_refs.map(r=>r.id))}::jsonb)) AND h.created_at>=${t.created_at} AND h.action IN ('update','append','clear','delete','change_opinion','restore','supersede') AND h.before_state->>'format'='2' AND (h.before_state->'before'->'content' IS DISTINCT FROM h.before_state->'after'->'content' OR h.before_state->'before'->'lifecycle_state' IS DISTINCT FROM h.before_state->'after'->'lifecycle_state' OR h.before_state->'before'->'deleted_at' IS DISTINCT FROM h.before_state->'after'->'deleted_at' OR (SELECT jsonb_agg(a->>'content') FROM jsonb_array_elements(COALESCE(h.before_state->'before'->'appends','[]'::jsonb))a) IS DISTINCT FROM (SELECT jsonb_agg(a->>'content') FROM jsonb_array_elements(COALESCE(h.before_state->'after'->'appends','[]'::jsonb))a)) AND EXISTS(SELECT 1 FROM managed_memory m WHERE m.id=h.memory_id AND m.agent_id=h.agent_id AND (h.before_state->'after'->>'version')::integer=m.version) LIMIT 1`)).rows.length;
    if(!changed||!audit)bad('尚无对应的真实记忆变更；无需修改时请选择保留原样');
   }
   let until:Date|null=null;if(x.outcome==='deferred'){until=new Date(String(x.defer_until??''));if(!Number.isFinite(until.getTime())||until.getTime()<=Date.now()||until.getTime()>Date.now()+366*86400000)bad('请填写未来一年内的暂缓时间');}else if(x.defer_until!==undefined)bad('只有暂缓可设置时间');
   const result={id,status:String(x.outcome),version:t.version+1};await db.execute(sql`UPDATE memory_todo_v2 SET status=${String(x.outcome)},version=version+1,defer_until=${until},resolution=${JSON.stringify({reason,memory_versions:versions,actor})}::jsonb,resolved_at=${x.outcome==='deferred'?null:new Date()} WHERE id=${id} AND agent_id=${agent} AND version=${t.version}`);await this.event(db,agent,id,'resolve:'+key,actor,'resolved',t,result,hash);return result;
  });
 }
}
