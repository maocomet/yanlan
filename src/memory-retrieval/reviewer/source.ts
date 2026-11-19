import { sql } from 'drizzle-orm';
import type { DbClient } from '../../db/db.js';
import { digest } from '../projection.js';
import { planQuery } from '../scoring-experiment/query.js';
import type { NormalizedInputMessage } from '../../runtime/types.js';
import type { RecallContextEntry } from '../../context/recall-dedup.js';
import { nativeRecallEntries } from '../../context/native-recall.js';
import { ReviewerError } from './core.js';
export type ReviewerExecutionMode='active'|'shadow';
const changed=(reason:string)=>new ReviewerError('reviewer_source_changed',{source_reason:reason});
/** Frozen evidence validation, separate from native delivery/dedup reconstruction. */
export async function reviewerSourceProof(db:DbClient,id:string,agent:string,mode:ReviewerExecutionMode='active'){
 const g=(await db.execute<{id:string;conversation_id:string;created_at:Date;epoch:string|null;current_epoch_id:string|null;epoch_owned:boolean;invalid_inputs:boolean;cc:{mode?:string;requestedSessionId?:string}|null;frozen_ids:string[];references:RecallContextEntry[];internal_query:string|null}>(sql`SELECT g.id,g.conversation_id,g.created_at,g.runtime_snapshot->>'context_epoch_id' epoch,c.current_epoch_id,
 (g.runtime_snapshot->>'context_epoch_id' IS NULL OR EXISTS(SELECT 1 FROM context_epoch_v1 e WHERE e.id=g.runtime_snapshot->>'context_epoch_id' AND e.conversation_id=g.conversation_id)) epoch_owned,
 EXISTS(SELECT 1 FROM generation_message_link l LEFT JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='input' AND l.role_snapshot IN ('user','assistant') AND (m.id IS NULL OR m.conversation_id<>g.conversation_id OR m.role<>l.role_snapshot OR m.deleted_at IS NOT NULL OR m.hidden OR coalesce(m.edited_at>g.created_at,false))) invalid_inputs,
 g.runtime_snapshot->'cc' cc,coalesce(g.runtime_snapshot->'wakeup'->>'prompt',(SELECT value->>'content' FROM jsonb_array_elements(coalesce(g.runtime_snapshot->'context_messages','[]')) value WHERE value->>'isTrigger'='true' AND (value->>'messageId' LIKE 'reading-trigger:%' OR value->>'messageId' LIKE 'wakeup:%') LIMIT 1)) internal_query,
 coalesce(jsonb_path_query_array(g.runtime_snapshot,'$.memory_recall.items[*] ? (@.policy == "RECALL").id'),'[]') AS frozen_ids,
 coalesce(jsonb_path_query_array(g.runtime_snapshot,'$.context_messages[*] ? (@.isTrigger != true).recallReferences[*]'),'[]') AS references
 FROM generation g JOIN conversation c ON c.id=g.conversation_id AND c.agent_id=g.agent_id JOIN ai_actor a ON a.id=g.agent_id
 WHERE g.id=${id} AND g.agent_id=${agent} AND g.status IN ('pending','running','completed') AND c.deleted_at IS NULL AND c.internal_task_id IS NULL AND a.status='active'
 AND g.runtime_snapshot->'maintenance_task_id' IS NULL AND (${mode}<>'shadow' OR g.status='completed')`)).rows[0];
 if(!g)throw changed('generation_unavailable');
 if(!g.epoch_owned)throw changed('epoch_ownership');
 if(mode==='active'&&g.epoch!==g.current_epoch_id)throw changed('epoch_changed');
 if(g.invalid_inputs)throw changed('input_deleted_edited_or_wrong_scope');
 // Historical input links may include a terminal round's frozen RECALL suffix,
 // including an aborted/failed round retained by HistoryBuilder. This proves
 // authored-vs-reference composition only, never successful model delivery.
 // Accept only an exact, same-message/same-conversation terminal-origin proof;
 // never strip arbitrary text, trust a prefix, or treat an aborted input as proof of native delivery. Active Epoch checks remain strict.
 const rows=(await db.execute<{id:string;content:string;original:string;role:'user'|'assistant';is_trigger:boolean;edited_after:boolean;stale_selection:boolean;reference_only_difference:boolean}>(sql`WITH frozen AS MATERIALIZED (SELECT value->>'messageId' id,value->>'sourceContent' source FROM generation gen CROSS JOIN LATERAL jsonb_array_elements(coalesce(gen.runtime_snapshot->'context_messages','[]')) WHERE gen.id=${id}), inputs AS (SELECT m.id,m.content,coalesce(frozen.source,l.content_snapshot) original,l.role_snapshot AS role,l.is_trigger,
 coalesce(m.edited_at>gen.created_at,false) edited_after,
 EXISTS(SELECT 1 FROM chat_turn_selection s WHERE s.message_id=m.id AND s.generation_id<>gen.id) stale_selection
 FROM generation_message_link l JOIN message m ON m.id=l.message_id JOIN generation gen ON gen.id=l.generation_id LEFT JOIN frozen ON frozen.id=m.id
 WHERE l.generation_id=${id} AND l.direction='input' AND l.role_snapshot IN ('user','assistant') AND m.conversation_id=${g.conversation_id} AND m.source_event IS NULL AND NOT m.hidden AND m.deleted_at IS NULL
 ORDER BY l.seq_in_generation)
 SELECT inputs.*,CASE WHEN content<>original AND role='user' AND NOT is_trigger THEN EXISTS(
  SELECT 1 FROM generation_message_link origin JOIN generation first ON first.id=origin.generation_id
  WHERE origin.message_id=inputs.id AND origin.direction='input' AND origin.is_trigger AND origin.role_snapshot='user'
   AND first.agent_id=${agent} AND first.conversation_id=${g.conversation_id} AND first.status IN ('completed','aborted','failed')
   AND first.created_at<=(SELECT created_at FROM generation WHERE id=${id})
   AND origin.content_snapshot=inputs.content
   AND inputs.original=origin.content_snapshot||(first.runtime_snapshot->'memory_recall'->>'renderedReference')
 ) ELSE false END AS reference_only_difference FROM inputs`)).rows;
 const trigger=rows.filter(r=>r.is_trigger&&r.role==='user');
 if(!trigger.length&&!g.internal_query||rows.some(r=>!r.is_trigger&&r.content!==r.original&&!r.reference_only_difference&&!r.edited_after)||trigger.some(r=>r.content!==r.original||r.edited_after||r.stale_selection))throw changed('trigger_or_frozen_input_mismatch');
 const hist=rows.filter(r=>!r.is_trigger).slice(-2),query=planQuery(trigger.map(r=>({role:r.role,prose:r.content,effective:true,internal:false})),hist.map(r=>({role:r.role,prose:r.reference_only_difference?r.content:r.original,effective:true,internal:false})),'pending');
 if(!query.current&&g.internal_query)query.current=Array.from(g.internal_query.normalize('NFKC').trim()).slice(0,2000).join('');
 const sourceKey=digest({agent,conversation:g.conversation_id,epoch:g.epoch,rows:rows.map(r=>[r.id,digest(r.original)]),internal:g.internal_query?digest(g.internal_query):null,id});query.sourceKey=sourceKey;
 return{g,rows,query,sourceKey};
}
export async function shadowSource(db:DbClient,id:string,agent:string,mode:ReviewerExecutionMode='active'){
 const {g,query,sourceKey}=await reviewerSourceProof(db,id,agent,mode);
 let validNativeIds:Set<string>|undefined;
 if(g.cc?.requestedSessionId){
  // Keep exact PostgreSQL timestamp precision at compaction/current-generation boundaries.
  // The shared chat helper remains unchanged; shadow cannot reuse a compacted replay itself.
  const runs=(await db.execute<{id:string;eligible:boolean}>(sql`WITH boundary AS (
   SELECT max(old.created_at) at FROM generation old JOIN cc_generation_run r ON r.generation_id=old.id WHERE old.agent_id=${agent} AND old.conversation_id=${g.conversation_id} AND (r.captured_session_id=${g.cc.requestedSessionId} OR (r.session_mode='resume' AND r.requested_session_id=${g.cc.requestedSessionId})) AND old.runtime_snapshot->>'native_context_visibility'='compacted-unverified'
  ) SELECT old.id,old.status='completed' AND old.created_at>coalesce(boundary.at,'epoch'::timestamptz) AND old.created_at<(SELECT created_at FROM generation WHERE id=${id}) AS eligible FROM generation old JOIN cc_generation_run r ON r.generation_id=old.id CROSS JOIN boundary WHERE old.agent_id=${agent} AND old.conversation_id=${g.conversation_id} AND r.captured_session_id=${g.cc.requestedSessionId}`)).rows;
  validNativeIds=new Set(runs.filter(r=>r.eligible).map(r=>r.id));
 }
 const native=g.cc?.requestedSessionId?await nativeRecallEntries(db,g.cc.requestedSessionId,{agentId:agent,conversationId:g.conversation_id}):[];
 const before=native.filter(e=>validNativeIds?.has(e.generationId));
 // For native continuation the backend replay is not proof of native delivery (same rule as GenerationCreateService).
 const references=g.cc&&g.cc.mode!=='new'?[]:g.references;
 const retainedMessages:NormalizedInputMessage[]=references.length?[{messageId:'shadow-effective-reference-only',role:'user',content:'',recallReferences:references}]:[];
 return{sourceKey,query,g,scope:{agentId:agent,sourceKey,currentSourceKey:sourceKey,retainedMessages,nativeReferences:before}};
}
