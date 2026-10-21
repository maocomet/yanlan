import {sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import type{ToolRegistry}from'../tools/registry.js';
import type{RuntimeToolDeclaration}from'../runtime/types.js';
import{createHash}from'node:crypto';
export const HISTORY_TOOL_DECLARATIONS:RuntimeToolDeclaration[]=[{name:'read_history_result',description:'只读分页获取本会话既有工具的完整历史结果，不重新执行工具，不代表实时状态。offset/limit按Unicode字符计。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',properties:{tool_call_id:{type:'string',pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:1600}},required:['tool_call_id'],additionalProperties:false}}];
export function registerHistoryTools(registry:ToolRegistry,db:DbClient):void{
 registry.registerBuiltin('read_history_result',async(req,ctx)=>{
  const p=req.arguments as Record<string,unknown>|null;
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['tool_call_id','offset','limit'].includes(k))||typeof p.tool_call_id!=='string'||!ctx.agentId)return{status:'failed',error:{code:'tool_error',message:'Invalid history read'}};
  const offset=p.offset??0,limit=p.limit??1200;
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(limit)||Number(offset)<0||Number(limit)<1||Number(limit)>1600)return{status:'failed',error:{code:'tool_error',message:'Invalid history page'}};
  const row=(await db.execute(sql`SELECT source.id,source.result,source.error_detail,source.status,source.finished_at,source.generation_id
   FROM tool_call source JOIN generation old ON old.id=source.generation_id
   JOIN tool_call current_call ON current_call.id=${ctx.toolCallId} JOIN generation current ON current.id=current_call.generation_id
   JOIN conversation c ON c.id=current.conversation_id
   WHERE source.id=${p.tool_call_id} AND old.conversation_id=current.conversation_id AND old.agent_id=${ctx.agentId} AND current.agent_id=${ctx.agentId}
     AND c.deleted_at IS NULL AND old.created_at<=current.created_at`)).rows[0];
  if(!row)return{status:'failed',error:{code:'tool_error',message:'Historical result is not accessible in this conversation'}};
  const serialized=JSON.stringify(row.status==='completed'?row.result:row.error_detail??{status:row.status,result_unavailable:true}),chars=Array.from(serialized??'null');
  return{status:'completed',result:{historical:true,read_only:true,source_generation_id:row.generation_id,tool_call_id:row.id,status:row.status,observed_at:row.finished_at,sha256:createHash('sha256').update(serialized??'null').digest('hex'),unit:'unicode_codepoints',offset,total_chars:chars.length,text:chars.slice(Number(offset),Number(offset)+Number(limit)).join(''),next_offset:Number(offset)+Number(limit)<chars.length?Number(offset)+Number(limit):null}};
 });
}
