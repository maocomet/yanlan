import {sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import type{NormalizedToolContextMessage}from'../runtime/types.js';
import {summarizeToolResult}from'../tools/summarize.js';
import {createHash}from'node:crypto';
import{redactDeep}from'../secret/redact.js';
export function modelToolResult(result:unknown,id:string,status='completed'):string {
 const safe=redactDeep(result),summary=summarizeToolResult(safe);
 return JSON.stringify(summary.truncated?{summary:summary.value,truncated:true,result_ref:{tool_call_id:id,read_tool:'read_history_result',sha256:createHash('sha256').update(JSON.stringify(safe)??'null').digest('hex'),status,original_bytes:summary.originalBytes}}:summary.value);
}
type Call={id:string;tool_name:string;arguments:unknown;status:string;result:unknown;error_detail:unknown;model_result?:string|null};
type Event={event_type:string;payload:unknown;seq:number};
export interface ToolTranscript{schemaVersion:1;source:'event-sequence'|'legacy-call-order';complete:boolean;pieces:NormalizedToolContextMessage[]}
/** No handlers are executed. These are immutable observations, not current tool state. */
export function buildToolTranscript(calls:Call[],events:Event[],status:string):ToolTranscript {
 const pieces:NormalizedToolContextMessage[]=[],byId=new Map(calls.map(c=>[c.id,c])),started=new Set<string>(),ended=new Set<string>(),textByMessage=new Map<string,string>();
 const ordered=calls.every(c=>events.some(e=>e.event_type==='tool.started'&&(e.payload as {tool_call_id?:unknown}|null)?.tool_call_id===c.id));
 const causalEvents=ordered?events:[];
 let buffer='';
 const flush=()=>{if(buffer){pieces.push({role:'assistant',content:buffer,toolCalls:[]});buffer='';}};
 const start=(c:Call)=>{flush();const prior=pieces.at(-1);const frame={toolCallId:c.id,toolName:c.tool_name,arguments:c.arguments};
  if(prior?.role==='assistant'&&prior.toolCalls.length)prior.toolCalls.push(frame);else pieces.push({role:'assistant',toolCalls:[frame]});started.add(c.id);};
 const finish=(c:Call)=>{flush();if(!started.has(c.id))start(c);pieces.push({role:'tool',toolCallId:c.id,content:c.status==='completed'?c.model_result??modelToolResult(c.result,c.id):JSON.stringify({status:c.status,error:c.error_detail??null,result_unavailable:true,historical:true})});ended.add(c.id);};
 for(const e of causalEvents){const p=(e.payload??{})as Record<string,unknown>,mid=String(p.message_id??'');
  if((e.event_type==='text.delta'||e.event_type==='message.delta')&&typeof p.delta==='string'){buffer+=p.delta;textByMessage.set(mid,(textByMessage.get(mid)??'')+p.delta);}
  else if(e.event_type==='message.completed'&&typeof p.content==='string'){const prior=textByMessage.get(mid)??'';if(p.content.startsWith(prior))buffer+=p.content.slice(prior.length);else if(!prior)buffer+=p.content;flush();}
  else if(e.event_type==='tool.started'){const c=byId.get(String(p.tool_call_id));if(c&&!started.has(c.id))start(c);}
  else if(e.event_type==='tool.completed'){const c=byId.get(String(p.tool_call_id));if(c&&!ended.has(c.id))finish(c);}
 }
 flush();
 if(!ordered&&calls.length)pieces.unshift({role:'assistant',content:'[Historical tool order reconstructed from call_seq; original event ordering is unavailable. Results are stored observations, not re-executed/live data.]',toolCalls:[]});
 for(const c of calls){if(!ended.has(c.id))finish(c);}
 if(!ordered){const finals=events.filter(e=>e.event_type==='message.completed');
  if(finals.length)for(const e of finals){const p=e.payload as {content?:unknown};if(typeof p.content==='string')pieces.push({role:'assistant',content:p.content,toolCalls:[]});}
  else {const text=events.filter(e=>e.event_type==='text.delta'||e.event_type==='message.delta').map(e=>String((e.payload as {delta?:unknown})?.delta??'')).join('');if(text)pieces.push({role:'assistant',content:text,toolCalls:[]});}
 }
 if(status!=='completed'&&pieces.length)pieces.push({role:'assistant',content:`[Historical generation ${status}; reply/tool execution may be incomplete.]`,toolCalls:[]});
 return {schemaVersion:1,source:ordered?'event-sequence':'legacy-call-order',complete:status==='completed',pieces};
}
/** Freeze before transient SSE retention can prune the causal record. Called under terminal CAS lock. */
export async function freezeToolTranscript(db:DbClient,gid:string):Promise<void>{
 const calls=(await db.execute(sql`SELECT * FROM tool_call WHERE generation_id=${gid} ORDER BY call_seq`)).rows as unknown as Call[];
 const gen=(await db.execute(sql`SELECT status,runtime_snapshot FROM generation WHERE id=${gid}`)).rows[0];if(!gen)return;
 const snapshot=gen.runtime_snapshot as import('../chat/types.js').RuntimeSnapshot;
 const existing=new Set((snapshot.context_messages??[]).flatMap(m=>(m.historyAfter??[]).flatMap(p=>p.role==='tool'?[p.toolCallId]:p.toolCalls.map(c=>c.toolCallId))));
 const prefix=(snapshot.retry_tool_context??[]).flatMap<NormalizedToolContextMessage>(p=>p.role==='tool'?(existing.has(p.toolCallId)?[]:[p]):p.toolCalls.length?([{...p,toolCalls:p.toolCalls.filter(c=>!existing.has(c.toolCallId))}].filter(p=>p.toolCalls.length)):[p]);
 if(!calls.length&&!prefix.length&&gen.status==='completed')return;
 const events=(await db.execute(sql`SELECT event_type,payload,seq FROM generation_event WHERE generation_id=${gid} ORDER BY seq`)).rows as unknown as Event[];
 const transcript=buildToolTranscript(calls,events,String(gen.status));
 if(prefix.length)transcript.pieces.unshift(...prefix);
 if(transcript.pieces.length)await db.execute(sql`UPDATE generation SET context_transcript=${JSON.stringify(transcript)}::jsonb WHERE id=${gid}`);
}
