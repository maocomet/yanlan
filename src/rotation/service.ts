import{hasPendingUserSend}from'../chat/pending-send.js';
import{conversationTitles}from'../chat/conversation-title.js';
import{MAINTENANCE_MESSAGES,AUTO_FAILURE_MESSAGES}from'./diagnostics.js';
import {sql} from 'drizzle-orm';
import type{Database,DbClient}from'../db/db.js';
import{AppError}from'../errors/AppError.js';
import{ManagedMemoryService}from'../managed-memory/service.js';
import{SkillService}from'../skills/service.js';
import{ulid}from'../types/ulid.js';
import{computeCcConfigHash}from'../cc-worker/session-coordinator.js';
import{UserAccountRepository,RuntimeConfigRepository,ConversationRepository,GenerationRepository,GenerationMessageLinkRepository,GenerationAttachmentLinkRepository,ToolCallRepository,GenerationEventRepository}from'../repository/index.js';
import{HistoryBuilder}from'../context/history.js';
import type{HistoryRound}from'../context/types.js';
import{currentEpoch,epochTriggerIds}from'./epoch.js';
import{measureContext,DEFAULT_MESSAGE_INTERVAL}from'./auto-trigger.js';
import{beijingDay,dayBounds,shiftDay,DEFAULT_MANUAL_PROMPT,DEFAULT_MIDNIGHT_PROMPT}from'./time.js';
import{record,boundedText}from'./review.js';
export function isAutoV1Task(t:Pick<RotationTask,'mode'|'snapshot'>):boolean{
 return t.mode==='auto'||Boolean(t.snapshot&&typeof t.snapshot==='object'&&(t.snapshot as Record<string,unknown>).auto_v1===true);
}
export interface RotationConfig extends Record<string,unknown>{agent_id:string;conversation_id:string|null;skill_id:string|null;enabled:boolean;auto_enabled?:boolean;message_interval?:number;auto_observation?:unknown;binding_revision:number;midnight_prompt:string;manual_prompt:string;next_target_day:string|null}
export interface RotationTask extends Record<string,unknown>{id:string;agent_id:string;conversation_id:string;mode:'midnight'|'manual'|'auto';target_day:string|null;status:string;stage:string;attempts:number;retry_count:number;lease_token:string|null;snapshot:Record<string,unknown>;range_snapshot:RangeSnapshot|null;cancel_requested:boolean;epoch_id:string|null}
export interface RangeSnapshot{rounds:Array<HistoryRound&{triggerCreatedAt?:string}>;source_ids:string[];boundary_user_seq:number;frozen_at:string;date_start?:string;date_end?:string;version:string}
export const ACTIVE_TASKS=['queued','waiting','running','retry_wait'];
export function history(db:DbClient){return new HistoryBuilder({client:db,generations:new GenerationRepository(db),links:new GenerationMessageLinkRepository(db),attachmentLinks:new GenerationAttachmentLinkRepository(db),toolCalls:new ToolCallRepository(db),events:new GenerationEventRepository(db)});}
export function runtimeIdentity(value:unknown):string{const v=value as Record<string,unknown>|undefined;return computeCcConfigHash(v?{model:v.model,params:v.params,capabilities:v.capabilities,runtimeType:v.runtimeType,providerConnectionId:v.providerConnectionId,externalRuntimeConfigId:v.externalRuntimeConfigId}:null);}
export class RotationService{
 inspectMaintenanceBudget?: (agent:string)=>Promise<import('../context/budget.js').ContextBudget>;
 kiroRotationEnabled?: ()=>boolean;
 onEpochRotated?: (conversationId:string)=>void|Promise<void>;
 constructor(readonly db:Database,readonly skills:SkillService,readonly memory:ManagedMemoryService){}
 async authorize(agent:string,user:string){await this.memory.authorizeUser(user);await this.memory.settings(agent);const r=await this.db.execute(sql`SELECT entity_id FROM sync_tombstone WHERE entity_type='agent' AND entity_id=${agent}`);if(r.rows.length)throw new AppError('not_found',{message:'伙伴已删除'});}
 async config(agent:string,client:DbClient=this.db):Promise<RotationConfig>{return(await client.execute<RotationConfig>(sql`SELECT *,next_target_day::text FROM rotation_config_v1 WHERE agent_id=${agent}`)).rows[0]??{agent_id:agent,conversation_id:null,skill_id:null,enabled:false,auto_enabled:false,message_interval:DEFAULT_MESSAGE_INTERVAL,binding_revision:1,midnight_prompt:DEFAULT_MIDNIGHT_PROMPT,manual_prompt:DEFAULT_MANUAL_PROMPT,next_target_day:null};}
 async settings(agent:string,userId?:string){const c=await this.config(agent),page=await new ConversationRepository(this.db).listByAgent(agent,{limit:200}),conversations=page.items.filter(v=>!v.deletedAt);if(c.conversation_id&&!conversations.some(v=>v.id===c.conversation_id)){const bound=await new ConversationRepository(this.db).findById(c.conversation_id);if(bound&&bound.agentId===agent&&!bound.deletedAt&&!bound.internalTaskId)conversations.push(bound);}const skills=await this.skills.catalog(agent);const epoch=c.conversation_id?await currentEpoch(this.db,c.conversation_id):null;
  const titles=await conversationTitles(this.db,userId??(await new UserAccountRepository(this.db).getPrimary())?.id,conversations),bound=titles.find(v=>v.id===c.conversation_id);
  const observation=c.conversation_id?await measureContext(this,c.conversation_id):null;
  return{automatic_v1:true,default_message_interval:DEFAULT_MESSAGE_INTERVAL,observation,saved_binding:bound?{id:bound.id,title:bound.title||'新的一页',short_id:bound.id.slice(-6),binding_revision:c.binding_revision}:null,config:c,conversations_cursor:page.next_cursor,conversations:titles.map(v=>({id:v.id,title:v.title||'新的一页'})),skills,epoch:epoch?{id:epoch.id,ordinal:epoch.ordinal,created_at:(epoch as unknown as Record<string,unknown>).created_at,basis_message_count:epoch.basis_message_ids.length}:null,defaults:{midnight:DEFAULT_MIDNIGHT_PROMPT,manual:DEFAULT_MANUAL_PROMPT},time_zone:'Asia/Shanghai',pending_count:Number((await this.db.execute(sql`SELECT count(*)::int AS n FROM memory_review_v1 WHERE agent_id=${agent} AND status='pending'`)).rows[0]?.n??0)};
 }
 async validate(agent:string,c:{conversation_id:string|null;skill_id:string|null},client:DbClient=this.db){
  const conv=c.conversation_id?await new ConversationRepository(client).findById(c.conversation_id):undefined;
  if(!conv||conv.agentId!==agent||conv.deletedAt||conv.internalTaskId)throw new AppError('invalid_state',{message:'请选择这位伙伴的有效聊天'});
  if((await new ManagedMemoryService(client).settings(agent)).memory!=='managed')throw new AppError('invalid_state',{message:'需要先为伙伴开启新记忆系统'});
  const skill=(await this.skills.catalog(agent,client)).find(s=>s.id===c.skill_id);if(!skill)throw new AppError('invalid_state',{message:'整理 Skill 未启用或尚未授权给当前伙伴'});
  const runtime=await new RuntimeConfigRepository(client).findByAgent(agent);if(!runtime||(runtime.capabilities as Record<string,unknown>)?.tools===false)throw new AppError('invalid_state',{message:'整理模型必须已配置并支持工具调用'});
  if(runtime.runtimeType==='kiro-cli'&&!this.kiroRotationEnabled?.())throw new AppError('validation_error',{message:'Kiro CLI 当前版本暂不支持记忆整理或自动轮换'});
  return{conv,skill,runtime};
 }
 async save(agent:string,raw:unknown){const o=record(raw);const allowed=['conversation_id','skill_id','enabled','auto_enabled','expected_binding_revision','midnight_prompt','manual_prompt','message_interval'];if(Object.keys(o).some(k=>!allowed.includes(k)))throw new AppError('validation_error',{message:'未知配置字段'});
  return this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);const old=await this.config(agent,db);if(o.expected_binding_revision!==undefined&&o.expected_binding_revision!==old.binding_revision)throw new AppError('version_conflict',{message:'已保存的绑定版本发生变化，请重新读取'});
   const c={...old,...o}as RotationConfig;if(typeof c.enabled!=='boolean')throw new AppError('validation_error',{message:'自动开关必须为布尔值'});
   for(const k of ['conversation_id','skill_id'] as const)if(c[k]!==null&&(typeof c[k]!=='string'||c[k]!.length>100))throw new AppError('validation_error',{message:'绑定标识非法'});
   boundedText(c.midnight_prompt,12000);boundedText(c.manual_prompt,12000);
   if(c.auto_enabled!==undefined&&typeof c.auto_enabled!=='boolean')throw new AppError('validation_error',{message:'自动轮换开关必须为布尔值'});
   if(!Number.isSafeInteger(c.message_interval)||Number(c.message_interval)<31||Number(c.message_interval)>10000)throw new AppError('validation_error',{message:'轮换间隔请填写31至10000条消息'});
   const changed=c.conversation_id!==old.conversation_id||c.skill_id!==old.skill_id;
   if(changed&&(await db.execute(sql`SELECT id FROM rotation_task_v1 WHERE agent_id=${agent} AND status='running' LIMIT 1`)).rows.length)throw new AppError('invalid_state',{message:'整理进行中，请先取消或等待完成后再更换绑定'});
   if(o.enabled===true||c.auto_enabled||(changed&&(c.conversation_id||c.skill_id)))await this.validate(agent,c,db);
   if(c.enabled&&!old.enabled)c.next_target_day=beijingDay(new Date());
   if(changed){c.binding_revision++;await db.execute(sql`UPDATE rotation_task_v1 SET status='cancelled',stage='binding_changed',finished_at=now(),updated_at=now() WHERE agent_id=${agent} AND status IN ('queued','waiting','retry_wait')`);c.next_target_day=beijingDay(new Date());}
   if(old.auto_enabled&&!c.auto_enabled)await db.execute(sql`UPDATE rotation_task_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,stage='auto_disabled',updated_at=now() WHERE agent_id=${agent} AND mode='auto' AND status IN ('queued','waiting','retry_wait','running')`);
   if(!c.enabled)await db.execute(sql`UPDATE rotation_task_v1 SET status='cancelled',stage='auto_disabled',finished_at=now(),updated_at=now() WHERE agent_id=${agent} AND mode='midnight' AND status IN ('queued','waiting','retry_wait')`);
   await db.execute(sql`INSERT INTO rotation_config_v1(agent_id,conversation_id,skill_id,enabled,binding_revision,midnight_prompt,manual_prompt,next_target_day) VALUES(${agent},${c.conversation_id},${c.skill_id},${c.enabled},${c.binding_revision},${c.midnight_prompt},${c.manual_prompt},${c.next_target_day}::date) ON CONFLICT(agent_id) DO UPDATE SET conversation_id=excluded.conversation_id,skill_id=excluded.skill_id,enabled=excluded.enabled,binding_revision=excluded.binding_revision,midnight_prompt=excluded.midnight_prompt,manual_prompt=excluded.manual_prompt,next_target_day=excluded.next_target_day,updated_at=now()`);await db.execute(sql`UPDATE rotation_config_v1 SET message_interval=${c.message_interval??DEFAULT_MESSAGE_INTERVAL},auto_enabled=${!!c.auto_enabled},auto_observation=CASE WHEN ${changed||!!c.auto_enabled!==!!old.auto_enabled||c.message_interval!==old.message_interval} THEN NULL ELSE auto_observation END WHERE agent_id=${agent}`);return this.config(agent,db);
  });
 }
 async enqueue(agent:string,mode:'manual'|'midnight',targetDay?:string,now=new Date(),expected?:{conversationId:string;revision:number}):Promise<RotationTask>{
  return this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);const c=await this.config(agent,db);
   if(expected&&(c.conversation_id!==expected.conversationId||c.binding_revision!==expected.revision))throw new AppError('version_conflict',{message:'已保存的绑定已变化，请重新确认目标对话后再整理'});
   if(mode==='midnight'&&!c.enabled)throw new AppError('invalid_state',{message:'自动任务已关闭'});
   const {conv,skill,runtime}=await this.validate(agent,c,db);
   await new ConversationRepository(db).lockById(conv.id);
   if(mode==='midnight'){
    if(!targetDay||targetDay>=beijingDay(now))throw new AppError('validation_error',{message:'只能整理已结束的北京时间自然日'});
    const previous=(await db.execute<RotationTask>(sql`SELECT * FROM rotation_task_v1 WHERE agent_id=${agent} AND conversation_id=${conv.id} AND mode='midnight' AND target_day=${targetDay}::date`)).rows[0];if(previous)return previous;
   }else{const active=(await db.execute<RotationTask>(sql`SELECT * FROM rotation_task_v1 WHERE conversation_id=${conv.id} AND agent_id=${agent} AND mode='manual' AND status IN ('queued','waiting','running','retry_wait') ORDER BY created_at LIMIT 1`)).rows[0];if(active)return active;}
   const upper=Number((await db.execute(sql`SELECT coalesce(max(conversation_seq),0)::int AS n FROM message WHERE conversation_id=${conv.id} AND role='user' AND deleted_at IS NULL`)).rows[0]?.n??0);
   const epoch=await currentEpoch(db,conv.id),id=ulid();
   const title=(await conversationTitles(db,(await new UserAccountRepository(db).getPrimary())?.id,[conv]))[0]!.title||'新的一页';
   const snapshot={binding_revision:c.binding_revision,skill,conversation_title:title,prompt:mode==='midnight'?c.midnight_prompt:c.manual_prompt,prompt_version:computeCcConfigHash(mode==='midnight'?c.midnight_prompt:c.manual_prompt),runtime_identity:runtimeIdentity(runtime),upper_user_seq:upper,previous_boundary:epoch?.boundary_user_seq??0,created_epoch:epoch?.id??null,requested_at:now.toISOString()};
   return(await db.execute<RotationTask>(sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,target_day,snapshot) VALUES(${id},${agent},${conv.id},${mode},${targetDay??null}::date,${JSON.stringify(snapshot)}::jsonb) RETURNING *,target_day::text`)).rows[0]!;
  });
 }
 async enqueueManual(agent:string,rawBody?:unknown,now=new Date()):Promise<{ok:boolean;deduplicated?:boolean;no_new_chat?:boolean;message:string;task?:ReturnType<RotationService['dto']>}>{
  const body=rawBody&&typeof rawBody==='object'&&!Array.isArray(rawBody)?rawBody as Record<string,unknown>:{};
  const allowed=new Set(['retry_task_id','confirm_cost','expected_conversation_id','expected_binding_revision']);
  for(const k of Object.keys(body))if(!allowed.has(k))throw new AppError('validation_error',{message:'未知手动轮换参数'});
  const retryTaskId=typeof body.retry_task_id==='string'&&body.retry_task_id.trim()?body.retry_task_id.trim():undefined;
  const observationPre=await (async()=>{const c=await this.config(agent);return c.conversation_id?measureContext(this,c.conversation_id).catch(()=>null):null;})();
  return this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);
   const c=await this.config(agent,db);
   if((body.expected_conversation_id!==undefined&&c.conversation_id!==body.expected_conversation_id)||(body.expected_binding_revision!==undefined&&c.binding_revision!==body.expected_binding_revision)){
    throw new AppError('version_conflict',{message:'已保存的绑定已变化，请刷新后再试'});
   }
   const {conv,skill,runtime}=await this.validate(agent,c,db);
   await new ConversationRepository(db).lockById(conv.id);
   const active=(await db.execute<RotationTask>(sql`SELECT *,target_day::text FROM rotation_task_v1 WHERE conversation_id=${conv.id} AND agent_id=${agent} AND status IN ('queued','waiting','running','retry_wait') ORDER BY created_at LIMIT 1`)).rows[0];
   if(active){
    return{ok:true,deduplicated:true,task:this.dto(active),message:active.status==='waiting'?'已有上下文轮换等待安全边界中，无需重复发起':'已有上下文轮换任务进行中，无需重复发起'};
   }
   let retryFrom:RotationTask|undefined;
   if(retryTaskId){
    retryFrom=(await db.execute<RotationTask>(sql`SELECT *,target_day::text FROM rotation_task_v1 WHERE id=${retryTaskId} AND agent_id=${agent}`)).rows[0];
    if(!retryFrom)throw new AppError('not_found',{message:'原轮换记录不存在'});
    if(!['failed','cancelled'].includes(retryFrom.status))throw new AppError('invalid_state',{message:'只有失败或已取消的轮换记录才可重新发起'});
   }
   const epoch=await currentEpoch(db,conv.id);
   const triggerRows=(await db.execute<{id:string;conversation_seq:number}>(sql`SELECT m.id,m.conversation_seq FROM message m WHERE m.conversation_id=${conv.id} AND m.role='user' AND m.deleted_at IS NULL AND NOT m.hidden AND EXISTS(SELECT 1 FROM generation_message_link l WHERE l.message_id=m.id AND l.is_trigger) ORDER BY m.conversation_seq`)).rows;
   const upper=triggerRows.length?Math.max(...triggerRows.map(r=>r.conversation_seq)):0;
   const hasNewTrigger=upper>Number(epoch?.boundary_user_seq??0);
   let hasNewSpecial=false;
   if(!hasNewTrigger){
    const known=await history(db).build(conv.id,undefined,await epochTriggerIds(db,conv.id,epoch??null),epoch??null);
    hasNewSpecial=known.some(r=>r.status==='completed'&&(Boolean(r.readingSummary&&(r.visibleMessageIds??[]).some(id=>!epoch?.basis_message_ids.includes(id)))||Boolean(r.wakeup&&(r.contextEpochId??null)===(epoch?.id??null)&&(r.visibleMessageIds??[]).some(id=>!epoch?.basis_message_ids.includes(id)))));
   }
   const activeGen=(await db.execute<{id:string}>(sql`SELECT id FROM generation WHERE conversation_id=${conv.id} AND status IN ('pending','running','streaming') LIMIT 1`)).rows[0]?.id;
   const pendingSend=await hasPendingUserSend(db,conv.id);
   let callBusy=false;
   try{
    callBusy=(await db.execute(sql`SELECT id FROM call_session_v1 WHERE conversation_id=${conv.id} AND (status='active' OR (status='ended' AND rotation_deferred AND post_call_text_rounds_completed<post_call_text_rounds_required)) LIMIT 1`)).rows.length>0;
   }catch{/* optional in minimal schema */}
   if(!hasNewTrigger&&!hasNewSpecial&&!activeGen&&!pendingSend){
    return{ok:false,no_new_chat:true,message:'当前周期暂无新的聊天内容，无需轮换'};
   }
   const latestCompletedGen=(await db.execute<{id:string}>(sql`SELECT id FROM generation WHERE conversation_id=${conv.id} AND status='completed' ORDER BY created_at DESC,id DESC LIMIT 1`)).rows[0]?.id??null;
   const title=(await conversationTitles(db,(await new UserAccountRepository(db).getPrimary())?.id,[conv]))[0]!.title||'新的一页';
   const shouldWait=Boolean(activeGen||pendingSend||callBusy);
   const status=shouldWait?'waiting':'queued';
   const stage=shouldWait?'waiting_chat_submission':'queued';
   const obs=observationPre&&observationPre.epoch_key===(epoch?.id??'initial')?observationPre:null;
   const id=ulid();
   const snapshot={auto_v1:true,trigger_source:'manual',retried_from_task_id:retryFrom?.id??null,manual_requested_at:now.toISOString(),binding_revision:c.binding_revision,skill,conversation_title:title,runtime_identity:runtimeIdentity(runtime),model:runtime.model,upper_user_seq:upper,previous_boundary:epoch?.boundary_user_seq??0,created_epoch:epoch?.id??null,trigger_generation_id:latestCompletedGen,observation:obs};
   const inserted=(await db.execute<RotationTask>(sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES(${id},${agent},${conv.id},'manual',${status},${stage},${epoch?.id??'initial'},${JSON.stringify(snapshot)}::jsonb) RETURNING *,target_day::text`)).rows[0]!;
   return{ok:true,deduplicated:false,task:this.dto(inserted),message:shouldWait?'已发起手动轮换，将等待当前聊天或通话结束后执行':'已发起手动上下文轮换'};
  });
 }
 async task(id:string,client:DbClient=this.db):Promise<RotationTask>{const r=(await client.execute<RotationTask>(sql`SELECT *,target_day::text FROM rotation_task_v1 WHERE id=${id}`)).rows[0];if(!r)throw new AppError('not_found',{message:'整理记录不存在'});return r;}
 async freeze(t:RotationTask):Promise<RangeSnapshot|null>{
  return this.db.transaction(async db=>{
   const conv=await new ConversationRepository(db).lockById(t.conversation_id);if(!conv||conv.deletedAt||conv.internalTaskId)throw new AppError('invalid_state',{message:'绑定聊天已不可用'});
   await db.execute(sql`SELECT id FROM rotation_task_v1 WHERE id=${t.id} FOR UPDATE`);const owner=await this.task(t.id,db);if(t.lease_token&&owner.lease_token!==t.lease_token)throw new AppError('invalid_state',{message:'整理租约已变化'});
   if(await hasPendingUserSend(db,conv.id))return null;
   const bounds=t.mode==='midnight'?dayBounds(t.target_day!):undefined;
   const source=(await db.execute<{id:string;conversation_seq:number;content:string;created_at:Date}>(sql`SELECT m.id,m.conversation_seq,m.content,m.created_at FROM message m WHERE m.conversation_id=${t.conversation_id} AND m.role='user' AND m.deleted_at IS NULL AND NOT m.hidden
    AND EXISTS(SELECT 1 FROM generation_message_link l WHERE l.message_id=m.id AND l.is_trigger)
    AND (${!bounds} OR (created_at>=${bounds?.start??new Date(0)} AND created_at<${bounds?.end??new Date(0)}))
    AND (${t.mode==='midnight'} OR (conversation_seq>${Number(t.snapshot.previous_boundary)} AND conversation_seq<=${Number(t.snapshot.upper_user_seq)})) ORDER BY conversation_seq`)).rows;
   const ids=source.map(m=>m.id);const inScope=ids.length?sql`m.id IN (${sql.join(ids.map(id=>sql`${id}`),sql`,`)})`:sql`false`;
   const active=await db.execute(sql`SELECT g.id FROM generation g JOIN generation_message_link l ON l.generation_id=g.id JOIN message m ON m.id=l.message_id WHERE g.conversation_id=${conv.id} AND g.status IN ('pending','running','streaming') AND l.is_trigger AND ${inScope} LIMIT 1`);
   if(active.rows.length)return null;
   let scopeIds=ids;if(isAutoV1Task(t)){const epochIds=await epochTriggerIds(db,conv.id);const eligible=(await db.execute<{id:string}>(sql`SELECT id FROM message WHERE conversation_id=${conv.id} AND role='user' AND deleted_at IS NULL AND conversation_seq<=${Number(t.snapshot.upper_user_seq)} ${epochIds?sql`AND id IN (${epochIds.length?sql.join(epochIds.map(id=>sql`${id}`),sql`, `):sql`NULL`})`:sql``}`)).rows;scopeIds=eligible.map(r=>r.id);}
   const known=await history(db).build(conv.id,undefined,scopeIds);const scope=new Set(scopeIds);
   const rounds=known.filter(r=>{const first=r.messages.find(m=>m.isTrigger);return (r.readingSummary||r.sharedReading)&&!!r.createdAt&&new Date(r.createdAt)<=new Date(String(t.created_at))||first&&(scope.has(first.messageId)||r.wakeup&&!!r.wakeupAt&&new Date(r.wakeupAt)<=new Date(String(t.created_at)));}).map(r=>({...r,triggerCreatedAt:new Date(r.wakeupAt??source.find(m=>m.id===r.messages.find(v=>v.isTrigger)?.messageId)?.created_at??String(t.snapshot.requested_at??new Date().toISOString())).toISOString()}));
   const sourceIds=[...new Set(rounds.flatMap(r=>r.visibleMessageIds??r.messages.map(m=>m.messageId)))];
   const range={rounds,source_ids:sourceIds,boundary_user_seq:Math.max(Number(t.snapshot.previous_boundary),...source.map(m=>m.conversation_seq)),frozen_at:new Date().toISOString(),...(bounds?{date_start:bounds.start.toISOString(),date_end:bounds.end.toISOString()}:{}),version:computeCcConfigHash(rounds)};
   if(Buffer.byteLength(JSON.stringify(range))>64*1024*1024)throw new AppError('validation_error',{message:'整理输入超过安全存储上限，未丢弃历史或轮换'});
   await db.execute(sql`UPDATE rotation_task_v1 SET range_snapshot=${JSON.stringify(range)}::jsonb,stage='range_frozen',updated_at=now() WHERE id=${t.id}`);return range;
  });
 }
 async assertValid(t:RotationTask){const c=await this.config(t.agent_id);if(c.binding_revision!==t.snapshot.binding_revision||c.conversation_id!==t.conversation_id)throw new AppError('invalid_state',{message:'整理绑定已变化'});const v=await this.validate(t.agent_id,c);if(v.skill.version!==record(t.snapshot.skill).version||runtimeIdentity(v.runtime)!==t.snapshot.runtime_identity)throw new AppError('version_conflict',{message:'整理 Skill、记忆或模型配置已变化'});return v;}
 async assertAutoRangeCurrent(t:RotationTask,db:DbClient){
  if(!isAutoV1Task(t)||!t.range_snapshot)return;
  const frozen=t.range_snapshot.rounds,ids=frozen.flatMap(r=>r.messages.filter(m=>m.isTrigger).map(m=>m.messageId));
  const current=(await history(db).build(t.conversation_id,undefined,ids)).filter(r=>!(r.readingSummary||r.sharedReading||r.wakeup)||!!r.createdAt&&new Date(r.createdAt)<=new Date(String(t.created_at)));
  const signature=(rounds:HistoryRound[])=>computeCcConfigHash(rounds.map(r=>({generationId:r.generationId,status:r.status,visibleMessageIds:r.visibleMessageIds,messages:r.messages})));
  if(signature(current)!==signature(frozen))throw new AppError('version_conflict',{message:'冻结范围内消息已编辑、删除或切换回复版本；草稿未发布，原周期保留'});
 }
 dto(t:RotationTask){const{snapshot:_,range_snapshot:__,finish_snapshot:___,lease_until:____,lease_token:_____,...safe}=t;void _;void __;void ___;void ____;void _____;const autoV1=isAutoV1Task(t);return{...safe,auto_v1:autoV1,trigger_source:t.snapshot.trigger_source??t.mode,retried_from_task_id:t.snapshot.retried_from_task_id??null,conversation_title:t.snapshot.conversation_title??null,model:t.snapshot.model??null,observation:t.snapshot.observation??null,execution_mode:t.snapshot.execution_mode??null,fallback_reason:t.snapshot.fallback_reason??null,proposal_count:t.proposal_count??0,...(typeof t.error_code==='string'&&(MAINTENANCE_MESSAGES[t.error_code]||(autoV1&&AUTO_FAILURE_MESSAGES[t.error_code]))?{error_message:MAINTENANCE_MESSAGES[t.error_code]??AUTO_FAILURE_MESSAGES[t.error_code]}:{})};}
 async runs(agent:string,before?:string){const rows=(await this.db.execute<RotationTask>(sql`SELECT *, (SELECT count(*)::int FROM memory_review_v1 r WHERE r.task_id=rotation_task_v1.id) AS proposal_count FROM rotation_task_v1 WHERE agent_id=${agent} AND (${!before} OR id<${before??''}) ORDER BY id DESC LIMIT 31`)).rows;return{runs:rows.slice(0,30).map(t=>this.dto(t)),next_cursor:rows.length>30?rows[29]?.id:null};}
 async cancel(agent:string,id:string){const t=await this.task(id);if(t.agent_id!==agent)throw new AppError('not_found',{message:'整理记录不存在'});await this.db.execute(sql`UPDATE rotation_task_v1 SET cancel_requested=true,status=CASE WHEN status='running' THEN status ELSE 'cancelled' END,stage=CASE WHEN status='running' THEN 'cancelling' ELSE 'cancelled' END,updated_at=now() WHERE id=${id} AND status IN ('queued','waiting','running','retry_wait')`);}
 async complete(t:RotationTask){
  await this.assertValid(t);const epochId=await this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${t.agent_id} FOR UPDATE`);
   const conv=await new ConversationRepository(db).lockById(t.conversation_id);if(!conv||conv.deletedAt)throw new AppError('invalid_state',{message:'绑定聊天已删除'});
   await db.execute(sql`SELECT id FROM rotation_task_v1 WHERE id=${t.id} FOR UPDATE`);const locked=await this.task(t.id,db);if(locked.cancel_requested||locked.status!=='running')throw new AppError('invalid_state',{message:'整理任务已取消'});
   const c=await this.config(t.agent_id,db);if(c.binding_revision!==t.snapshot.binding_revision||c.conversation_id!==t.conversation_id)throw new AppError('version_conflict',{message:'轮换绑定已变化'});
   if(t.lease_token&&locked.lease_token!==t.lease_token)throw new AppError('invalid_state',{message:'整理租约已变化'});
   await db.execute(sql`SELECT agent_id FROM agent_settings_v03 WHERE agent_id=${t.agent_id} FOR SHARE`);
   await db.execute(sql`SELECT id FROM runtime_config WHERE agent_id=${t.agent_id} FOR SHARE`);
   await db.execute(sql`SELECT id FROM skill_package_v1 WHERE id=${c.skill_id} FOR SHARE`);
   await db.execute(sql`SELECT agent_id FROM agent_skill_v1 WHERE agent_id=${t.agent_id} AND skill_id=${c.skill_id} FOR SHARE`);
   const v=await this.validate(t.agent_id,c,db);if(runtimeIdentity(v.runtime)!==t.snapshot.runtime_identity)throw new AppError('version_conflict',{message:'模型配置已变化'});
   const range=locked.range_snapshot!;
   const activeEpoch=await currentEpoch(db,conv.id),boundary=Math.max(activeEpoch?.boundary_user_seq??0,range.boundary_user_seq),autoV1=isAutoV1Task(t);
   if(autoV1&&(activeEpoch?.id??null)!==(t.snapshot.created_epoch??null))throw new AppError('version_conflict',{message:'原聊天周期已变化，草稿未发布且未重复轮换'});
   await this.assertAutoRangeCurrent(t,db);
   let epochId:string|null=null;
   const hasNew=range.source_ids.length>0&&(range.boundary_user_seq>(activeEpoch?.boundary_user_seq??0)||autoV1&&range.rounds.some(r=>r.readingSummary&&(r.visibleMessageIds??[]).some(id=>!activeEpoch?.basis_message_ids.includes(id))||r.wakeup&&(r.contextEpochId??null)===(activeEpoch?.id??null)&&(r.visibleMessageIds??[]).some(id=>!activeEpoch?.basis_message_ids.includes(id))));
   await db.execute(sql`UPDATE memory_review_v1 SET status='pending' WHERE task_id=${t.id} AND status='draft'`);
   if(hasNew){
    const recent=(await db.execute<{id:string}>(sql`SELECT id FROM message WHERE conversation_id=${conv.id} AND role='user' AND deleted_at IS NULL AND conversation_seq<=${boundary} ORDER BY conversation_seq DESC LIMIT 60`)).rows.map(r=>r.id);
    const candidates=(autoV1?range.rounds:await history(db).build(conv.id,undefined,recent)).filter(r=>r.status==='completed');const selectedIds=candidates.flatMap(r=>r.visibleMessageIds??r.messages.map(m=>m.messageId)).slice(-30),selected=new Set(selectedIds);
    const retainedReadingTasks=new Set(candidates.filter(r=>r.readingSummary&&selected.has(r.readingSummary.messageId)).map(r=>r.readingTaskId));
    const gens=candidates.filter(r=>(r.visibleMessageIds??r.messages.map(m=>m.messageId)).some(id=>selected.has(id))||r.sharedReading&&retainedReadingTasks.has(r.readingTaskId)).map(r=>r.generationId);
    epochId=ulid();await db.execute(sql`INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES(${epochId},${conv.id},${(activeEpoch as unknown as {ordinal?:number})?.ordinal?Number((activeEpoch as unknown as {ordinal:number}).ordinal)+1:1},${boundary},${JSON.stringify(gens)}::jsonb,${JSON.stringify(selectedIds)}::jsonb,${t.id})`);
    await db.execute(sql`UPDATE conversation SET current_epoch_id=${epochId},updated_at=now() WHERE id=${conv.id}`);
    await db.execute(sql`UPDATE kiro_session_binding SET kiro_session_id=NULL,process_id=NULL,status='invalidated',last_message_id=NULL,updated_at=now() WHERE conversation_id=${conv.id} AND active_generation_id IS NULL`);
   }
   await db.execute(sql`UPDATE rotation_task_v1 SET status=${range.source_ids.length?'completed':'no_new_chat'},stage=${epochId?'rotated':range.source_ids.length?'covered_by_current_epoch':'no_new_chat'},proposal_saved=true,rotation_saved=${!!epochId},epoch_id=${epochId},lease_until=NULL,finished_at=now(),updated_at=now() WHERE id=${t.id}`);
   return epochId;
  });
  if(epochId)await this.onEpochRotated?.(t.conversation_id);
  return epochId;
 }
 async schedule(now=new Date()){
  const today=beijingDay(now),configs=(await this.db.execute<RotationConfig>(sql`SELECT *,next_target_day::text FROM rotation_config_v1 WHERE enabled AND next_target_day<${today}::date ORDER BY agent_id LIMIT 20`)).rows;
  for(const c of configs){
   try{await this.enqueue(c.agent_id,'midnight',c.next_target_day!,now);await this.db.execute(sql`UPDATE rotation_config_v1 SET next_target_day=${shiftDay(c.next_target_day!,1)}::date WHERE agent_id=${c.agent_id} AND next_target_day=${c.next_target_day}::date AND binding_revision=${c.binding_revision}`);}
   catch(error){
    // Transient database failures leave the cursor intact for the next bounded scan.
    if(!(error instanceof AppError))throw error;
    await this.db.transaction(async db=>{
     await db.execute(sql`SELECT id FROM ai_actor WHERE id=${c.agent_id} FOR UPDATE`);
     const current=await this.config(c.agent_id,db);if(!current.enabled||current.binding_revision!==c.binding_revision)return;
     if(!c.conversation_id)return;
     await db.execute(sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,target_day,status,stage,error_code,snapshot,finished_at) VALUES(${ulid()},${c.agent_id},${c.conversation_id},'midnight',${c.next_target_day}::date,'failed','configuration_invalid',${error.code},${JSON.stringify({binding_revision:c.binding_revision})}::jsonb,now()) ON CONFLICT DO NOTHING`);
     await db.execute(sql`UPDATE rotation_config_v1 SET next_target_day=${shiftDay(c.next_target_day!,1)}::date,updated_at=now() WHERE agent_id=${c.agent_id} AND binding_revision=${c.binding_revision}`);
    });
   }
  }
 }
}
