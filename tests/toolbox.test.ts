import {it,expect} from 'vitest';
import {argumentErrors,toolVersion,toolboxPlan,frozenCatalog,toolboxHistory,SEARCH,TOOL} from '../src/toolbox/core.js';
import {buildToolTranscript} from '../src/context/tool-transcript.js';
const real={name:'fictional_read',description:'Read a fictional document',parameters:{type:'object',properties:{count:{type:'integer',minimum:1},kind:{type:'string',enum:['text','json']}},required:['count','kind'],additionalProperties:false}};
it('defers only explicitly selected authorized tools, keeping wakeup and Skill control tools fixed',()=>{
 const all=[real,{name:'wakeup_decide'},{name:'skill_read'},{name:'maintenance_finish'}];
 expect(toolboxPlan(all)).toBe(all);
 const plan=toolboxPlan(all,{fictional_read:true,wakeup_decide:true,skill_read:true,maintenance_finish:true,foreign:true});
 expect(plan.map(t=>t.name)).toEqual(['wakeup_decide','skill_read','maintenance_finish',SEARCH.name,TOOL.name]);
 expect(frozenCatalog(plan)).toEqual([real]);expect(plan.find(t=>t.name===TOOL.name)?.parameters).toEqual(TOOL.parameters);
 expect(toolVersion(real)).toBe(toolVersion({...real,parameters:{additionalProperties:false,required:['count','kind'],properties:{kind:{enum:['text','json'],type:'string'},count:{minimum:1,type:'integer'}},type:'object'}}));
 expect(toolVersion({...real,description:'changed'})).not.toBe(toolVersion(real));
});
it('strictly validates real parameters without coercion/defaults and fails closed on invalid schemas',()=>{
 expect(argumentErrors(real.parameters,{count:1,kind:'text'})).toEqual([]);
 for(const args of [{count:'1',kind:'text'},{count:0,kind:'text'},{count:1,kind:'bad'},{count:1,kind:'text',extra:true},{kind:'json'}])expect(argumentErrors(real.parameters,args).length).toBeGreaterThan(0);
 expect(argumentErrors({type:'object',properties:{url:{type:'string',format:'uri'}},required:['url']},{url:'no url'}).length).toBeGreaterThan(0);
 for(const version of ['2020-12','2019-09']){const schema={$schema:`https://json-schema.org/draft/${version}/schema`,type:'object',properties:{n:{type:'integer'}},required:['n'],unevaluatedProperties:false};expect(argumentErrors(schema,{n:1})).toEqual([]);expect(argumentErrors(schema,{n:1,extra:true}).length).toBeGreaterThan(0);}
 expect(argumentErrors({$ref:'https://invalid.example/schema'},{})).toEqual(['schema: unsupported or invalid parameter schema']);
 expect(argumentErrors(real.parameters,{huge:'x'.repeat(65537)})).toContain('arguments: exceeds 64 KiB');
});
it('later history drops discovery lists/schema payload but retains paired calls and genuine execution results',()=>{
 const calls=[{id:'s',tool_name:SEARCH.name,arguments:{query:'fictional'},status:'completed',result:{candidates:[{tool_id:'fictional_read',description:'temporary-candidate-marker'}]},error_detail:null},
 {id:'d',tool_name:TOOL.name,arguments:{action:'describe',tool_id:real.name,version:toolVersion(real)},status:'completed',result:{...real,marker:'temporary-schema-marker'},error_detail:null},
 {id:'e',tool_name:TOOL.name,arguments:{action:'execute',tool_id:real.name,version:toolVersion(real),arguments:{count:1,kind:'text'}},status:'completed',result:{result:{document:'persistent-result-marker'}},error_detail:null}];
 const transcript=buildToolTranscript(calls,[],'completed');const text=JSON.stringify(transcript);
 expect(text).not.toContain('temporary-candidate-marker');expect(text).not.toContain('temporary-schema-marker');expect(text).toContain('persistent-result-marker');
 expect(transcript.pieces.filter(p=>p.role==='tool')).toHaveLength(3);
 expect(toolboxHistory(real.name,{},calls[2]!.result)).toBe(calls[2]!.result);
});

it('MCP defaults to deferred only when search is configured, preserving explicit always-carry choices and local defaults',()=>{
 const mcp={name:'fictional_mcp',tool_kind:'mcp',mcp_server_id:'fictional-server'};
 expect(toolboxPlan([mcp,real])).toEqual([mcp,real]);
 const deferred=toolboxPlan([mcp,real],{},true);expect(frozenCatalog(deferred)).toEqual([mcp]);expect(deferred.some(t=>t.name===real.name)).toBe(true);
 expect(toolboxPlan([mcp,real],{fictional_mcp:false},true)).toEqual([mcp,real]);
});
