import {DEFAULT_CONTEXT_TOKEN_BUDGET,estimateTokens}from'./truncation.js';
import{AppError}from'../errors/AppError.js';
export interface ContextBudget{source:'model-metadata'|'official-model-reference'|'claude-model-reference'|'explicit-configuration'|'conservative-fallback';windowTokens:number;outputReserve:number;safetyReserve:number;toolReserve:number;noticeReserve:number;inputTokens:number;toolCount:number;estimation:'heuristic-not-tokenizer';warning?:string;maintenanceToolGrowthReserve?:number;maintenance?:{outputLimitSource:string;verifiedOutputLimit:number|null;reasoningEffort?:string}}
const positive=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:undefined;
export function validateContextConfiguration(caps:Record<string,unknown>):void{
 if(caps.context_window_mode!==undefined&&!['auto','manual'].includes(String(caps.context_window_mode)))throw new AppError('validation_error',{message:'Invalid context_window_mode',userMessage:'上下文模式必须为自动或手动'});
 if(caps.context_window_tokens!==undefined&&(!positive(caps.context_window_tokens)||Number(caps.context_window_tokens)>16777216))throw new AppError('validation_error',{message:'Invalid context_window_tokens',userMessage:'上下文窗口须为1～16777216的正整数'});
 if(caps.context_window_mode==='manual'&&!positive(caps.context_window_tokens))throw new AppError('validation_error',{message:'Manual context window required',userMessage:'手动模式需要填写有效上下文窗口'});
}
/** Official GLM-5.2 standard endpoint only. Never infer reseller limits from its model ID. */
export function officialGlm52Window(baseUrl:unknown,model:unknown):number|undefined{
 try{const u=new URL(String(baseUrl));if(model==='glm-5.2'&&u.protocol==='https:'&&(!u.port||u.port==='443')&&!u.username&&!u.password&&!u.search&&!u.hash&&['open.bigmodel.cn','api.z.ai'].includes(u.hostname)&&/^\/api\/paas\/v4\/?$/.test(u.pathname))return 1000000;}catch{/* unknown endpoint */}return;
}
export function resolveContextBudget(input:{contextLength?:number|null;params:Record<string,unknown>;capabilities:Record<string,unknown>;tools:unknown;runtimeType?:string;model?:string;baseUrl?:string|null}):ContextBudget{
 validateContextConfiguration(input.capabilities);
 // Exact Claude model references only: legacy Sonnet standard 200K; Opus 5.5 native 1M.
 // Never infer these capacities for aliases or non-Claude-Code providers.
 const cliKnown=input.runtimeType==='external'&&input.params.adapter==='claude-code'?(input.model==='claude-opus-5-5'?1000000:/^claude-sonnet-4-(?:5(?:-20250929)?|6)$/.test(input.model??'')?200000:undefined):undefined;
 // Verified via kiro-cli 3.8.0 ACP V3 C1 context_usage breakdown (200K window for claude-sonnet-4.5 / claude-haiku-4.5).
 const kiroKnown=input.runtimeType==='kiro-cli'?(/^claude-(?:sonnet|haiku)-4\.5$/.test(input.model??'')?200000:undefined):undefined;
 const glmKnown=officialGlm52Window(input.baseUrl,input.model);
 const known=positive(input.contextLength)??cliKnown??kiroKnown??glmKnown,explicit=input.capabilities.context_window_mode==='auto'?undefined:positive(input.capabilities.context_window_tokens),windowTokens=explicit??known??DEFAULT_CONTEXT_TOKEN_BUDGET;
 if(cliKnown&&explicit&&explicit>cliKnown)throw new AppError('validation_error',{message:'Unverified extended Claude Code window',userMessage:`当前识别的 Claude Code 模型窗口为${cliKnown}；不能通过手动数值启用未经验证的扩展窗口。`});
 if(kiroKnown&&explicit&&explicit>kiroKnown)throw new AppError('validation_error',{message:'Unverified extended Kiro model window',userMessage:`当前识别的 Kiro 模型窗口为${kiroKnown}；不能通过手动数值启用未经验证的扩展窗口。`});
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
 return{source:explicit?'explicit-configuration':positive(input.contextLength)?'model-metadata':cliKnown||kiroKnown?'claude-model-reference':glmKnown?'official-model-reference':'conservative-fallback',windowTokens,outputReserve,safetyReserve,toolReserve,noticeReserve,inputTokens,toolCount:tools.length,estimation:'heuristic-not-tokenizer',...(!explicit&&!known?{warning:'模型窗口未知；32768仅为保守发送预算，并非已验证能力，请配置真实窗口'}:{})};
}

/** Maintenance-only policy. Do not infer a reseller's limits from a model name. */
export function resolveMaintenanceBudget(input:Parameters<typeof resolveContextBudget>[0]&{baseUrl?:string|null;rawMetadata?:unknown}){
 const params={...input.params};
 if(input.runtimeType==='external'||input.runtimeType==='kiro-cli')return{budget:resolveContextBudget(input),params};
 let officialGlm=false;
 try{const u=new URL(input.baseUrl??'');officialGlm=u.protocol==='https:'&&(!u.port||u.port==='443')&&!u.username&&!u.password&&/^\/api\/paas\/v4\/?$/.test(u.pathname)&&['open.bigmodel.cn','api.z.ai'].includes(u.hostname)&&/^glm-5\.3-flash(?:x)?$/.test(input.model??'');}catch{/* Unknown origin: no model-name capability assumption. */}
 // Official standard API reference publishes 1M context. Use 1,000,000 conservatively;
 // metadata and explicit manual settings still take priority, never infer reseller capacity.
 const glm52=officialGlm52Window(input.baseUrl,input.model)!==undefined;
 const referencedWindow=(officialGlm||glm52)&&!positive(input.contextLength);
 const effectiveInput={...input,...(referencedWindow?{contextLength:1000000}:{})};
 const original=resolveContextBudget(effectiveInput);
 const raw=input.rawMetadata&&typeof input.rawMetadata==='object'?input.rawMetadata as Record<string,unknown>:{};
 const top=raw.top_provider&&typeof raw.top_provider==='object'?raw.top_provider as Record<string,unknown>:{};
 const metadata=positive(top.max_completion_tokens)??positive(raw.max_output_tokens)??positive(raw.max_completion_tokens);
 // Official GLM-5.3 Flash/X reference: 128K output; thinking cannot be disabled.
 // https://docs.z.ai/guides/vlm/glm-5.3-flash (verified 2026-10-23).
 const hardLimit=metadata?(officialGlm||glm52?Math.min(metadata,131072):metadata):officialGlm||glm52?131072:undefined;
 const explicit=positive(params.max_completion_tokens)??positive(params.max_output_tokens)??positive(params.max_tokens);
 if(explicit&&hardLimit&&explicit>hardLimit)throw new AppError('validation_error',{message:'Maintenance output exceeds verified provider limit',userMessage:'整理输出配置超过当前模型或提供商已知上限，请调整模型参数。'});
 const source=explicit?'explicit-configuration':metadata?'provider-metadata':officialGlm||glm52?'official-glm-reference':'unchanged-conservative-fallback';
 // Keep the existing input window: larger output reduces input and invokes normal causal chunking.
 const selected=explicit??(hardLimit?Math.min(officialGlm||glm52?16384:8192,hardLimit,Math.floor(original.windowTokens/2)):original.outputReserve);
 if(!explicit)params.max_tokens=selected;
 // This documented parameter is restricted to the official endpoint/model, maintenance only.
 if(officialGlm&&params.reasoning_effort===undefined)params.reasoning_effort='low';
 const budget=resolveContextBudget({...effectiveInput,params});
 if(referencedWindow&&budget.source==='model-metadata')budget.source='official-model-reference';
 budget.maintenance={outputLimitSource:source,verifiedOutputLimit:hardLimit??null,...(officialGlm?{reasoningEffort:String(params.reasoning_effort)}:{})};
 return{budget,params};
}

/** Leave bounded space for Skill pages, tool arguments/results and correction feedback. */
export function maintenanceToolGrowthReserve(inputTokens:number):number{return Math.min(8192,Math.max(2048,Math.ceil(inputTokens/3)));}
