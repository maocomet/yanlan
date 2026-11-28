import type {RuntimeToolDeclaration} from '../runtime/types.js';
import type {ToolRegistry} from '../tools/registry.js';
import {argumentErrors} from '../toolbox/core.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {resolveToolScope} from '../managed-memory/read-basis.js';
import {MemoryCheckService} from './service.js';
import {KINDS,STATES,bad,object} from './types.js';

const id={type:'string',minLength:26,maxLength:26,pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'};
const str=(maxLength=20000)=>({type:'string',maxLength});
const todoEditItem={
  type:'object',
  additionalProperties:false,
  properties:{
    old_text:str(),
    new_text:str(),
    insert_before:str(),
    insert_after:str(),
    text:str(),
    append_to_body:str(),
    append_id:id,
    delete:{type:'boolean'},
    content:str(),
  },
};
const PROCESS_TODOS_PROMPT='这些为今天需要整理的记忆，标注过早的记忆请您看看有没有观点改变的地方，如果有请修改，如果没有请直接标注已经完成。标注多事情混杂的记忆请把它拆分成几条不同的记忆分别记录，如果有关联请把它们关联起来。';

export const MEMORY_TODO_TOOLS:RuntimeToolDeclaration[]=[
 {name:'list_memory_todos',description:'按需浏览本伙伴当天的记忆检查待办摘要。待办是中立问题，不是修改建议或审核同意；不会自动处理记忆。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',additionalProperties:false,properties:{status:{type:'string',enum:STATES},kind:{type:'string',enum:KINDS},before:id,limit:{type:'integer',minimum:1,maximum:20}}}},
 {name:'get_memory_todo',description:'读取本伙伴待办的当前状态。仅有效来源提供有界摘录和检查依据；来源删除、被取代或版本失效时隐藏正文及旧证据，仅返回元数据并标记需复核，可将待办标为expired。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',additionalProperties:false,required:['id'],properties:{id}}},
 {name:'apply_memory_todo',description:'处理今天的一条待办。keep 保留原样；update 支持 edits 局部编辑或 content 完整替换（互斥）；split 按顺序传入拆分后的标题和正文（第一条沿用原 ID，related 为 true 时关联新记忆与原记忆）；delete 永久删除。成功即完成。',tool_kind:'builtin',read_only_hint:false,parameters:{type:'object',additionalProperties:false,required:['id','action'],properties:{id,action:{type:'string',enum:['keep','update','split','delete']},content:{type:'string',minLength:1,maxLength:20000},edits:{type:'array',minItems:1,maxItems:50,items:todoEditItem},parts:{type:'array',minItems:2,items:{type:'object',additionalProperties:false,required:['title','content'],properties:{title:{type:'string',minLength:1},content:{type:'string',minLength:1},related:{type:'boolean'}}}}}}},
 {name:'resolve_memory_todo',description:'仅更新本伙伴待办状态，不改正式记忆。handled 须已有真实记忆变更；kept 允许保留原样；expired 须来源已变更或失效。无需填写版本号或操作标识，后端会核对已读取的最新待办与审计。',tool_kind:'builtin',read_only_hint:false,parameters:{type:'object',additionalProperties:false,required:['id','outcome','reason'],properties:{id,outcome:{type:'string',enum:['handled','kept','expired']},reason:{type:'string',minLength:1,maxLength:2000}}}},
];
export const TODO_TOOL_NAMES=new Set(MEMORY_TODO_TOOLS.map(t=>t.name));
export function registerTodoTools(registry:ToolRegistry,s:MemoryCheckService){
 for(const t of MEMORY_TODO_TOOLS)registry.registerBuiltin(t.name,async(req,ctx)=>{
  const agentId=ctx.agentId,settings=agentId?await new ManagedMemoryService(s.db,true).settings(agentId):null;
  if(!agentId||settings?.memory!=='managed'||settings.tools[t.name]===false)return bad('当前伙伴未授权此记忆待办工具');
  const rawArgs=req.arguments??{};
  const baseParams=t.parameters as Record<string,unknown>;
  const checkParams=t.name==='resolve_memory_todo'?{...baseParams,properties:{...(baseParams.properties as Record<string,unknown>),expected_version:{type:'integer',minimum:1},memory_versions:{type:'array',minItems:1,maxItems:4,items:{type:'object',additionalProperties:false,required:['id','version'],properties:{id,version:{type:'integer',minimum:1}}}},operation_key:{type:'string',minLength:1,maxLength:100}}}:baseParams;
  if(argumentErrors(checkParams,rawArgs).length)bad('待办工具参数无效');
  const args=object(rawArgs);
  const scope=await resolveToolScope(s.db,ctx.toolCallId);
  return{
   status:'completed',
   result:t.name==='list_memory_todos'
    ? {...await s.list(agentId,args,true),instructions:PROCESS_TODOS_PROMPT}
    : t.name==='get_memory_todo'
      ? await s.get(agentId,String(args.id),true,scope)
      : t.name==='apply_memory_todo'
        ? await s.apply(agentId,args,scope)
        : await s.resolve(agentId,args,'tool:'+ctx.toolCallId,true,scope),
  };
 });
}
