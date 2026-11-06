import type {RuntimeToolDeclaration} from '../runtime/types.js';
import type {ToolRegistry} from '../tools/registry.js';
import {argumentErrors} from '../toolbox/core.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {MemoryCheckService} from './service.js';
import {KINDS,STATES,bad,object} from './types.js';
const id={type:'string',minLength:26,maxLength:26,pattern:'^[0-9A-HJKMNP-TV-Z]{26}$'},version={type:'integer',minimum:1};
export const MEMORY_TODO_TOOLS:RuntimeToolDeclaration[]=[
 {name:'list_memory_todos',description:'按需浏览本伙伴的记忆检查待办摘要。待办是中立问题，不是修改建议或审核同意；不会自动处理记忆。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',additionalProperties:false,properties:{status:{type:'string',enum:STATES},kind:{type:'string',enum:KINDS},before:id,limit:{type:'integer',minimum:1,maximum:20}}}},
 {name:'get_memory_todo',description:'读取本伙伴待办的当前状态与版本。仅有效来源提供有界摘录和检查依据；来源删除、被取代或版本失效时隐藏正文及旧证据，仅返回元数据并标记需复核，可按当前版本将待办标为expired。',tool_kind:'builtin',read_only_hint:true,parameters:{type:'object',additionalProperties:false,required:['id'],properties:{id}}},
 {name:'resolve_memory_todo',description:'仅更新本伙伴待办状态，不改正式记忆。handled须有真实受权记忆变更审计；kept允许保留原样；deferred继续占积压；expired须有依据失效。需先读取最新待办及memory_versions，旧版本不得假完成。',tool_kind:'builtin',read_only_hint:false,parameters:{type:'object',additionalProperties:false,required:['id','expected_version','outcome','memory_versions','reason','operation_key'],properties:{id,expected_version:version,outcome:{type:'string',enum:['handled','kept','deferred','expired']},memory_versions:{type:'array',minItems:1,maxItems:4,items:{type:'object',additionalProperties:false,required:['id','version'],properties:{id,version}}},reason:{type:'string',minLength:1,maxLength:2000},operation_key:{type:'string',minLength:1,maxLength:100},defer_until:{type:'string',maxLength:80}}}},
];
export const TODO_TOOL_NAMES=new Set(MEMORY_TODO_TOOLS.map(t=>t.name));
export function registerTodoTools(registry:ToolRegistry,s:MemoryCheckService){for(const t of MEMORY_TODO_TOOLS)registry.registerBuiltin(t.name,async(req,ctx)=>{const id=ctx.agentId,settings=id?await new ManagedMemoryService(s.db,true).settings(id):null;if(!id||settings?.memory!=='managed'||settings.tools[t.name]===false)return bad('当前伙伴未授权此记忆待办工具');if(argumentErrors(t.parameters,req.arguments??{}).length)bad('待办工具参数无效');const args=object(req.arguments??{});return{status:'completed',result:t.name==='list_memory_todos'?await s.list(id,args):t.name==='get_memory_todo'?await s.get(id,String(args.id)):await s.resolve(id,args,'tool:'+ctx.toolCallId)};});}
