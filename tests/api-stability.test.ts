import{it,expect,describe}from'vitest';
import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';
import{DeepSeekRuntime}from'../src/runtime/deepseek/runtime.js';
import{GlmRuntime}from'../src/runtime/glm/runtime.js';
import{responsesBody,responsesFetch}from'../src/runtime/openai-compatible/responses.js';
import{chatTransport}from'../src/runtime/chat-transport.js';
import{resolveContextBudget}from'../src/context/budget.js';
import{safeCompletionDiagnostics}from'../src/runtime/completion-diagnostics.js';
import type{NormalizedGenerateRequest,ToolExecutor}from'../src/runtime/types.js';
import type{ChatEventType,ChatEventPayloadMap}from'../src/events/types.js';
const constructors={compatible:OpenRouterRuntime,deepseek:DeepSeekRuntime,glm:GlmRuntime};
const req:NormalizedGenerateRequest={generationId:'fictional-gen',conversationId:'fictional-conv',agentId:'fictional-agent',model:'glm-5.3-flashx',systemPrompt:'fixture',messages:[{messageId:'u',role:'user',content:'fixture',isTrigger:true}],outputTokenReserve:2048,contextTokenBudget:100000,tools:[{name:'fixture_tool',parameters:{type:'object'},tool_kind:'builtin'}]};
const usage={prompt_tokens:40,completion_tokens:2048,completion_tokens_details:{reasoning_tokens:2039}};
const sse=(delta:unknown,finish:unknown='stop',u:unknown=undefined,done=true)=>new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}],...(u?{usage:u}:{})})+'\n\n'+(done?'data: [DONE]\n\n':''),{headers:{'content-type':'text/event-stream'}});
const tool=()=>({tool_calls:[{index:0,id:'fixture-upstream',type:'function',function:{name:'fixture_tool',arguments:'{}'}}]});
for(const[kind,Runtime]of Object.entries(constructors))describe(kind,()=>{
 async function run(reply:(n:number,init?:RequestInit)=>Response,params:Record<string,unknown>={},executor?:ToolExecutor,signal?:AbortSignal){
  let count=0;const wires:Record<string,unknown>[]=[],events:Array<{type:ChatEventType;payload:ChatEventPayloadMap[ChatEventType]}>=[];
  const rt=new Runtime({apiKey:'fictional-key',params,fetchImpl:async(_u,init)=>{wires.push(JSON.parse(String(init?.body)));return reply(++count,init);}});
  const result=await rt.stream(req,{generationId:req.generationId,sink:async(type,payload)=>{events.push({type,payload});},toolExecutor:executor,signal});
  return{result,wires,events,count,error:events.findLast(e=>e.type==='generation.error')?.payload as ChatEventPayloadMap['generation.error']|undefined,completed:events.findLast(e=>e.type==='generation.completed')?.payload as ChatEventPayloadMap['generation.completed']|undefined};
 }
 it('keeps 2048 as a local reserve but omits an unconfigured wire limit',async()=>{
  const b=resolveContextBudget({params:{},capabilities:{},tools:[]});expect(b.outputReserve).toBe(2048);expect(b.windowTokens).toBe(32768);
  const r=await run(()=>sse({content:'真实增量'}));expect(r.result.status).toBe('completed');for(const key of ['max_tokens','max_completion_tokens','max_output_tokens'])expect(r.wires[0]).not.toHaveProperty(key);expect(r.completed?.completion_diagnostics).toMatchObject({output_limit:null,local_output_reserve:2048,finish_reason:'stop'});
 });
 it.each(['max_tokens','max_completion_tokens','max_output_tokens'])('preserves explicit %s with native protocol field mapping',async key=>{
  const r=await run(()=>sse({content:'fixture'}),{[key]:8192});expect(r.result.status).toBe('completed');expect(Object.entries(r.wires[0]!).filter(([k])=>k.startsWith('max_'))).toEqual([[kind==='compatible'&&key==='max_completion_tokens'?key:'max_tokens',8192]]);expect(r.completed?.completion_diagnostics?.output_limit).toBe(8192);
 });
 it('null output limits stay omitted, and conflicting legacy aliases follow the same priority as local planning',async()=>{const r=await run(()=>sse({content:'fixture'}),{max_tokens:null});expect(r.wires[0]).not.toHaveProperty('max_tokens');const c=await run(()=>sse({content:'fixture'}),{max_tokens:1024,max_completion_tokens:4096});expect(c.wires[0]![kind==='compatible'?'max_completion_tokens':'max_tokens']).toBe(4096);});
 it('large public reasoning chunks are split for transport without silently losing their suffix',async()=>{const text='虚构🌙'.repeat(10000);const r=await run(()=>sse({content:'已完成',reasoning_content:text}));expect(r.result.status).toBe('completed');expect(r.events.filter(e=>e.type==='reasoning.delta').map(e=>(e.payload as {delta:string}).delta).join('')).toBe(text);});
 it('2048 reasoning exhausted is a single failed Generation with retained reasoning, usage and actual length reason',async()=>{
  const r=await run(()=>sse({reasoning_content:'虚'.repeat(2039)},'length',usage),{max_tokens:2048});expect(r.count).toBe(1);expect(r.result.status).toBe('error');expect(r.error?.error.code).toBe('model_output_exhausted');expect(r.error?.completion_diagnostics).toMatchObject({finish_reason:'length',output_limit:2048,output_tokens:2048,reasoning_tokens:2039,body_characters:0,reasoning_characters:2039});expect(r.events.some(e=>e.type==='reasoning.delta')).toBe(true);expect(r.completed).toBeUndefined();
 });
 it('preserves truncated visible output and reports length instead of success',async()=>{const r=await run(()=>sse({content:'保留这段未完回复'},'length',usage));expect(r.error?.error.code).toBe('model_output_exhausted');expect(r.events.some(e=>e.type==='text.delta')).toBe(true);expect(r.completed).toBeUndefined();});
 it.each(['stop',null])('does not invent a finish reason or retry an empty response (%s)',async finish=>{
  const r=await run(()=>sse({reasoning_content:'虚构思考'},finish,usage));expect(r.count).toBe(1);expect(r.error?.error.code).toBe('empty_response');expect(r.error?.completion_diagnostics?.finish_reason).toBe(finish);
 });
 it('valid tool-only output is not mistaken for an ordinary empty answer',async()=>{let calls=0;const r=await run(n=>n===1?sse(tool(),'tool_calls'):sse({content:''}),{}, {execute:async()=>{calls++;return{status:'completed',result:{fictional:true}};}});expect(r.result.status).toBe('completed');expect(calls).toBe(1);expect(r.completed?.completion_diagnostics).toMatchObject({tool_calls_executed:1,tool_batches_executed:1});});
 it('12 responses execute exactly 11 batches and explicitly fail without executing the twelfth tool',async()=>{let calls=0;const r=await run(()=>sse(tool(),'tool_calls'),{}, {execute:async()=>{calls++;return{status:'completed',result:{fixture:calls}};}});expect(r.count).toBe(12);expect(calls).toBe(11);expect(r.error?.error.code).toBe('tool_round_limit');expect(r.error?.completion_diagnostics).toMatchObject({response_rounds:12,tool_batches_executed:11,tool_calls_executed:11});expect(r.events.filter(e=>e.type==='tool.completed')).toHaveLength(11);expect(r.completed).toBeUndefined();});
 it('clean EOF without any end marker is interruption, not success or a guessed stop',async()=>{const r=await run(()=>sse({content:'部分正文'},null,undefined,false));expect(r.error?.error.code).toBe('stream_interrupted');expect(r.error?.completion_diagnostics?.finish_reason).toBeNull();expect(r.count).toBe(1);});
 it('upstream stream failure retains partial events and does not automatically replay',async()=>{const r=await run(()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{content:'片段'},finish_reason:null}]})+'\n\n'));setTimeout(()=>c.error(Error('fictional disconnect')),5);}}),{headers:{'content-type':'text/event-stream'}}));expect(r.error?.error.code).toBe('stream_interrupted');expect(r.count).toBe(1);});
 it('user abort during tools remains aborted, not empty/length/round-limit failure',async()=>{const a=new AbortController();const r=await run(()=>sse(tool(),'tool_calls'),{}, {execute:async()=>{a.abort();return{status:'failed',error:{code:'tool_error',message:'fixture cancellation'}};}},a.signal);expect(r.result.status).toBe('aborted');expect(r.events.some(e=>e.type==='generation.aborted')).toBe(true);expect(r.error).toBeUndefined();expect(r.count).toBe(1);});
});
it('Responses maps explicit limits only, and preserves actual incomplete max-output reason',async()=>{
 const chat={model:'fixture',messages:[{role:'user',content:'fixture'}],stream:false};expect(responsesBody(chat)).not.toHaveProperty('max_output_tokens');expect(responsesBody({...chat,max_completion_tokens:8192}).max_output_tokens).toBe(8192);
 const fetcher=responsesFetch(async()=>Response.json({status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[{type:'message',content:[{type:'output_text',text:'partial'}]}],usage:{output_tokens:2048,output_tokens_details:{reasoning_tokens:2039}}}));const r=await fetcher('https://fixture.example/chat/completions',{body:JSON.stringify(chat)}),d=await r.json() as {choices:Array<{finish_reason:string}>};expect(d.choices[0]?.finish_reason).toBe('length');
});
it('JSON fallback does not fabricate stop when the provider omits finish_reason',async()=>{const f=chatTransport(async()=>Response.json({choices:[{message:{content:'fixture'}}]}));const r=await f('https://fixture.example',{body:JSON.stringify({messages:[],stream:true})});expect(await r.text()).toContain('"finish_reason":null');});
it('completion diagnostics allow only scalar counts and canonical reason names',()=>{const d=safeCompletionDiagnostics({finish_reason:'PRIVATE_REASON',body:'PRIVATE_BODY',output_tokens:12,output_limit:'PRIVATE_SECRET',response_rounds:999});expect(d).toMatchObject({finish_reason:'unknown',output_limit:null,output_tokens:12,response_rounds:24});expect(JSON.stringify(d)).not.toContain('PRIVATE');});
