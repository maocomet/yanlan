import {createHash} from 'node:crypto';
import {Ajv} from 'ajv';
import {Ajv2020} from 'ajv/dist/2020.js';
import {Ajv2019} from 'ajv/dist/2019.js';
import addFormats from 'ajv-formats';
import type {RuntimeToolDeclaration} from '../runtime/types.js';
export const TOOLBOX_NAMES=['toolbox_search','toolbox_tool'] as const;
export const protectedTool=(name:string)=>TOOLBOX_NAMES.includes(name as typeof TOOLBOX_NAMES[number])||name.startsWith('wakeup_')||name.startsWith('maintenance_')||name.startsWith('skill_');
export const SEARCH:RuntimeToolDeclaration={name:'toolbox_search',description:'Search this partner’s authorized toolbox for a concrete capability. Returns up to five short candidates, or explicit not_found/needs_clarification. Never substitute an unsuitable tool. Choose a candidate and execute if its parameter schema is already known; use toolbox_tool action describe only when needed.',read_only_hint:true,parameters:{type:'object',properties:{query:{type:'string',minLength:1,maxLength:1000}},required:['query'],additionalProperties:false}};
export const TOOL:RuntimeToolDeclaration={name:'toolbox_tool',description:'Describe a selected toolbox tool to obtain its full real JSON Schema, or execute it with arguments matching that schema. Describe is optional, not a prerequisite for execute. Use the exact tool_id and version returned by search or describe. Tools are not authorized by search; permissions and versions are rechecked before execution.',parameters:{type:'object',properties:{action:{type:'string',enum:['describe','execute']},tool_id:{type:'string',minLength:1,maxLength:200},version:{type:'string',pattern:'^[a-f0-9]{64}$'},arguments:{type:'object'}},required:['action','tool_id','version'],additionalProperties:false}};
const canonical=(v:unknown):string=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}':JSON.stringify(v)??'null';
export function toolVersion(tool:RuntimeToolDeclaration){return createHash('sha256').update(canonical({name:tool.name,description:tool.description??'',parameters:tool.parameters??{type:'object'},server:tool.mcp_server_id??null})).digest('hex');}
export function toolboxPlan(all:RuntimeToolDeclaration[],modes:Record<string,boolean>={},defaultMcp=false){
 const catalog=all.filter(t=>(modes[t.name]??(defaultMcp&&(t.tool_kind==='mcp'||t.name.startsWith('artifact_'))))===true&&!protectedTool(t.name));
 return catalog.length?[...all.filter(t=>!catalog.includes(t)),{...SEARCH,toolbox_catalog:structuredClone(catalog)},{...TOOL}]:all;
}
export function frozenCatalog(tools:RuntimeToolDeclaration[]=[]){return tools.find(t=>t.name===SEARCH.name)?.toolbox_catalog??[];}
export function publicTool(tool:RuntimeToolDeclaration){const result={...tool};delete result.skill_catalog;delete result.toolbox_catalog;return result;}
export function argumentErrors(schema:unknown,args:unknown):string[]{
 if(JSON.stringify(args??null).length>65536)return ['arguments: exceeds 64 KiB'];
 if(JSON.stringify(schema??null).length>262144)return ['schema: exceeds 256 KiB'];
 const dialect=schema&&typeof schema==='object'?(schema as {$schema?:unknown}).$schema:undefined;
 const Validator=typeof dialect==='string'&&dialect.includes('/2020-12/')?Ajv2020:typeof dialect==='string'&&dialect.includes('/2019-09/')?Ajv2019:Ajv;
 const ajv=new Validator({strict:false,allErrors:true,coerceTypes:false,useDefaults:false,removeAdditional:false,ownProperties:true});
 (addFormats as unknown as (instance:Ajv)=>unknown)(ajv);
 try{const validator=ajv.compile(schema??{type:'object',additionalProperties:false});if('$async' in validator&&validator.$async)return ['schema: asynchronous validation is not supported'];const valid=validator(args);return valid?[]:(validator.errors??[]).slice(0,8).map(e=>`${e.instancePath||'/'}: ${e.keyword}${e.keyword==='required'?' '+String(e.params.missingProperty):''}`);}catch{return ['schema: unsupported or invalid parameter schema'];}
}
/** Search/schema receipts remain in causal history; large discovery payloads do not replay. */
export function toolboxHistory(name:string,args:unknown,result:unknown):unknown{
 const action=(args as {action?:unknown}|null)?.action;
 if(name===SEARCH.name)return {historical:true,status:'search_completed',note:'Candidates are temporary. Search again if needed.'};
 if(name===TOOL.name&&action==='describe')return {historical:true,status:'schema_loaded',tool_id:(args as {tool_id?:unknown}).tool_id,version:(args as {version?:unknown}).version,note:'Parameter schema is temporary; describe again before reusing.'};
 return result;
}
/** Within ordinary API tool loops, discard discovery payloads once the model has consumed them.
 * Keep legal assistant/tool pairs and all actual execution results. Native Claude resume cannot be edited. */
export function compactToolboxWire(messages:Array<Record<string,unknown>>):Array<Record<string,unknown>>{
 const declarations=new Map<string,{name:string;args:Record<string,unknown>}>();
 const parsed=new Map<string,Record<string,unknown>>();
 for(const m of messages){
  if(m.role==='assistant'&&Array.isArray(m.tool_calls))for(const c of m.tool_calls as Array<{id:string;function?:{name?:string;arguments?:string}}>){
   if(c.function?.name!==SEARCH.name&&c.function?.name!==TOOL.name)continue;
   try{declarations.set(c.id,{name:c.function.name,args:JSON.parse(c.function.arguments??'{}')});}catch{/* Invalid calls are never considered consumed. */}
  }
  if(m.role==='tool'&&typeof m.content==='string')try{const value=JSON.parse(m.content);if(value&&typeof value==='object')parsed.set(String(m.tool_call_id),value);}catch{/* Leave non-JSON tool results intact. */}
 }
 const descriptions=new Set<string>(),executed=new Set<string>();
 for(const [id,call] of declarations){const r=parsed.get(id);if(call.name!==TOOL.name||!r||r.tool_id!==call.args.tool_id||r.version!==call.args.version)continue;
  const key=String(call.args.tool_id)+':'+String(call.args.version);
  if(call.args.action==='describe'&&r.parameters)descriptions.add(key);
  if(call.args.action==='execute'&&typeof r.execution_id==='string'&&'result' in r)executed.add(key);
 }
 return messages.map(m=>{
  const c=declarations.get(String(m.tool_call_id)),r=parsed.get(String(m.tool_call_id));if(m.role!=='tool'||!c||!r)return m;
  const consumed=c.name===TOOL.name&&c.args.action==='describe'&&executed.has(String(c.args.tool_id)+':'+String(c.args.version))||c.name===SEARCH.name&&Array.isArray(r.candidates)&&r.candidates.some((v:{tool_id?:unknown;version?:unknown})=>descriptions.has(String(v.tool_id)+':'+String(v.version)));
  if(consumed&&c.name===SEARCH.name&&Array.isArray(r.candidates)&&r.candidates.some((v:{tool_id?:unknown})=>v.tool_id==='artifact_begin')){
   // Stateless API calls must retain the four exact handles for the rest of
   // this workflow. Drop descriptions/schemas, not handles the next step needs.
   const candidates=r.candidates.slice(0,5).map((v:{tool_id?:unknown;version?:unknown})=>({tool_id:v.tool_id,version:v.version}));
   return {...m,content:JSON.stringify({status:'found',candidates,note:'File workflow handles; describe a selected step if its schema is needed.'})};
  }
  return consumed?{...m,content:JSON.stringify(toolboxHistory(c.name,c.args,r))}:m;
 });
}

/** Keep one authorized file-creation workflow discoverable in a single bounded receipt. */
export function expandArtifactCandidates(ids: string[], allowed: RuntimeToolDeclaration[]): string[] {
 const chain=['artifact_begin','artifact_append','artifact_finalize','artifact_abort'];
 if(!ids.includes('artifact_begin'))return ids;
 return [...new Set([...chain.filter(id=>allowed.some(t=>t.name===id)),...ids])].slice(0,5);
}
