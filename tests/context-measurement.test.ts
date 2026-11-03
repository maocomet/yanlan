import{it,expect,vi}from'vitest';
import{publicContextUsage}from'../src/cc-worker/public-usage.js';
import{mapCcProtocolEvent}from'../src/cc-worker/server.js';
import{classifyCcEvent}from'../src/cc-worker/index.js';
import{ExternalRuntimeChatRuntime}from'../src/runtime/external-adapter-runtime.js';
it('requires complete safe public per-request counters, not opaque/private or aggregate values',()=>{
 expect(publicContextUsage({input_tokens:60,cache_read_input_tokens:21000,cache_creation_input_tokens:625,output_tokens:500})).toEqual({input_tokens:21685,output_tokens:500,source:'claude-message-usage'});
 for(const bad of [null,{}, {input_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0}, {input_tokens:10,output_tokens:5},{input_tokens:-1,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0},{input_tokens:Number.MAX_SAFE_INTEGER,cache_read_input_tokens:1,cache_creation_input_tokens:0,output_tokens:0}])expect(publicContextUsage(bad)).toBeUndefined();
 const frames=mapCcProtocolEvent(classifyCcEvent({type:'assistant',message:{usage:{input_tokens:10,cache_read_input_tokens:20,cache_creation_input_tokens:0,output_tokens:4},content:[{type:'thinking',thinking:'PRIVATE_FICTIONAL',signature:'PRIVATE_SIGNATURE'}]}}));expect(frames).toEqual([{type:'context.usage',usage:{input_tokens:30,output_tokens:4,source:'claude-message-usage'}}]);expect(JSON.stringify(frames)).not.toContain('PRIVATE');expect(mapCcProtocolEvent(classifyCcEvent({type:'stream_event',event:{type:'message_start',message:{usage:{}}}}))).toEqual([{type:'context.unknown'}]);
 expect(mapCcProtocolEvent(classifyCcEvent({type:'result',result:'fictional',usage:{input_tokens:999999,output_tokens:3}})).some(e=>e.type==='context.usage')).toBe(false);
});
it('forwards validated context metadata privately through adapter control, never browser output or billing replacement',async()=>{
 const control=vi.fn(),sink=vi.fn();const frame=(name:string,p:unknown)=>`event: ${name}\ndata: ${JSON.stringify(p)}\n\n`;
 const runtime=new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:control,fetchImpl:async()=>new Response(frame('context.usage',{source:'aggregate',input_tokens:999999,output_tokens:0})+frame('context.usage',{source:'claude-message-usage',input_tokens:20000,output_tokens:500})+frame('context.usage',{source:'unavailable'})+frame('context.compacted',{})+frame('done',{external_message_ids:[],usage:{input_tokens:88888,output_tokens:100}}),{headers:{'content-type':'text/event-stream'}})});
 const g='01K00000000000000000000001';await runtime.stream({generationId:g,conversationId:'01K00000000000000000000002',agentId:'01K00000000000000000000003',model:'sonnet',systemPrompt:'fictional',messages:[],params:{}},{sink,signal:new AbortController().signal});
 expect(control).toHaveBeenCalledWith({type:'context.usage',generationId:g,inputTokens:20000,outputTokens:500});expect(control.mock.calls.filter(c=>c[0].type==='context.usage')).toHaveLength(1);expect(control).toHaveBeenCalledWith({type:'context.usage-unavailable',generationId:g});expect(control).toHaveBeenCalledWith({type:'context.compacted',generationId:g});expect(sink.mock.calls.some(c=>c[0]==='context.usage')).toBe(false);
});
