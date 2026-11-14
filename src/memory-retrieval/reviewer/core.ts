import { reviewerOutputBudget } from './budget.js';
import { REVIEWER_POLICY, REVIEWER_POLICY_VERSION } from './policy.js';
import { estimateTokens } from '../../context/truncation.js';
import { resolveContextBudget } from '../../context/budget.js';
import { ProviderModelRepository } from '../../repository/index.js';
import type { MemoryRetrievalService } from '../service.js';
import type { RuntimeRegistry } from '../../runtime/registry.js';
import { ulid } from '../../types/ulid.js';
import type { GenerationCompletedPayload } from '../../events/types.js';
export interface ReviewerOutputMetrics {reasoning_tokens:number|null;visible_output_tokens:number|null;body_characters:number;visible_output_estimate:number;visible_output_budget:number;output_budget_source:string;reasoning_headroom:number}
export interface ReviewerFailureMetrics extends Partial<ReviewerOutputMetrics> {finish_reason:string|null;input_tokens:number|null;output_tokens:number|null;estimated_input:number;output_limit:number;reviewer_duration_ms:number;actual_cost:number|null;currency:string|null}
export class ReviewerError extends Error { constructor(readonly code:string,readonly diagnostics?:ReviewerFailureMetrics){super(code);} }
export interface ReviewCandidate {id:string;kind:string;title:string;excerpt:string;version:number;appendEpoch:number;contentHash:string;occurredAt?:string}
export interface ReviewInput {agentId:string;querySourceKey:string;currentUserText:string;auxiliary?:string;candidates:ReviewCandidate[];fingerprint:string;policyVersion:string}
export interface ReviewResult {selected_ids:string[];status:'selected'|'empty';durationMs:number;inputTokens:number|null;outputTokens:number|null;finishReason:string|null;estimatedInput:number;outputLimit:number;outputMetrics?:ReviewerOutputMetrics;costAmount?:number|null;currency?:string|null}
export type ReviewerRunner=(input:ReviewInput,signal:AbortSignal,beforeSend:(estimated:number,output:number)=>Promise<void>)=>Promise<ReviewResult>;
export function parseReview(text:string,ids:string[]):string[]{
 if(text.length>8192)throw new ReviewerError('reviewer_output_limit');
 let value:unknown;try{value=JSON.parse(text);}catch{throw new ReviewerError('reviewer_invalid_json');}
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==1||!Object.hasOwn(value,'selected_ids'))throw new ReviewerError('reviewer_invalid_schema');
 const selected=(value as {selected_ids:unknown}).selected_ids;
 if(!Array.isArray(selected)||selected.length>4||selected.some(id=>typeof id!=='string'||!ids.includes(id))||new Set(selected).size!==selected.length)throw new ReviewerError('reviewer_invalid_ids');
 return selected;
}
export function reviewerPrompt(input:ReviewInput){
 if(input.policyVersion!==REVIEWER_POLICY_VERSION||!input.currentUserText.trim()||Array.from(input.currentUserText).length>2000||!input.candidates.length||input.candidates.length>12||new Set(input.candidates.map(c=>c.id)).size!==input.candidates.length||input.candidates.some(c=>Array.from(c.title).length>64||Array.from(c.excerpt).length>200))throw new ReviewerError('reviewer_input_limit');
 return JSON.stringify({current_user:input.currentUserText,...(input.auxiliary?{necessary_previous_prose:Array.from(input.auxiliary).slice(0,400).join('')}:{}),candidates:input.candidates.map(c=>({id:c.id,kind:c.kind,title:c.title,excerpt:c.excerpt,...(c.occurredAt?{occurred_at:c.occurredAt}:{})}))});
}
/** Existing provider adapters and secret/URL policy, but no tools, DB handle, native Session or chat Lifecycle in the request. */
export function reviewerRuntime(service:MemoryRetrievalService,registry:()=>RuntimeRegistry|undefined):ReviewerRunner{return async(input,signal,beforeSend)=>{
 const started=Date.now(),r=await service.resolved('reviewer'),engine=registry();if(!r||r.fingerprint!==input.fingerprint||!engine)throw new ReviewerError('reviewer_model_unavailable');
 const m=await new ProviderModelRepository(service.db).findByConnectionAndModel(r.connection.id,r.model.selection!.model);if(!m)throw new ReviewerError('reviewer_model_unavailable');
 const outputPolicy=reviewerOutputBudget({runtimeType:r.connection.provider,baseUrl:r.base,model:r.model.selection!.model,contextLength:m.contextLength,rawMetadata:m.rawMetadata,params:{},capabilities:{},tools:[]}),output=outputPolicy.total;
 const parameters=Array.isArray(m.supportedParameters)?m.supportedParameters:[];
 const outputField=['openai-compatible','openrouter'].includes(r.connection.provider)&&parameters.includes('max_completion_tokens')&&!parameters.includes('max_tokens')?'max_completion_tokens':'max_tokens';
 const params={[outputField]:output,...(m.supportsStreaming===0?{stream:false}:{})};
 const budget=resolveContextBudget({runtimeType:r.connection.provider,baseUrl:r.base,model:r.model.selection!.model,contextLength:m.contextLength,params,capabilities:{},tools:[]});
 const prompt=reviewerPrompt(input),tokens=estimateTokens(prompt)+estimateTokens(REVIEWER_POLICY);
 if(tokens>Math.min(4096,budget.inputTokens)||output<64)throw new ReviewerError('reviewer_context_limit');
 const runtime=await engine.get(r.connection.provider,{request_purpose:'recall-reviewer-shadow',runtime_type:r.connection.provider,base_url:r.base,key_ref:r.connection.keyRef,model:r.model.selection!.model,params,capabilities:{}});
 const controller=new AbortController(),combined=AbortSignal.any([signal,controller.signal,AbortSignal.timeout(20000)]);
 let text='',finish:string|null=null,inputTokens:number|null=null,outputTokens:number|null=null,reasoningTokens:number|null=null,costAmount:number|null=null,currency:string|null=null,tool=false;
 await beforeSend(tokens,output);if(combined.aborted)throw new ReviewerError('reviewer_cancelled');
 const outcome=await runtime.stream({generationId:ulid(),conversationId:'recall-reviewer-shadow',agentId:input.agentId,model:r.model.selection!.model,systemPrompt:REVIEWER_POLICY,messages:[{messageId:ulid(),role:'user',isTrigger:true,content:prompt}],tools:[],params,contextTokenBudget:budget.inputTokens,outputTokenReserve:output},{signal:combined,sink:async(type,payload)=>{
  if(type==='tool.started'){tool=true;controller.abort();}if(type==='text.delta'){text+=(payload as{delta:string}).delta;if(text.length>8192||estimateTokens(text)>outputPolicy.visible)controller.abort();}
  if(type==='generation.completed'||type==='generation.error'){const p=payload as GenerationCompletedPayload;const d=p.completion_diagnostics;finish=typeof d?.finish_reason==='string'&&['stop','tool_calls','length','max_tokens','max_output_tokens','end_turn','content_filter','error'].includes(d.finish_reason)?d.finish_reason:null;const u=p.usage as {accuracy?:string;inputTokens?:number;outputTokens?:number;reasoningTokens?:number;costAmount?:number;currency?:string}|undefined;inputTokens=u?.accuracy==='official'?(u.inputTokens??null):null;outputTokens=u?.accuracy==='official'?(u.outputTokens??d?.output_tokens??null):null;reasoningTokens=u?.accuracy==='official'?(u.reasoningTokens??d?.reasoning_tokens??null):null;costAmount=u?.accuracy==='official'&&Number.isFinite(u.costAmount)&&u.costAmount!>=0?u.costAmount!:null;currency=costAmount!==null&&typeof u?.currency==='string'&&/^[A-Z]{3}$/.test(u.currency)?u.currency:null;}
 }});
 const outputMetrics=():ReviewerOutputMetrics=>({reasoning_tokens:reasoningTokens,visible_output_tokens:outputTokens!==null&&reasoningTokens!==null&&reasoningTokens>=0&&reasoningTokens<=outputTokens?outputTokens-reasoningTokens:null,body_characters:Array.from(text).length,visible_output_estimate:estimateTokens(text),visible_output_budget:outputPolicy.visible,output_budget_source:outputPolicy.source,reasoning_headroom:outputPolicy.reasoningHeadroom});
 const failure=(code:string)=>new ReviewerError(code,{...outputMetrics(),finish_reason:finish,input_tokens:inputTokens,output_tokens:outputTokens,estimated_input:tokens,output_limit:output,reviewer_duration_ms:Date.now()-started,actual_cost:costAmount,currency});
 if(tool)throw failure('reviewer_unexpected_tool');
 if(text.length>8192||estimateTokens(text)>outputPolicy.visible)throw failure('reviewer_output_limit');
 if(combined.aborted)throw failure('reviewer_timeout_or_cancelled');
 if(outcome.error?.code==='model_output_exhausted'||['length','max_tokens','max_output_tokens'].includes(finish??''))throw failure('reviewer_output_exhausted');
 if(outcome.status!=='completed'){const code=outcome.error?.code;throw failure(code&&['rate_limit','timeout','stream_interrupted','provider_overloaded','provider_error','provider_unconfigured','empty_response','context_budget_exceeded'].includes(code)?'reviewer_'+code:'reviewer_provider_failed');}
 if(['content_filter','error'].includes(finish??''))throw failure('reviewer_provider_failed');
 let selected_ids:string[];try{selected_ids=parseReview(text,input.candidates.map(c=>c.id));}catch(error){throw failure(error instanceof ReviewerError?error.code:'reviewer_invalid_schema');}return{selected_ids,status:selected_ids.length?'selected':'empty',durationMs:Date.now()-started,inputTokens,outputTokens,finishReason:finish,estimatedInput:tokens,outputLimit:output,outputMetrics:outputMetrics(),costAmount,currency};
};}
