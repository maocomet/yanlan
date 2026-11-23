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
export interface ReviewerFailureMetrics extends Partial<ReviewerOutputMetrics> {source_reason?:string;invalid_id_count?:number;finish_reason:string|null;input_tokens:number|null;output_tokens:number|null;estimated_input:number;output_limit:number;reviewer_duration_ms:number;actual_cost:number|null;currency:string|null}
export class ReviewerError extends Error { constructor(readonly code:string,readonly diagnostics?:Partial<ReviewerFailureMetrics>){super(code);} }
export interface ReviewCandidate {id:string;kind:string;title:string;excerpt:string;version:number;appendEpoch:number;contentHash:string;occurredAt?:string;keywords?:string[];excerptMode?:string;truncated?:boolean}
export interface ReviewInput {agentId:string;querySourceKey:string;currentUserText:string;auxiliary?:string;candidates:ReviewCandidate[];fingerprint:string;policyVersion:string}
export interface ReviewResult {selected_ids:string[];status:'selected'|'empty';durationMs:number;inputTokens:number|null;outputTokens:number|null;finishReason:string|null;estimatedInput:number;outputLimit:number;outputMetrics?:ReviewerOutputMetrics;costAmount?:number|null;currency?:string|null}
export type ReviewerRunner=(input:ReviewInput,signal:AbortSignal,beforeSend:(estimated:number,output:number)=>Promise<void>)=>Promise<ReviewResult>;
export function parseReview(text:string,ids:string[]):string[]{
 let payload=text.trim();
 const fence=payload.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```\s*$/i);
 if(fence&&!fence[1]!.trimStart().startsWith('```'))payload=fence[1]!.trim();
 let value:unknown;try{value=JSON.parse(payload);}catch{throw new ReviewerError('reviewer_invalid_json');}
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==1||!Object.hasOwn(value,'selected_ids'))throw new ReviewerError('reviewer_invalid_schema');
 const selected=(value as {selected_ids:unknown}).selected_ids;
 if(!Array.isArray(selected)||selected.some(id=>typeof id!=='string'))throw new ReviewerError('reviewer_invalid_ids');
 const allowed=new Set(ids);
 const invalid=selected.filter(id=>!allowed.has(id));
 if(invalid.length)throw new ReviewerError('reviewer_invalid_ids',{invalid_id_count:invalid.length});
 const seen=new Set<string>();
 return selected.filter(id=>seen.has(id)?false:(seen.add(id),true));
}
export function reviewerPrompt(input:ReviewInput){
 if(input.policyVersion!==REVIEWER_POLICY_VERSION||!input.currentUserText.trim()||Array.from(input.currentUserText).length>2000||!input.candidates.length||new Set(input.candidates.map(c=>c.id)).size!==input.candidates.length||input.candidates.some(c=>Array.from(c.title).length>64||Array.from(c.excerpt).length>400))throw new ReviewerError('reviewer_input_limit');
 return JSON.stringify({current_user:input.currentUserText,...(input.auxiliary?{necessary_previous_prose:Array.from(input.auxiliary).slice(0,400).join('')}:{}),candidates:input.candidates.map(c=>({id:c.id,kind:c.kind,title:c.title,keywords:c.keywords??[],excerpt:c.excerpt,excerpt_mode:c.excerptMode??'legacy_prefix',truncated:c.truncated??true,...(c.occurredAt?{occurred_at:c.occurredAt}:{})}))});
}
/** Existing provider adapters and secret/URL policy, but no tools, DB handle, native Session or chat Lifecycle in the request. */
export function reviewerRuntime(service:MemoryRetrievalService,registry:()=>RuntimeRegistry|undefined):ReviewerRunner{return async(input,signal,beforeSend)=>{
 const started=Date.now(),r=await service.resolved('reviewer'),engine=registry();if(!r||r.fingerprint!==input.fingerprint||!engine)throw new ReviewerError('reviewer_model_unavailable');
 const m=await new ProviderModelRepository(service.db).findByConnectionAndModel(r.connection.id,r.model.selection!.model);if(!m)throw new ReviewerError('reviewer_model_unavailable');
 const outputPolicy=reviewerOutputBudget({runtimeType:r.connection.provider,baseUrl:r.base,model:r.model.selection!.model,contextLength:m.contextLength,rawMetadata:m.rawMetadata,params:{},capabilities:{},tools:[]}),output=outputPolicy.total;
 // Provider defaults govern actual output; this reserve is input accounting only.
 const params=m.supportsStreaming===0?{stream:false}:{};
 const budget=resolveContextBudget({runtimeType:r.connection.provider,baseUrl:r.base,model:r.model.selection!.model,contextLength:m.contextLength,params,capabilities:{},tools:[]});
 const prompt=reviewerPrompt(input),tokens=estimateTokens(prompt)+estimateTokens(REVIEWER_POLICY);
 if(tokens>budget.inputTokens||output<64)throw new ReviewerError('reviewer_context_limit');
 const runtime=await engine.get(r.connection.provider,{request_purpose:'recall-reviewer-shadow',runtime_type:r.connection.provider,base_url:r.base,key_ref:r.connection.keyRef,model:r.model.selection!.model,params,capabilities:{}});
 const controller=new AbortController(),combined=AbortSignal.any([signal,controller.signal]);
 let text='',finish:string|null=null,inputTokens:number|null=null,outputTokens:number|null=null,reasoningTokens:number|null=null,costAmount:number|null=null,currency:string|null=null,tool=false;
 await beforeSend(tokens,output);if(combined.aborted)throw new ReviewerError('reviewer_cancelled');
 const outcome=await runtime.stream({generationId:ulid(),conversationId:'recall-reviewer-shadow',agentId:input.agentId,model:r.model.selection!.model,systemPrompt:REVIEWER_POLICY,messages:[{messageId:ulid(),role:'user',isTrigger:true,content:prompt}],tools:[],params,contextTokenBudget:budget.inputTokens,outputTokenReserve:output},{signal:combined,sink:async(type,payload)=>{
  if(type==='tool.started'){tool=true;controller.abort();}if(type==='text.delta'){text+=(payload as{delta:string}).delta;}
  if(type==='generation.completed'||type==='generation.error'){const p=payload as GenerationCompletedPayload;const d=p.completion_diagnostics;finish=typeof d?.finish_reason==='string'&&['stop','tool_calls','length','max_tokens','max_output_tokens','end_turn','content_filter','error'].includes(d.finish_reason)?d.finish_reason:null;const u=p.usage as {accuracy?:string;inputTokens?:number;outputTokens?:number;reasoningTokens?:number;costAmount?:number;currency?:string}|undefined;inputTokens=u?.accuracy==='official'?(u.inputTokens??null):null;outputTokens=u?.accuracy==='official'?(u.outputTokens??d?.output_tokens??null):null;reasoningTokens=u?.accuracy==='official'?(u.reasoningTokens??d?.reasoning_tokens??null):null;costAmount=u?.accuracy==='official'&&Number.isFinite(u.costAmount)&&u.costAmount!>=0?u.costAmount!:null;currency=costAmount!==null&&typeof u?.currency==='string'&&/^[A-Z]{3}$/.test(u.currency)?u.currency:null;}
 }});
 const outputMetrics=():ReviewerOutputMetrics=>({reasoning_tokens:reasoningTokens,visible_output_tokens:outputTokens!==null&&reasoningTokens!==null&&reasoningTokens>=0&&reasoningTokens<=outputTokens?outputTokens-reasoningTokens:null,body_characters:Array.from(text).length,visible_output_estimate:estimateTokens(text),visible_output_budget:outputPolicy.visible,output_budget_source:outputPolicy.source,reasoning_headroom:outputPolicy.reasoningHeadroom});
 const failure=(code:string)=>new ReviewerError(code,{...outputMetrics(),finish_reason:finish,input_tokens:inputTokens,output_tokens:outputTokens,estimated_input:tokens,output_limit:0,reviewer_duration_ms:Date.now()-started,actual_cost:costAmount,currency});
 if(tool)throw failure('reviewer_unexpected_tool');
 if(combined.aborted)throw failure('reviewer_cancelled');
 if(outcome.error?.code==='model_output_exhausted'||['length','max_tokens','max_output_tokens'].includes(finish??''))throw failure('reviewer_output_exhausted');
 if(outcome.status!=='completed'){const code=outcome.error?.code;throw failure(code&&['rate_limit','timeout','stream_interrupted','provider_overloaded','provider_error','provider_unconfigured','empty_response','context_budget_exceeded'].includes(code)?'reviewer_'+code:'reviewer_provider_failed');}
 if(['content_filter','error'].includes(finish??''))throw failure('reviewer_provider_failed');
 let selected_ids:string[];try{selected_ids=parseReview(text,input.candidates.map(c=>c.id));}catch(error){throw failure(error instanceof ReviewerError?error.code:'reviewer_invalid_schema');}return{selected_ids,status:selected_ids.length?'selected':'empty',durationMs:Date.now()-started,inputTokens,outputTokens,finishReason:finish,estimatedInput:tokens,outputLimit:0,outputMetrics:outputMetrics(),costAmount,currency};
};}
