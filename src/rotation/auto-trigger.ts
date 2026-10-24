import {sql} from 'drizzle-orm';
import {GenerationRepository,ConversationRepository,UserAccountRepository} from '../repository/index.js';
import {estimateTokens,estimateMessageTokens} from '../context/truncation.js';
import {resolveContextBudget,maintenanceToolGrowthReserve,type ContextBudget} from '../context/budget.js';
import {epochTriggerIds,currentEpoch} from './epoch.js';
import {history,runtimeIdentity,type RotationService} from './service.js';
import {conversationTitles} from '../chat/conversation-title.js';
import type {RuntimeSnapshot} from '../chat/types.js';
import {ulid} from '../types/ulid.js';

export const AUTO_THRESHOLD=50000;
export function rotationThreshold(budget:Pick<ContextBudget,'inputTokens'>):number{return Math.max(1,Math.min(AUTO_THRESHOLD,Math.floor(budget.inputTokens*.8)));}
export interface AutoObservation {generation_id:string;epoch_key:string;tokens:number;threshold:number;default_threshold:number;source:'server-estimate';window_source:string;truncated_before_trigger:boolean;basis_tokens:number;blocked_reason?:'retained_basis_at_threshold'|'configuration_unavailable';observed_at:string}
/** Current effective epoch, not cumulative invoice usage. CLI result usage is aggregated over calls,
 * so it is deliberately not presented as current native Session occupancy. */
export async function measureContext(service:RotationService,conversationId:string):Promise<AutoObservation|null>{
 const gen=(await service.db.execute<{id:string}&Record<string,unknown>>(sql`SELECT id FROM generation WHERE conversation_id=${conversationId} AND status='completed' ORDER BY created_at DESC,id DESC LIMIT 1`)).rows[0];
 if(!gen)return null;
 const row=await new GenerationRepository(service.db).findById(gen.id);if(!row)return null;
 const snap=row.runtimeSnapshot as RuntimeSnapshot,epoch=await currentEpoch(service.db,conversationId);
 const rounds=await history(service.db).build(conversationId,undefined,await epochTriggerIds(service.db,conversationId));
 const budget=snap.context_policy?.budget??resolveContextBudget({runtimeType:snap.runtime_type,model:snap.model,params:snap.params??{},capabilities:snap.capabilities??{},tools:snap.tools??[]});
 let safeBudget=budget,unavailable=false;
 if(service.inspectMaintenanceBudget&&row.agentId){try{const maintenance=await service.inspectMaintenanceBudget(row.agentId);safeBudget={...budget,inputTokens:Math.max(1,Math.min(budget.inputTokens,maintenance.inputTokens-maintenanceToolGrowthReserve(maintenance.inputTokens)-512))};}catch{unavailable=true;}}
 const basisTokens=epoch?estimateTokens(row.systemPromptSnapshot)+rounds.filter(r=>epoch.basis_generation_ids.includes(r.generationId)).reduce((n,r)=>n+r.messages.reduce((m,v)=>m+estimateMessageTokens(v),0),0):0;
 const tokens=estimateTokens(row.systemPromptSnapshot)+rounds.reduce((n,r)=>n+r.messages.reduce((m,v)=>m+estimateMessageTokens(v),0),0);
 return{basis_tokens:basisTokens,...(unavailable?{blocked_reason:'configuration_unavailable' as const}:{}),...(epoch&&basisTokens>=rotationThreshold(safeBudget)?{blocked_reason:'retained_basis_at_threshold' as const}:{}),generation_id:row.id,epoch_key:epoch?.id??'initial',tokens,threshold:rotationThreshold(safeBudget),default_threshold:AUTO_THRESHOLD,source:'server-estimate',window_source:budget.source,truncated_before_trigger:Number(snap.context_policy?.truncatedMessageCount??0)>0,observed_at:new Date().toISOString()};
}
export async function observeCompleted(service:RotationService,generationId:string):Promise<void>{
 const g=await new GenerationRepository(service.db).findById(generationId);if(!g||g.status!=='completed'||!g.agentId)return;
 const conv=await new ConversationRepository(service.db).findById(g.conversationId);if(!conv||conv.internalTaskId||conv.deletedAt)return;
 const c=await service.config(g.agentId);if(c.conversation_id!==conv.id)return;
 const observation=await measureContext(service,conv.id);if(!observation||observation.generation_id!==g.id)return;
 await service.db.transaction(async db=>{
  await db.execute(sql`SELECT id FROM ai_actor WHERE id=${g.agentId} FOR UPDATE`);
  const saved=await service.config(g.agentId!,db);if(saved.conversation_id!==conv.id||saved.binding_revision!==c.binding_revision)return;
  await new ConversationRepository(db).lockById(conv.id);
  const epoch=await currentEpoch(db,conv.id);if((epoch?.id??'initial')!==observation.epoch_key)return;
  // No background fork while normal output/session capture is still active.
  if((await db.execute(sql`SELECT id FROM generation WHERE conversation_id=${conv.id} AND status IN ('pending','running','streaming') LIMIT 1`)).rows.length)return;
  await db.execute(sql`UPDATE rotation_config_v1 SET auto_observation=${JSON.stringify(observation)}::jsonb WHERE agent_id=${g.agentId}`);
  if(observation.blocked_reason||!saved.auto_enabled||observation.tokens<observation.threshold)return;
  const upper=Number((await db.execute(sql`SELECT max(m.conversation_seq)::int AS n FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=${g.id} AND l.is_trigger`)).rows[0]?.n??0);
  if(upper<=Number(epoch?.boundary_user_seq??0))return;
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
