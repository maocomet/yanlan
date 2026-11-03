import {sql}from'drizzle-orm';
import type{DbClient}from'../db/db.js';
import type{HistoryRound}from'../context/types.js';
import {AppError}from'../errors/AppError.js';
export interface ContextEpoch{id:string;ordinal:number;conversation_id:string;boundary_user_seq:number;basis_generation_ids:string[];basis_message_ids:string[];memory_initialization:unknown}
export async function currentEpoch(db:DbClient,conversationId:string):Promise<ContextEpoch|undefined>{
 return(await db.execute<ContextEpoch&Record<string,unknown>>(sql`SELECT e.* FROM context_epoch_v1 e JOIN conversation c ON c.current_epoch_id=e.id WHERE c.id=${conversationId}`)).rows[0];
}
export async function filterEpochHistory(db:DbClient,conversationId:string,rounds:HistoryRound[]):Promise<HistoryRound[]>{
 const epoch=await currentEpoch(db,conversationId);if(!epoch)return rounds;
 const ids=rounds.flatMap(r=>r.messages.filter(m=>m.isTrigger).map(m=>m.messageId));
 if(!ids.length)return rounds.filter(r=>r.readingSummary&&(r.readingSummary.seq>epoch.boundary_user_seq||epoch.basis_message_ids.includes(r.readingSummary.messageId))||(r.wakeup||r.sharedReading)&&(r.contextEpochId===epoch.id||epoch.basis_generation_ids.includes(r.generationId)));
 const rows=await db.execute<{id:string;conversation_seq:number}>(sql`SELECT id,conversation_seq FROM message WHERE conversation_id=${conversationId} AND id IN (${sql.join(ids.map(id=>sql`${id}`),sql`,`)})`);
 const newer=new Set(rows.rows.filter(m=>m.conversation_seq>epoch.boundary_user_seq).map(m=>m.id));const basis=new Set(epoch.basis_generation_ids);
 return rounds.filter(r=>r.readingSummary&&(r.readingSummary.seq>epoch.boundary_user_seq||epoch.basis_message_ids.includes(r.readingSummary.messageId))||basis.has(r.generationId)||((r.wakeup||r.sharedReading)&&r.contextEpochId===epoch.id)||r.messages.some(m=>m.isTrigger&&newer.has(m.messageId)));
}
export async function assertCurrentEpoch(db:DbClient,conversationId:string,snapshot:{context_epoch_id?:string}):Promise<void>{
 const epoch=await currentEpoch(db,conversationId);
 if((epoch?.id??null)!==(snapshot.context_epoch_id??null))throw new AppError('invalid_state',{message:'Generation belongs to an earlier context epoch',userMessage:'这条回复属于之前的上下文周期，暂不支持跨周期重新生成；请在当前聊天继续发送新消息。'});
}

/** Restrict reads before loading private bodies and tool results from old epochs. */
export async function epochTriggerIds(db:DbClient,conversationId:string):Promise<string[]|undefined>{
 const epoch=await currentEpoch(db,conversationId);if(!epoch)return;
 const basis=epoch.basis_generation_ids;
 const rows=await db.execute<{id:string}>(sql`SELECT m.id FROM message m WHERE m.conversation_id=${conversationId} AND m.role='user' AND m.deleted_at IS NULL AND (m.conversation_seq>${epoch.boundary_user_seq} OR EXISTS(SELECT 1 FROM generation_message_link l WHERE l.message_id=m.id AND l.is_trigger AND l.generation_id IN (${basis.length?sql.join(basis.map(id=>sql`${id}`),sql`, `):sql`NULL`})))`);
 return rows.rows.map(m=>m.id);
}
