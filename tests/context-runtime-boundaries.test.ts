import {it,expect,vi}from'vitest';
import{ExternalRuntimeAdapter}from'../src/external/adapter.js';
import{classifyCcEvent}from'../src/cc-worker/events.js';
import{mapCcProtocolEvent,selectCcPromptMessages,serializeCcContext}from'../src/cc-worker/server.js';
import{assertWireBudget}from'../src/context/wire-budget.js';
import type{NormalizedGenerateRequest}from'../src/runtime/types.js';
const req:NormalizedGenerateRequest={generationId:'fictional-g',conversationId:'fictional-c',agentId:'fictional-a',model:'mock',systemPrompt:'persona',messages:[{messageId:'m1',role:'user',content:'original',isTrigger:false,historyAfter:[{role:'assistant',toolCalls:[{toolCallId:'t1',toolName:'fictional_read',arguments:{}}]},{role:'tool',toolCallId:'t1',content:'frozen result'},{role:'assistant',content:'previous reply',toolCalls:[]}]},{messageId:'m2',role:'user',content:'continue',isTrigger:true}]};
it('reconstructs tool causality for new/rebuilt CLI sessions but resume and fork append only current triggers',async()=>{
 let wire:{messages:Record<string,unknown>[]}={messages:[]};
 const adapter=new ExternalRuntimeAdapter({baseUrl:'https://fictional.invalid',serviceToken:'fixture',fetchImpl:async(_u,i)=>{wire=JSON.parse(String(i?.body));return Response.json({external_message_id:'x',content:'done',usage:{},status:'completed'});}});
 await adapter.generate(req);
 expect(wire.messages.map(m=>m.role)).toEqual(['user','assistant','tool','assistant','user']);
 expect(serializeCcContext(selectCcPromptMessages(wire.messages,{mode:'new'}))).toContain('frozen result');
 for(const mode of ['resume','fork'] as const){const selected=selectCcPromptMessages(wire.messages,{mode,sessionId:'fixture-session'});expect(selected).toHaveLength(1);expect(selected[0]!.content).toBe('continue');}
});
it('records native CLI tools exactly once without calling ToolExecutor; compaction is explicitly unverified',async()=>{
 const started=mapCcProtocolEvent(classifyCcEvent({type:'assistant',message:{content:[{type:'tool_use',id:'native1',name:'Read',input:{path:'fictional.txt'}}]}}));
 const completed=mapCcProtocolEvent(classifyCcEvent({type:'user',message:{content:[{type:'tool_result',tool_use_id:'native1',content:'fictional tool result'}]}}));
 const compact=mapCcProtocolEvent(classifyCcEvent({type:'system',subtype:'compact_boundary'}));
 expect(compact).toEqual([{type:'context.compacted'}]);
 expect(mapCcProtocolEvent(classifyCcEvent({type:'assistant',message:{content:[{type:'tool_use',id:'bridge1',name:'mcp__yanlan-mcp-bridge__memory_get',input:{}}]}}))).toEqual([]);
 const frame=(name:string,data:unknown)=>`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
 const observations=[...started,...started,...completed,...completed];
 const stream=frame('started',{})+observations.map(o=>o.type==='tool.observed'?frame(o.type,o.data):'').join('')+frame('context.compacted',{})+frame('done',{external_message_ids:[],usage:{}});
 const execute=vi.fn(),control=vi.fn(),seen:Array<{type:string;payload:unknown}>=[];
 const adapter=new ExternalRuntimeAdapter({baseUrl:'https://fictional.invalid',serviceToken:'fixture',onControl:control,fetchImpl:async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}})});
 await adapter.stream(req,{sink:async(type,payload)=>{seen.push({type,payload});},toolExecutor:{execute}});
 expect(execute).not.toHaveBeenCalled();expect(seen.filter(e=>e.type==='tool.started')).toHaveLength(1);expect(seen.filter(e=>e.type==='tool.completed')).toHaveLength(1);expect(control).toHaveBeenCalledWith({type:'context.compacted',generationId:req.generationId});
});
it('rejects enlarged tool-loop inputs against the same frozen budget without serializing binary as text',()=>{
 expect(()=>assertWireBudget([{role:'user',content:'猫'.repeat(10000)}],100)).toThrow('context_budget_exceeded');
 expect(()=>assertWireBudget([{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+'a'.repeat(100000)}}]}],3000)).not.toThrow();
});
