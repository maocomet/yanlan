import {GenerationRepository,ToolCallRepository}from'../repository/index.js';
import type{DbClient}from'../db/db.js';
import type{NormalizedToolContextMessage}from'../runtime/types.js';
import type{RuntimeSnapshot}from'../chat/types.js';
import{modelToolResult}from'./tool-transcript.js';
/** Freeze the exact completed ancestor observations, never rerun their handlers. */
export async function freezeRetryTools(db:DbClient,parentId:string):Promise<NormalizedToolContextMessage[]>{
 const generations=new GenerationRepository(db),tools=new ToolCallRepository(db),parent=await generations.findById(parentId);
 if(!parent)return[];
 const chain:NonNullable<typeof parent>[]=[],seen=new Set<string>();let current:Awaited<ReturnType<GenerationRepository['findById']>>=parent;
 for(let depth=0;current&&depth<64;depth++){
  if(seen.has(current.id)||current.conversationId!==parent.conversationId)throw Error('Invalid retry ancestry');
  seen.add(current.id);chain.push(current);
  const snapshot=current.runtimeSnapshot as RuntimeSnapshot;
  if(snapshot.last_turn_rebuild||snapshot.retry_tool_context||!current.parentGenerationId)break;
  current=await generations.findById(current.parentGenerationId);
 }
 if(current?.parentGenerationId&&chain.length>=64)throw Error('Retry ancestry exceeds safe reconstruction bound');
 const out:NormalizedToolContextMessage[]=[];
 for(const gen of chain.reverse()){
  const snapshot=gen.runtimeSnapshot as RuntimeSnapshot;
  if(!snapshot.last_turn_rebuild&&snapshot.retry_tool_context)out.push(...structuredClone(snapshot.retry_tool_context));
  for(const call of await tools.listByGeneration(gen.id))if(call.status==='completed')out.push({role:'assistant',toolCalls:[{toolCallId:call.id,toolName:call.toolName,arguments:call.arguments}]},{role:'tool',toolCallId:call.id,content:call.modelResult??modelToolResult(call.result,call.id)});
 }
 return out;
}
