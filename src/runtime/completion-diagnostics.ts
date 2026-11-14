import type{NormalizedUsage}from'./types.js';
export interface CompletionDiagnostics{version:1;finish_reason:string|null;output_limit:number|null;local_output_reserve:number|null;response_rounds:number;tool_batches_executed:number;tool_calls_executed:number;body_characters:number;reasoning_characters:number;output_tokens:number|null;reasoning_tokens:number|null;transport_completion:'done'|'finish_reason'|'unknown'}
const integer=(v:unknown):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null;
const reasons=new Set(['stop','length','tool_calls','content_filter','error','max_tokens','sensitive','model_context_window_exceeded','network_error','unknown']);
/** Never copy arbitrary fields, finish-reason text, arguments or model content. */
export function safeCompletionDiagnostics(value:unknown):CompletionDiagnostics|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const v=value as Record<string,unknown>;
 return{version:1,finish_reason:v.finish_reason===null||v.finish_reason===undefined?null:reasons.has(String(v.finish_reason))?String(v.finish_reason):'unknown',output_limit:integer(v.output_limit),local_output_reserve:integer(v.local_output_reserve),response_rounds:Math.min(50,integer(v.response_rounds)??0),tool_batches_executed:Math.min(49,integer(v.tool_batches_executed)??0),tool_calls_executed:integer(v.tool_calls_executed)??0,body_characters:integer(v.body_characters)??0,reasoning_characters:integer(v.reasoning_characters)??0,output_tokens:integer(v.output_tokens),reasoning_tokens:integer(v.reasoning_tokens),transport_completion:v.transport_completion==='done'?'done':v.transport_completion==='finish_reason'?'finish_reason':'unknown'};
}
export function completionDiagnostics(params:Record<string,unknown>,reserve:number|undefined,state:{finishReason?:string|null;streamDone?:boolean;content:string;reasoningCharacters?:number},rounds:number,batches:number,calls:number,usage:NormalizedUsage|null):CompletionDiagnostics{
 return safeCompletionDiagnostics({finish_reason:state.finishReason??null,output_limit:params.max_completion_tokens??params.max_output_tokens??params.max_tokens??null,local_output_reserve:reserve??null,response_rounds:rounds,tool_batches_executed:batches,tool_calls_executed:calls,body_characters:state.content.length,reasoning_characters:state.reasoningCharacters??0,output_tokens:usage?.outputTokens??null,reasoning_tokens:usage?.reasoningTokens??null,transport_completion:state.streamDone?'done':state.finishReason?'finish_reason':'unknown'})!;
}
