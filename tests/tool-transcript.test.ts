import{it,expect}from'vitest';
import{buildToolTranscript,modelToolResult}from'../src/context/tool-transcript.js';
import{toolContextToWireMessages}from'../src/runtime/tool-loop.js';
it('preserves intermediate text, parallel call grouping, completion order and explicit failure',()=>{
 const calls=['a','b'].map((id,i)=>({id,tool_name:'fixture_'+id,arguments:{i},status:i?'failed':'completed',result:{value:'virtual'},error_detail:i?{message:'fictional failure'}:null,model_result:i?null:'{"value":"virtual"}'}));
 const event=(event_type:string,payload:unknown,seq:number)=>({event_type,payload,seq});
 const t=buildToolTranscript(calls,[event('text.delta',{message_id:'m',delta:'before'},1),event('tool.started',{tool_call_id:'a'},2),event('tool.started',{tool_call_id:'b'},3),event('tool.completed',{tool_call_id:'b'},4),event('tool.completed',{tool_call_id:'a'},5),event('text.delta',{message_id:'m',delta:'after'},6),event('message.completed',{message_id:'m',content:'beforeafter'},7)],'completed');
 const wire=toolContextToWireMessages(t.pieces);expect(wire.map(m=>m.role)).toEqual(['assistant','assistant','tool','tool','assistant']);expect(wire[0]!.content).toBe('before');expect(wire[4]!.content).toBe('after');expect(wire[2]!.tool_call_id).toBe('b');expect(String(wire[2]!.content)).toContain('failed');expect(JSON.stringify(wire)).not.toContain('beforeafter');
});
it('large model results contain an explicit immutable read reference and full hash, not a fictitious complete body',()=>{
 const raw={fictional:'猫'.repeat(15000)};const result=JSON.parse(modelToolResult(raw,'fixture-id'));
 expect(result.truncated).toBe(true);expect(result.result_ref.read_tool).toBe('read_history_result');expect(result.result_ref.original_bytes).toBeGreaterThan(40000);expect(result.result_ref.sha256).toMatch(/^[0-9a-f]{64}$/);
});
it('cancelled or incomplete calls never acquire a fabricated successful result',()=>{
 const t=buildToolTranscript([{id:'a',tool_name:'fictional_write',arguments:{},status:'cancelled',result:null,error_detail:null}],[{seq:1,event_type:'tool.started',payload:{tool_call_id:'a'}}],'aborted');
 expect(JSON.stringify(t)).toContain('cancelled');expect(JSON.stringify(t)).toContain('result_unavailable');expect(t.complete).toBe(false);
});

it('marks pruned legacy ordering as uncertain and never puts the final answer before its reconstructed tools',()=>{
 const transcript=buildToolTranscript([{id:'t',tool_name:'fictional_read',arguments:{},status:'completed',result:{virtual:true},error_detail:null}],[{seq:9,event_type:'message.completed',payload:{message_id:'m',content:'final answer'}}],'completed');
 expect(transcript.source).toBe('legacy-call-order');expect(transcript.pieces[0]).toMatchObject({role:'assistant',content:expect.stringContaining('ordering is unavailable')});expect(transcript.pieces.at(-1)).toMatchObject({role:'assistant',content:'final answer'});expect(transcript.pieces[2]!.role).toBe('tool');
});
