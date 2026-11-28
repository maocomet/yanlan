import {it,expect} from 'vitest';
import {MEMORY_DECLARATIONS,validateMemoryArguments} from '../src/managed-memory/declarations.js';
it('declares the existing 8 memory and 9 social tools plus three relation tools with independent closed schemas',()=>{
 expect(MEMORY_DECLARATIONS).toHaveLength(20);
 expect(MEMORY_DECLARATIONS.filter(t=>t.name.startsWith('memory_'))).toHaveLength(11);
 const schemas=MEMORY_DECLARATIONS.map(t=>t.parameters as {properties:Record<string,unknown>;additionalProperties:boolean});
 expect(new Set(schemas.map(s=>s.properties)).size).toBe(20);
 for(const s of schemas)expect(s.additionalProperties).toBe(false);
 expect(()=>validateMemoryArguments('memory_get',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'wrong tool'})).toThrow();
 const updateDecl=MEMORY_DECLARATIONS.find(t=>t.name==='memory_update')!.parameters as {properties:Record<string,unknown>};
 expect(updateDecl.properties).not.toHaveProperty('expected_version');
 expect(updateDecl.properties).not.toHaveProperty('operation_key');
 for(const s of schemas){
  expect(s.properties).not.toHaveProperty('expected_version');
  expect(s.properties).not.toHaveProperty('from_version');
  expect(s.properties).not.toHaveProperty('to_version');
  expect(s.properties).not.toHaveProperty('relation_version');
  expect(s.properties).not.toHaveProperty('operation_key');
 }
 expect(validateMemoryArguments('memory_update',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'updated content'})).toEqual({id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'updated content'});
 expect(validateMemoryArguments('memory_update',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',edits:[{old_text:'a',new_text:'b'}]})).toEqual({id:'01AAAAAAAAAAAAAAAAAAAAAAAA',edits:[{old_text:'a',new_text:'b'}]});
 expect(()=>validateMemoryArguments('memory_update',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',content:'both',edits:[{old_text:'a',new_text:'b'}]})).toThrow();
 expect(validateMemoryArguments('memory_update',{id:'01AAAAAAAAAAAAAAAAAAAAAAAA',expected_version:1,content:'legacy ok'})).toEqual({id:'01AAAAAAAAAAAAAAAAAAAAAAAA',expected_version:1,content:'legacy ok'});
 expect(()=>validateMemoryArguments('social_person_create',{name:'fixture',owner:'OTHER'})).toThrow();
 expect(()=>validateMemoryArguments('memory_search',{limit:51})).toThrow();
 expect(validateMemoryArguments('memory_search',{limit:20,space:'LINK'})).toEqual({limit:20,space:'LINK'});
});
it('keeps all twenty independent schemas in the actual Provider wire request',async()=>{
 const {OpenRouterRuntime}=await import('../src/runtime/index.js');
 let sent:Record<string,unknown>={};
 const runtime=new OpenRouterRuntime({apiKey:'fictional-only',model:'fixture',fetchImpl:async(_url,init)=>{
  sent=JSON.parse(String(init?.body));return new Response('data: {"choices":[{"delta":{"content":"fixture"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 }});
 await runtime.stream({requestId:'fixture',generationId:'fixture',conversationId:'fixture',agentId:'fixture',model:'fixture',systemPrompt:'',messages:[{messageId:'fixture',role:'user',content:'fictional'}],tools:MEMORY_DECLARATIONS},{sink:async()=>{},toolExecutor:{execute:async()=>({status:'completed'})}});
 const tools=sent.tools as Array<{function:{name:string;parameters:unknown}}>;
 expect(tools).toHaveLength(20);for(const t of tools)expect(t.function.parameters).toEqual(MEMORY_DECLARATIONS.find(d=>d.name===t.function.name)!.parameters);
});
