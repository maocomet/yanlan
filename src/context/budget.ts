import {DEFAULT_CONTEXT_TOKEN_BUDGET,estimateTokens}from'./truncation.js';
import{AppError}from'../errors/AppError.js';
export interface ContextBudget{source:'model-metadata'|'explicit-configuration'|'conservative-fallback';windowTokens:number;outputReserve:number;safetyReserve:number;toolReserve:number;noticeReserve:number;inputTokens:number;estimation:'heuristic-not-tokenizer'}
const positive=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:undefined;
export function resolveContextBudget(input:{contextLength?:number|null;params:Record<string,unknown>;capabilities:Record<string,unknown>;tools:unknown}):ContextBudget{
 const known=positive(input.contextLength),explicit=positive(input.capabilities.context_window_tokens),windowTokens=known??explicit??DEFAULT_CONTEXT_TOKEN_BUDGET;
 const outputReserve=positive(input.params.max_completion_tokens)??positive(input.params.max_output_tokens)??positive(input.params.max_tokens)??Math.min(2048,Math.floor(windowTokens/4));
 const safetyReserve=Math.max(128,Math.ceil(windowTokens*.1));
 const toolReserve=estimateTokens(JSON.stringify(input.tools)??'');
 const noticeReserve=256;
 const inputTokens=windowTokens-outputReserve-safetyReserve-toolReserve-noticeReserve;
 if(inputTokens<128)throw new AppError('validation_error',{message:'Configured context/output/tool reserve exceeds the model window',userMessage:'模型窗口不足以容纳输出预留及工具声明，请检查模型窗口与输出上限'});
 return{source:known?'model-metadata':explicit?'explicit-configuration':'conservative-fallback',windowTokens,outputReserve,safetyReserve,toolReserve,noticeReserve,inputTokens,estimation:'heuristic-not-tokenizer'};
}
