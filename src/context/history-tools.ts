import {sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import type{ToolRegistry}from'../tools/registry.js';
import type{RuntimeToolDeclaration}from'../runtime/types.js';
import{createHash}from'node:crypto';
export const HISTORY_TOOL_DECLARATIONS:RuntimeToolDeclaration[]=[{name:'read_history_result',description:'只读分页获取本会话既有工具的完整历史结果，不重新执行工具，不代表实时状态。指定ID时offset/limit按Unicode字符计；不指定ID时offset用于分页列出历史引用。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',properties:{tool_call_id:{type:'string',pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:1600}},required:[],additionalProperties:false}}];
export function registerHistoryTools(registry:ToolRegistry,db:DbClient):void{
 registry.registerBuiltin('read_history_result',async(req,ctx)=>{try{
  const p=req.arguments as Record<string,unknown>|null;
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['tool_call_id','offset','limit'].includes(k))||(p.tool_call_id!==undefined&&typeof p.tool_call_id!=='string')||!ctx.agentId)return{status:'failed',error:{code:'tool_error',message:'Invalid history read'}};
  const offset=p.offset??0,limit=p.limit??1200;
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(limit)||Number(offset)<0||Number(limit)<1||Number(limit)>1600)return{status:'failed',error:{code:'tool_error',message:'Invalid history page'}};
  if(!p.tool_call_id){const items=(await db.execute(sql`SELECT source.id AS tool_call_id,source.tool_name,source.status,source.finished_at AS observed_at,source.generation_id
    FROM tool_call source JOIN generation old ON old.id=source.generation_id JOIN tool_call call ON call.id=${ctx.toolCallId} JOIN generation current ON current.id=call.generation_id
    JOIN conversation c ON c.id=current.conversation_id WHERE c.deleted_at IS NULL AND old.conversation_id=current.conversation_id AND old.agent_id=${ctx.agentId} AND current.agent_id=${ctx.agentId} AND old.created_at<=current.created_at AND source.id<>${ctx.toolCallId} AND source.tool_name<>'read_history_result' ORDER BY old.created_at DESC,source.call_seq LIMIT 21 OFFSET ${Number(offset)}`)).rows;return{status:'completed',result:{historical:true,items:items.slice(0,20),next_offset:items.length>20?Number(offset)+20:null}};}
  const row=(await db.execute(sql`SELECT source.id,source.result,source.error_detail,source.status,source.finished_at,source.generation_id
   FROM tool_call source JOIN generation old ON old.id=source.generation_id
   JOIN tool_call current_call ON current_call.id=${ctx.toolCallId} JOIN generation current ON current.id=current_call.generation_id
   JOIN conversation c ON c.id=current.conversation_id
   WHERE source.id=${p.tool_call_id} AND old.conversation_id=current.conversation_id AND old.agent_id=${ctx.agentId} AND current.agent_id=${ctx.agentId}
     AND c.deleted_at IS NULL AND old.created_at<=current.created_at`)).rows[0];
  if(!row)return{status:'failed',error:{code:'tool_error',message:'Historical result is not accessible in this conversation'}};
  const serialized=JSON.stringify(row.status==='completed'?row.result:row.error_detail??{status:row.status,result_unavailable:true}),chars=Array.from(serialized??'null');
  return{status:'completed',result:{historical:true,read_only:true,source_generation_id:row.generation_id,tool_call_id:row.id,status:row.status,observed_at:row.finished_at,sha256:createHash('sha256').update(serialized??'null').digest('hex'),unit:'unicode_codepoints',offset,total_chars:chars.length,text:chars.slice(Number(offset),Number(offset)+Number(limit)).join(''),next_offset:Number(offset)+Number(limit)<chars.length?Number(offset)+Number(limit):null}};
 }catch{return{status:'failed',error:{code:'tool_error',message:'Historical result could not be read safely'}};} });
}

export const ATTACHMENT_READ_DECLARATION:RuntimeToolDeclaration={name:'read_attachment',description:'只读获取本会话已冻结附件的文本片段。不提供ID时分页列出历史文件引用，offset为列表位置；提供attachment_id和source_generation_id按原版本读取，不执行文件或重新调用模型。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',properties:{attachment_id:{type:'string'},source_generation_id:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:1600}},required:[],additionalProperties:false}};
HISTORY_TOOL_DECLARATIONS.push(ATTACHMENT_READ_DECLARATION);
