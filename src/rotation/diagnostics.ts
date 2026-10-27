import{sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import{AppError}from'../errors/AppError.js';
import type{MaintenanceDiagnostics,MaintenanceRoundDiagnostic}from'../events/types.js';
const count=(v:unknown):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null;
const object=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
/** Strict allowlist: no prompts, text, reasoning, parameters, URLs or provider messages. */
export function safeMaintenanceDiagnostics(value:unknown):MaintenanceDiagnostics{
 const d=object(value),rounds=Array.isArray(d.rounds)?d.rounds.slice(0,24):[];
 return{version:1,output_limit:count(d.output_limit),rounds:rounds.map(v=>{const r=object(v);return{finish_reason:r.finish_reason===null||r.finish_reason===undefined?null:['stop','length','tool_calls','content_filter','error','max_tokens','sensitive','model_context_window_exceeded','network_error'].includes(String(r.finish_reason))?String(r.finish_reason):'unknown',output_tokens:count(r.output_tokens),reasoning_tokens:count(r.reasoning_tokens),body_characters:count(r.body_characters)??0,tool_call_count:count(r.tool_call_count)??0}as MaintenanceRoundDiagnostic;})};
}
export async function maintenanceDiagnostics(db:DbClient,generationId:string|null){
 if(!generationId)return{...safeMaintenanceDiagnostics(null),body_characters:0,tool_call_count:0,output_tokens:null,reasoning_tokens:null};
 const event=(await db.execute(sql`SELECT payload FROM generation_event WHERE generation_id=${generationId} AND event_type='generation.completed' ORDER BY seq DESC LIMIT 1`)).rows[0];
 const payload=object(event?.payload),usage=object(payload.usage);
 const diag=safeMaintenanceDiagnostics(payload.maintenance_diagnostics);
 if(diag.output_limit===null){const g=(await db.execute(sql`SELECT runtime_snapshot#>'{context_policy,budget,outputReserve}' AS output_limit FROM generation WHERE id=${generationId}`)).rows[0];diag.output_limit=count(g?.output_limit);}
 const calls=Number((await db.execute(sql`SELECT count(*)::int AS n FROM tool_call WHERE generation_id=${generationId}`)).rows[0]?.n??0);
 const body=Number((await db.execute(sql`SELECT coalesce(sum(length(payload->>'delta')),0)::int AS n FROM generation_event WHERE generation_id=${generationId} AND event_type='text.delta'`)).rows[0]?.n??0);
 return{...diag,body_characters:body,tool_call_count:calls,output_tokens:count(usage.outputTokens),reasoning_tokens:count(usage.reasoningTokens)};
}
export function assertMaintenanceOutput(d:MaintenanceDiagnostics,hasFinish:boolean){
 const last=d.rounds.at(-1);
 if(last&&(last.finish_reason==='length'||last.finish_reason==='max_tokens'||(!hasFinish&&d.output_limit!==null&&last.output_tokens!==null&&last.output_tokens>=d.output_limit)))throw new AppError('maintenance_output_exhausted',{message:'Maintenance output budget exhausted before successful completion',userMessage:'模型输出额度不足，未完成记忆整理'});
 if(!hasFinish)throw new AppError('maintenance_finish_missing',{message:'Missing persisted maintenance_finish',userMessage:'模型未通过完成工具保存整理结果，未执行轮换'});
}
export const MAINTENANCE_MESSAGES:Record<string,string>={context_budget_exceeded:'整理输入及工具结果超过本轮上下文预算；未轮换，请调整可靠的模型窗口或缩小范围后重试',maintenance_output_exhausted:'模型输出额度不足，未完成记忆整理',maintenance_finish_missing:'模型未通过完成工具保存整理结果，未执行轮换',maintenance_skill_unread:'模型没有实际读取指定 Skill，未执行轮换'};

export const AUTO_FAILURE_MESSAGES:Record<string,string>={timeout:'后台整理超过单段时限；对应进程已请求停止，原周期保留，不自动重复扣费',tool_error:'后台有未完成、取消或未解决的写工具错误；草稿未发布，原周期保留',stream_interrupted:'后台运行被中断或重启恢复时无法确认完成；原周期保留，不自动重跑',provider_error:'模型未正常结束或缺少可靠的正常结束信息；未执行轮换',version_conflict:'模型、Skill、绑定或目标版本已变化；原周期保留',invalid_state:'当前绑定、Session 或任务状态不满足安全整理条件；原周期保留'};
