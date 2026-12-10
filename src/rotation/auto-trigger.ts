import {sql} from 'drizzle-orm';
import {GenerationRepository,GenerationUsageRepository,ConversationRepository,UserAccountRepository,KiroSessionBindingRepository,KiroGenerationRunRepository} from '../repository/index.js';
import {estimateTokens,estimateMessageTokens} from '../context/truncation.js';
import {resolveContextBudget,maintenanceToolGrowthReserve,type ContextBudget} from '../context/budget.js';
import {epochTriggerIds,currentEpoch} from './epoch.js';
import {history,runtimeIdentity,type RotationService} from './service.js';
import {conversationTitles} from '../chat/conversation-title.js';
import type {RuntimeSnapshot} from '../chat/types.js';
import {ulid} from '../types/ulid.js';

export const DEFAULT_MESSAGE_INTERVAL=130;
/** Safe proactive context threshold (70%) well below kiro-cli 3.8.0's 80% native summarizationThreshold. */
export const KIRO_CONTEXT_USAGE_ROTATION_THRESHOLD_PERCENT=70;
export function rotationThreshold(budget:Pick<ContextBudget,'inputTokens'>):number{return Math.max(1,Math.floor(budget.inputTokens*.8));}
export interface AutoObservation {generation_id:string;epoch_key:string;message_count:number;new_message_count:number;new_message_interval:number;latest_user_seq:number;message_interval:number;trigger_reason?:'message_count'|'context_window';tokens:number;threshold:number;context_usage_percent?:number;context_usage_threshold_percent?:number;source:'server-estimate'|'claude-message-usage'|'kiro-context-usage-percent';window_source:string;window_tokens:number;input_budget:number;upstream_input_reference?:number;truncated_before_trigger:boolean;basis_tokens:number;blocked_reason?:'retained_basis_at_threshold'|'configuration_unavailable';rotation_deferred?:boolean;deferred_trigger_reason?:'message_count'|'context_window';post_call_text_rounds_completed?:number;post_call_text_rounds_required?:number;observed_at:string}
/** Current effective epoch, not cumulative invoice usage. CLI result usage is aggregated over calls,
 * so it is deliberately not presented as current native Session occupancy. */
export async function measureContext(service:RotationService,conversationId:string):Promise<AutoObservation|null>{
 const gen=(await service.db.execute<{id:string}&Record<string,unknown>>(sql`SELECT id FROM generation WHERE conversation_id=${conversationId} AND status='completed' ORDER BY created_at DESC,id DESC LIMIT 1`)).rows[0];
 if(!gen)return null;
 const row=await new GenerationRepository(service.db).findById(gen.id);if(!row)return null;
 const snap=row.runtimeSnapshot as RuntimeSnapshot,epoch=await currentEpoch(service.db,conversationId);
 const rounds=await history(service.db).build(conversationId,undefined,await epochTriggerIds(service.db,conversationId,epoch??null),epoch??null);
 const config=await service.config(row.agentId!);
 const messageIds=[...new Set(rounds.filter(r=>r.status==='completed').flatMap(r=>r.visibleMessageIds??[]))];
 const retained=new Set(epoch?.basis_message_ids??[]);
 const eligible=messageIds.length?(await service.db.execute<{id:string;conversation_seq:number;role:string}>(sql`SELECT id,conversation_seq,role FROM message WHERE conversation_id=${conversationId} AND id IN (${sql.join(messageIds.map(id=>sql`${id}`),sql`,`)}) AND deleted_at IS NULL AND NOT hidden AND role IN ('user','assistant')`)).rows:[];
 const messageCount=eligible.filter(m=>!epoch||retained.has(m.id)||m.conversation_seq>epoch.boundary_user_seq).length;
 const messageInterval=config.message_interval??DEFAULT_MESSAGE_INTERVAL;
 const newMessageInterval=messageInterval-30;
 const newMessageCount=messageCount-eligible.filter(m=>retained.has(m.id)).length;
 const savedBudget=snap.context_policy?.budget;
 const budget=savedBudget&&savedBudget.source!=='conservative-fallback'?savedBudget:resolveContextBudget({baseUrl:snap.base_url,runtimeType:snap.runtime_type,model:snap.model,params:snap.params??{},capabilities:snap.capabilities??{},tools:snap.tools??[]});
 let safeBudget=budget,unavailable=false;
 if(service.inspectMaintenanceBudget&&row.agentId){try{const maintenance=await service.inspectMaintenanceBudget(row.agentId);safeBudget={...budget,inputTokens:Math.max(1,Math.min(budget.inputTokens,maintenance.inputTokens-maintenanceToolGrowthReserve(maintenance.inputTokens)-512))};}catch{unavailable=true;}}
 const overhead=budget.toolReserve??0;
 const basisTokens=epoch?overhead+estimateTokens(row.systemPromptSnapshot)+rounds.filter(r=>epoch.basis_generation_ids.includes(r.generationId)).reduce((n,r)=>n+r.messages.reduce((m,v)=>m+estimateMessageTokens(v),0),0):0;
 const estimate=overhead+estimateTokens(row.systemPromptSnapshot)+rounds.reduce((n,r)=>n+r.messages.reduce((m,v)=>m+estimateMessageTokens(v),0),0);
 const sample=(snap as unknown as {native_context_usage?:{source?:string;input_tokens?:number;output_tokens?:number}}).native_context_usage;
 const native=snap.runtime_type==='external'&&(snap.context_epoch_id??null)===(epoch?.id??null)&&sample?.source==='claude-message-usage'&&Number.isSafeInteger(sample.input_tokens)&&Number(sample.input_tokens)>0&&Number.isSafeInteger(sample.output_tokens)&&Number(sample.output_tokens)>=0&&Number.isSafeInteger(Number(sample.input_tokens)+Number(sample.output_tokens));
 const usage=(snap.runtime_type==='external'&&!native)||snap.runtime_type==='kiro-cli'?await new GenerationUsageRepository(service.db).getByGeneration(row.id):undefined;
 let kiroPercentValid=false;
 let kiroPercent:number|undefined;
 if(snap.runtime_type==='kiro-cli'&&(snap.context_epoch_id??null)===(epoch?.id??null)&&(snap as unknown as {native_context_visibility?:string}).native_context_visibility!=='compacted-unverified'&&usage?.contextUsagePercent!=null&&Number.isFinite(usage.contextUsagePercent)&&usage.contextUsagePercent>0){
  const kiroBinding=await new KiroSessionBindingRepository(service.db).findByConversation(conversationId);
  const kiroRun=await new KiroGenerationRunRepository(service.db).findByGeneration(row.id);
  if(kiroBinding?.kiroSessionId&&!['invalidated','failed'].includes(kiroBinding.status)&&(kiroBinding.contextEpochId??null)===(epoch?.id??null)&&kiroRun?.resolvedSessionId===kiroBinding.kiroSessionId){
   kiroPercentValid=true;
   kiroPercent=Number(usage.contextUsagePercent);
  }
 }
 const tokens=native?Number(sample!.input_tokens)+Number(sample!.output_tokens):estimate;
 const threshold=rotationThreshold(safeBudget);
 const contextHit=kiroPercentValid?kiroPercent!>=KIRO_CONTEXT_USAGE_ROTATION_THRESHOLD_PERCENT:tokens>=threshold;
 const triggerReason=newMessageCount>=newMessageInterval?'message_count' as const:contextHit?'context_window' as const:undefined;
 return{latest_user_seq:Math.max(0,...eligible.filter(m=>m.role==='user').map(m=>m.conversation_seq)),message_count:messageCount,new_message_count:newMessageCount,new_message_interval:newMessageInterval,message_interval:messageInterval,...(triggerReason?{trigger_reason:triggerReason}:{}),window_tokens:budget.windowTokens,input_budget:budget.inputTokens,...(!kiroPercentValid&&usage?.inputTokens!=null?{upstream_input_reference:usage.inputTokens}:{}),...(kiroPercentValid?{context_usage_percent:kiroPercent,context_usage_threshold_percent:KIRO_CONTEXT_USAGE_ROTATION_THRESHOLD_PERCENT}:{}),basis_tokens:basisTokens,...(unavailable?{blocked_reason:'configuration_unavailable' as const}:{}),...(epoch&&basisTokens>=rotationThreshold(safeBudget)?{blocked_reason:'retained_basis_at_threshold' as const}:{}),generation_id:row.id,epoch_key:epoch?.id??'initial',tokens,threshold:rotationThreshold(safeBudget),source:native?'claude-message-usage':kiroPercentValid?'kiro-context-usage-percent':'server-estimate',window_source:budget.source,truncated_before_trigger:Number(snap.context_policy?.truncatedMessageCount??0)>0,observed_at:new Date().toISOString()};
}
export async function observeCompleted(service:RotationService,generationId:string):Promise<void>{
 const g=await new GenerationRepository(service.db).findById(generationId);if(!g||g.status!=='completed'||!g.agentId)return;
 const reading=(g.runtimeSnapshot as RuntimeSnapshot).reading;if(reading&&!(await service.db.execute(sql`SELECT id FROM reading_task_v1 WHERE id=${reading.taskId} AND status='delivered' AND summary_generation_id=${g.id}`)).rows.length)return;
 const conv=await new ConversationRepository(service.db).findById(g.conversationId);if(!conv||conv.internalTaskId||conv.deletedAt)return;
 const c=await service.config(g.agentId);if(c.conversation_id!==conv.id)return;
 const observation=await measureContext(service,conv.id);if(!observation||observation.generation_id!==g.id)return;
 await service.db.transaction(async db=>{
  await db.execute(sql`SELECT id FROM ai_actor WHERE id=${g.agentId} FOR UPDATE`);
  const saved=await service.config(g.agentId!,db);if(saved.conversation_id!==conv.id||saved.binding_revision!==c.binding_revision)return;
  if((saved.message_interval??DEFAULT_MESSAGE_INTERVAL)!==observation.message_interval)return;
  await new ConversationRepository(db).lockById(conv.id);
  const epoch=await currentEpoch(db,conv.id);if((epoch?.id??'initial')!==observation.epoch_key)return;
  // No background fork while normal output/session capture is still active.
  if((await db.execute(sql`SELECT id FROM generation WHERE conversation_id=${conv.id} AND status IN ('pending','running','streaming') LIMIT 1`)).rows.length)return;
  const snap=g.runtimeSnapshot as RuntimeSnapshot;
  const wake=snap.wakeup;
  const previous = saved.auto_observation as AutoObservation | null;
  const deferredTrigger = snap.runtime_type === 'kiro-cli'
    ? (previous?.epoch_key === observation.epoch_key ? previous.deferred_trigger_reason : undefined) ??
      (snap.call && !observation.blocked_reason ? observation.trigger_reason : undefined)
    : undefined;
  let activeCallId:string|undefined;
  let deferredCall:{id:string;post_call_text_rounds_required:number;post_call_text_rounds_completed:number;post_call_generation_ids:string[];deferred_epoch_key:string|null}|undefined;
  try{
    activeCallId=(await db.execute<{id:string}>(sql`SELECT id FROM call_session_v1 WHERE conversation_id=${conv.id} AND status='active' LIMIT 1 FOR UPDATE`)).rows[0]?.id;
    if(!activeCallId){
      deferredCall=(await db.execute<{id:string;post_call_text_rounds_required:number;post_call_text_rounds_completed:number;post_call_generation_ids:string[];deferred_epoch_key:string|null}>(sql`SELECT id,post_call_text_rounds_required,post_call_text_rounds_completed,post_call_generation_ids,deferred_epoch_key FROM call_session_v1 WHERE conversation_id=${conv.id} AND status='ended' AND rotation_deferred=true ORDER BY ended_at DESC,id DESC LIMIT 1 FOR UPDATE`)).rows[0];
    }
  }catch{/* call_session_v1 optional in legacy mocks */}
  if(activeCallId){
    if(!observation.blocked_reason&&saved.auto_enabled&&observation.trigger_reason){
      await db.execute(sql`UPDATE call_session_v1 SET rotation_deferred=true,deferred_epoch_key=${observation.epoch_key},post_call_text_rounds_required=2,updated_at=now() WHERE id=${activeCallId}`);
      observation.rotation_deferred=true;
      observation.post_call_text_rounds_required=2;
      observation.post_call_text_rounds_completed=0;
    }
    if (snap.runtime_type === 'kiro-cli' && saved.auto_enabled) {
      observation.deferred_trigger_reason = deferredTrigger ?? (!observation.blocked_reason ? observation.trigger_reason : undefined);
    }
    await db.execute(sql`UPDATE rotation_config_v1 SET auto_observation=${JSON.stringify(observation)}::jsonb WHERE agent_id=${g.agentId}`);
    return;
  }
  if(deferredCall){
    if(deferredCall.deferred_epoch_key&&deferredCall.deferred_epoch_key!==observation.epoch_key){
      await db.execute(sql`UPDATE call_session_v1 SET rotation_deferred=false,updated_at=now() WHERE id=${deferredCall.id}`);
    }else{
      const isVoice = snap.runtime_type === 'kiro-cli' && snap.context_messages?.some(message =>
        message.isTrigger && message.parts?.some(part => part.type === 'derived_text' && part.source === 'audio' && part.metadata?.voice_input_v1 === true));
      const isNormalTextRound=!wake&&!reading&&!snap.call&&!isVoice&&!(snap.runtime_type==='kiro-cli'&&g.parentGenerationId);
      const seenGens=Array.isArray(deferredCall.post_call_generation_ids)?[...deferredCall.post_call_generation_ids]:[];
      let completedRounds=Number(deferredCall.post_call_text_rounds_completed??0);
      const requiredRounds=Math.max(2,Number(deferredCall.post_call_text_rounds_required||2));
      if(isNormalTextRound&&!seenGens.includes(g.id)){
        seenGens.push(g.id);
        completedRounds+=1;
        await db.execute(sql`UPDATE call_session_v1 SET post_call_generation_ids=${JSON.stringify(seenGens)}::jsonb,post_call_text_rounds_completed=${completedRounds},updated_at=now() WHERE id=${deferredCall.id}`);
      }
      if(completedRounds<requiredRounds){
        observation.rotation_deferred=true;
        observation.deferred_trigger_reason = deferredTrigger;
        observation.post_call_text_rounds_required=requiredRounds;
        observation.post_call_text_rounds_completed=completedRounds;
        await db.execute(sql`UPDATE rotation_config_v1 SET auto_observation=${JSON.stringify(observation)}::jsonb WHERE agent_id=${g.agentId}`);
        return;
      }
      await db.execute(sql`UPDATE call_session_v1 SET rotation_deferred=false,updated_at=now() WHERE id=${deferredCall.id}`);
      if (!observation.trigger_reason && deferredTrigger) observation.trigger_reason = deferredTrigger;
    }
  }
  await db.execute(sql`UPDATE rotation_config_v1 SET auto_observation=${JSON.stringify(observation)}::jsonb WHERE agent_id=${g.agentId}`);
  if(observation.blocked_reason||!saved.auto_enabled||!observation.trigger_reason)return;
  const upper=observation.latest_user_seq;
  if(upper<=Number(epoch?.boundary_user_seq??0)&&!wake&&!reading)return;
  let valid;try{valid=await service.validate(g.agentId!,saved,db);}catch{observation.blocked_reason='configuration_unavailable';await db.execute(sql`UPDATE rotation_config_v1 SET auto_observation=${JSON.stringify(observation)}::jsonb WHERE agent_id=${g.agentId}`);return;}
  const title=(await conversationTitles(db,(await new UserAccountRepository(db).getPrimary())?.id,[conv]))[0]!.title||'新的一页';
  const snapshot={auto_v1:true,binding_revision:saved.binding_revision,skill:valid.skill,conversation_title:title,runtime_identity:runtimeIdentity(valid.runtime),model:valid.runtime.model,upper_user_seq:upper,previous_boundary:epoch?.boundary_user_seq??0,created_epoch:epoch?.id??null,trigger_generation_id:g.id,observation};
  await db.execute(sql`INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,trigger_epoch_key,snapshot) VALUES(${ulid()},${g.agentId},${conv.id},'auto',${observation.epoch_key},${JSON.stringify(snapshot)}::jsonb) ON CONFLICT DO NOTHING`);
 });
}
/** Startup/callback recovery uses the same persisted uniqueness, never creates another paid retry. */
export async function scanAuto(service:RotationService):Promise<void>{
 const rows=(await service.db.execute<{id:string}&Record<string,unknown>>(sql`SELECT g.id FROM rotation_config_v1 c JOIN LATERAL(SELECT id FROM generation WHERE conversation_id=c.conversation_id AND status='completed' ORDER BY created_at DESC,id DESC LIMIT 1)g ON true WHERE c.auto_enabled AND (c.auto_observation->>'generation_id') IS DISTINCT FROM g.id ORDER BY c.agent_id LIMIT 20`)).rows;
 for(const r of rows)await observeCompleted(service,r.id);
}
