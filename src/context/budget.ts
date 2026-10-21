import {DEFAULT_CONTEXT_TOKEN_BUDGET,estimateTokens}from'./truncation.js';
import{AppError}from'../errors/AppError.js';
export interface ContextBudget{source:'model-metadata'|'claude-model-reference'|'explicit-configuration'|'conservative-fallback';windowTokens:number;outputReserve:number;safetyReserve:number;toolReserve:number;noticeReserve:number;inputTokens:number;toolCount:number;estimation:'heuristic-not-tokenizer';warning?:string}
const positive=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:undefined;
export function validateContextConfiguration(caps:Record<string,unknown>):void{
 if(caps.context_window_mode!==undefined&&!['auto','manual'].includes(String(caps.context_window_mode)))throw new AppError('validation_error',{message:'Invalid context_window_mode',userMessage:'上下文模式必须为自动或手动'});
 if(caps.context_window_tokens!==undefined&&(!positive(caps.context_window_tokens)||Number(caps.context_window_tokens)>16777216))throw new AppError('validation_error',{message:'Invalid context_window_tokens',userMessage:'上下文窗口须为1～16777216的正整数'});
 if(caps.context_window_mode==='manual'&&!positive(caps.context_window_tokens))throw new AppError('validation_error',{message:'Manual context window required',userMessage:'手动模式需要填写有效上下文窗口'});
}
export function resolveContextBudget(input:{contextLength?:number|null;params:Record<string,unknown>;capabilities:Record<string,unknown>;tools:unknown;runtimeType?:string;model?:string}):ContextBudget{
 validateContextConfiguration(input.capabilities);
 // Base Claude Code window only; never assume optional 1M entitlement or remap an alias.
 const cliKnown=input.runtimeType==='external'&&input.params.adapter==='claude-code'&&/^claude-sonnet-4-(?:5(?:-20250929)?|6)$/.test(input.model??'')?200000:undefined;
 const known=positive(input.contextLength)??cliKnown,explicit=input.capabilities.context_window_mode==='auto'?undefined:positive(input.capabilities.context_window_tokens),windowTokens=explicit??known??DEFAULT_CONTEXT_TOKEN_BUDGET;
 if(cliKnown&&explicit&&explicit>cliKnown)throw new AppError('validation_error',{message:'Unverified extended Claude Code window',userMessage:'当前识别的 Claude Code 标准窗口为200000；尚未验证扩展窗口权限，不能通过手动数值启用1M。'});
 const tools=Array.isArray(input.tools)?input.tools:[];
 const maxTools=positive(input.capabilities.max_tools);
 if(maxTools&&tools.length>maxTools)throw new AppError('validation_error',{message:'Configured provider tool count exceeded',userMessage:`当前启用 ${tools.length} 个工具，配置的接口上限为 ${maxTools}；请减少工具后重试。未自动关闭任何工具。`});
 const outputReserve=positive(input.params.max_completion_tokens)??positive(input.params.max_output_tokens)??positive(input.params.max_tokens)??Math.min(2048,Math.floor(windowTokens/4));
 const safetyReserve=Math.max(128,Math.ceil(windowTokens*.1));
 // Count the actual provider declaration shape once, not internal provenance or disabled tools.
 const wireTools=tools.map((t:{name:string;description?:string;parameters?:unknown})=>({type:'function',function:{name:t.name,...(t.description?{description:t.description}:{}),...(t.parameters?{parameters:t.parameters}:{})}}));
 const toolReserve=tools.length?estimateTokens(JSON.stringify(wireTools)):0;const noticeReserve=256;
 const inputTokens=windowTokens-outputReserve-safetyReserve-toolReserve-noticeReserve;
 if(inputTokens<128)throw new AppError('validation_error',{message:'Configured context/output/tool reserve exceeds the model window',userMessage:`当前窗口 ${windowTokens}，工具 ${tools.length} 个约占 ${toolReserve} tokens，输出预留 ${outputReserve}。请在伙伴「其他设置」配置可靠窗口或减少工具；未自动关闭工具。`});
 return{source:explicit?'explicit-configuration':positive(input.contextLength)?'model-metadata':cliKnown?'claude-model-reference':'conservative-fallback',windowTokens,outputReserve,safetyReserve,toolReserve,noticeReserve,inputTokens,toolCount:tools.length,estimation:'heuristic-not-tokenizer',...(!explicit&&!known?{warning:'模型窗口未知；32768仅为保守发送预算，并非已验证能力，请配置真实窗口'}:{})};
}
