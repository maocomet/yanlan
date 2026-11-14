import {sql} from 'drizzle-orm';
import type {Database,DbClient} from '../db/db.js';
import type {SecretStore} from '../secret/SecretStore.js';
import {ProviderConnectionRepository,ProviderModelRepository,UserAccountRepository} from '../repository/index.js';
import {ProviderConnectionSecretService} from '../secret/provider-connection-secret.js';
import {normalizeProviderBaseUrl} from '../provider-endpoint-policy.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {AppError} from '../errors/AppError.js';
import {ulid} from '../types/ulid.js';
import {estimateTokens} from '../context/truncation.js';
import {embed,validateVector,EmbeddingError,type EmbeddingSelection} from './embedding.js';
import {digest,projection,fuse} from './projection.js';
export type Purpose='embedding'|'inspector'|'reviewer';
type Consent={allowed:boolean;fingerprint:string|null};
function reviewerTextOutput(modalities:unknown){return !Array.isArray(modalities)||modalities.length===0||modalities.includes('text');}
export interface RetrievalConfig extends Record<string,unknown> {agent_id:string;version:number;mode:'off'|'shadow'|'active';consents:Record<string,Consent>;daily_tokens:number;daily_requests:number}
export interface ModelRow extends Record<string,unknown>{purpose:Purpose;selection:EmbeddingSelection|null;version:number;verified_fingerprint:string|null;verified_dimensions:number|null}
export function fail(message:string):never{throw new AppError('validation_error',{message,userMessage:message});}
const conflict=()=>{throw new AppError('version_conflict',{message:'设置已变化，请重新读取后保存',userMessage:'设置已变化，请重新读取后保存'});};
export class MemoryRetrievalService{
 constructor(readonly db:Database,private secrets?:SecretStore,private fetcher?:typeof fetch){}
 async authorize(user:string,agent?:string){if((await new UserAccountRepository(this.db).getPrimary())?.id!==user)throw new AppError('not_found',{message:'资料不可访问'});if(agent)await this.assertAgent(agent);}
 async assertAgent(agent:string,db:DbClient=this.db){if(!(await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} AND status='active'`)).rows.length)throw new AppError('not_found',{message:'资料不可访问'});}
 async model(purpose:Purpose,db:DbClient=this.db):Promise<ModelRow>{return(await db.execute<ModelRow>(sql`SELECT * FROM memory_function_model_v2 WHERE purpose=${purpose}`)).rows[0]??{purpose,selection:null,version:0,verified_fingerprint:null,verified_dimensions:null};}
 async resolved(purpose:Purpose='embedding',db:DbClient=this.db){
  const model=await this.model(purpose,db);if(!model.selection)return null;
  const connection=await new ProviderConnectionRepository(db).findById(model.selection.connection_id);
  const selectedModel=purpose!=='embedding'?await new ProviderModelRepository(db).findByConnectionAndModel(model.selection.connection_id,model.selection.model):null;
  if(purpose!=='embedding'&&selectedModel?.available!==1)return null;
  if(purpose==='reviewer'&&!reviewerTextOutput(selectedModel?.outputModalities))return null;
  if(!connection||connection.enabled!==1||purpose==='embedding'&&connection.provider!=='openai-compatible')return null;
  if(purpose==='reviewer'&&!['openai-compatible','openrouter','glm','deepseek'].includes(connection.provider))return null;
  let base:string;try{base=normalizeProviderBaseUrl(connection.provider,connection.baseUrl);}catch{return null;}
  const fingerprint=digest({selection:model.selection,base,provider:connection.provider,key_ref:connection.keyRef,...(purpose==='reviewer'?{key_digest:digest(connection.apiKeyCiphertext??''),model_metadata:{contextLength:selectedModel?.contextLength,supportedParameters:selectedModel?.supportedParameters,inputModalities:selectedModel?.inputModalities,outputModalities:selectedModel?.outputModalities,pricing:selectedModel?.pricing,supportsStreaming:selectedModel?.supportsStreaming,outputCaps:Object.fromEntries(Object.entries((selectedModel?.rawMetadata??{}) as Record<string,unknown>).filter(([k])=>['max_output_tokens','max_completion_tokens','top_provider'].includes(k)))}}:{})});
  return{model,connection,base,fingerprint,verified:model.verified_fingerprint===fingerprint};
 }
 async modelsView(){
  const connections=await Promise.all((await new ProviderConnectionRepository(this.db).listEnabled()).filter(c=>['openai-compatible','openrouter','glm','deepseek'].includes(c.provider)).map(async c=>({id:c.id,name:c.name,embedding_adapter:c.provider==='openai-compatible',provider:c.provider,models:(await new ProviderModelRepository(this.db).listAvailableByConnectionId(c.id)).map(m=>({id:m.modelId,name:m.displayName??m.modelId,reviewer_compatible:reviewerTextOutput(m.outputModalities)}))})));
  const views=await Promise.all((['embedding','inspector','reviewer'] as const).map(async purpose=>{const m=await this.model(purpose),r=await this.resolved(purpose);return{purpose,selection:m.selection,version:m.version,status:!m.selection?'unconfigured':!r?'connection_unavailable':r.verified?'verified':'unverified',dimensions:r?.verified?m.verified_dimensions:null,fingerprint:r?.fingerprint??null};}));
  return{models:views,connections,inspector_runtime_enabled:true,reviewer_runtime_enabled:true};
 }
 async saveModel(purpose:Purpose,selection:EmbeddingSelection|null,version:number){
  if(!Number.isInteger(version)||version<0||selection===undefined||selection!==null&&(!selection||Array.isArray(selection)))fail('模型配置无效');
  if(selection){
   if(typeof selection.connection_id!=='string'||!selection.connection_id||selection.connection_id.length>100||typeof selection.model!=='string'||!selection.model.trim()||selection.model.length>200||Object.keys(selection).some(k=>!['connection_id','model','dimensions'].includes(k))||selection.dimensions!==undefined&&(!Number.isInteger(selection.dimensions)||selection.dimensions<1||selection.dimensions>16000))fail('请填写实际模型 ID 与有效维度');
   const c=await new ProviderConnectionRepository(this.db).findById(selection.connection_id);if(purpose!=='embedding'&&!(await new ProviderModelRepository(this.db).findByConnectionAndModel(selection.connection_id,selection.model))?.available)fail('请选择连接中现有的聊天模型');
   if(purpose==='reviewer'&&!reviewerTextOutput((await new ProviderModelRepository(this.db).findByConnectionAndModel(selection.connection_id,selection.model))?.outputModalities))fail('请选择能够输出文本的审核模型');
   if(!c||c.enabled!==1||purpose==='embedding'&&c.provider!=='openai-compatible'||!['openai-compatible','openrouter','glm','deepseek'].includes(c.provider))fail('此连接尚无对应能力适配，请选择兼容连接');
   try{normalizeProviderBaseUrl(c.provider,c.baseUrl);}catch{fail('连接地址无效');}
  }
  await this.db.transaction(async db=>{await db.execute(sql`SELECT pg_advisory_xact_lock(20261103,2)`);const old=await this.model(purpose,db);if(old.version!==version)conflict();await db.execute(sql`INSERT INTO memory_function_model_v2(purpose,selection) VALUES(${purpose},${JSON.stringify(selection)}::jsonb) ON CONFLICT(purpose) DO UPDATE SET selection=excluded.selection,version=memory_function_model_v2.version+1,verified_fingerprint=NULL,verified_dimensions=NULL,verified_at=NULL,verify_started_at=NULL,updated_at=now()`);});
  return this.modelsView();
 }
 async verify(confirm:boolean){
  if(!confirm)fail('能力校验会调用提供商，请明确确认');
  const r=await this.resolved();if(!r||!this.secrets)fail('Embedding 连接尚未配置');
  const claimed=await this.db.execute(sql`UPDATE memory_function_model_v2 SET verify_started_at=now() WHERE purpose='embedding' AND version=${r.model.version} AND (verify_started_at IS NULL OR verify_started_at<now()-interval '1 minute') RETURNING purpose`);if(!claimed.rows.length)fail('请稍后再验证');
  const key=await new ProviderConnectionSecretService(new ProviderConnectionRepository(this.db),this.secrets!).getDecryptedApiKey(r.connection);
  const out=await embed({baseUrl:r.base,key,selection:r.model.selection!,text:'Yanlan capability check. 虚构校验。'},this.fetcher);
  if((await this.resolved())?.fingerprint!==r.fingerprint)conflict();
  await this.db.execute(sql`UPDATE memory_function_model_v2 SET verified_fingerprint=${r.fingerprint},verified_dimensions=${out.vector.length},verified_at=now() WHERE purpose='embedding' AND version=${r.model.version}`);
  return this.modelsView();
 }
 async config(agent:string,db:DbClient=this.db):Promise<RetrievalConfig>{return(await db.execute<RetrievalConfig>(sql`SELECT * FROM memory_retrieval_config_v2 WHERE agent_id=${agent}`)).rows[0]??{agent_id:agent,version:0,mode:'off',consents:{},daily_tokens:100000,daily_requests:100};}
 async vectorAvailable(){try{return(await this.db.execute(sql`SELECT 1 FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace AND (SELECT count(*)=2 FROM pg_trigger WHERE tgname IN ('memory_vector_memory_v2','memory_vector_append_v2') AND tgenabled='O' AND tgrelid IN ('managed_memory'::regclass,'memory_append_v03'::regclass)) AND to_regclass('public.memory_embedding_value_v2') IS NOT NULL AND has_table_privilege(current_user,'public.memory_embedding_value_v2','SELECT') AND has_table_privilege(current_user,'public.memory_embedding_value_v2','INSERT') AND has_table_privilege(current_user,'public.memory_embedding_value_v2','UPDATE') AND has_table_privilege(current_user,'public.memory_embedding_value_v2','DELETE')`)).rows.length>0;}catch{return false;}}
 async view(agent:string){
  await this.assertAgent(agent);const c=await this.config(agent),r=await this.resolved();
  const inspector=await this.resolved('inspector');
  const stats=(await this.db.execute(sql`SELECT state,count(*)::int AS n FROM memory_embedding_index_v2 WHERE agent_id=${agent} GROUP BY state`)).rows;
  const jobs=(await this.db.execute(sql`SELECT status,count(*)::int AS n FROM memory_embedding_job_v2 WHERE agent_id=${agent} GROUP BY status`)).rows;
  const automatic=(await this.db.execute(sql`SELECT id AS generation_id,created_at,runtime_snapshot->'memory_recall'->'retrieval' AS metrics FROM generation WHERE agent_id=${agent} AND runtime_snapshot->'memory_recall'->'retrieval' IS NOT NULL ORDER BY created_at DESC LIMIT 5`)).rows;
  const recent=(await this.db.execute(sql`SELECT status,metrics,created_at FROM memory_shadow_run_v2 WHERE agent_id=${agent} ORDER BY created_at DESC LIMIT 5`)).rows;
  return{config:c,inspector:inspector?{name:inspector.connection.name,model:inspector.model.selection!.model,fingerprint:inspector.fingerprint}:null,model:r?{name:r.connection.name,model:r.model.selection!.model,verified:r.verified,fingerprint:r.fingerprint}:null,vector_available:await this.vectorAvailable(),index:stats,jobs,recent,automatic,active_supported:true,inspector_runtime_enabled:true,reviewer_runtime_enabled:true};
 }
 async save(agent:string,input:{version:number;mode:string;consents:Record<string,boolean>;daily_tokens:number;daily_requests:number}){
  if(!input||!Number.isInteger(input.version)||Object.keys(input).some(k=>!['version','mode','consents','daily_tokens','daily_requests'].includes(k))||!['off','shadow','active'].includes(input.mode)||!Number.isInteger(input.daily_tokens)||input.daily_tokens<1000||input.daily_tokens>1000000||!Number.isInteger(input.daily_requests)||input.daily_requests<1||input.daily_requests>1000||!input.consents||typeof input.consents!=='object'||Array.isArray(input.consents)||Object.keys(input.consents).some(k=>!['index','query','inspector'].includes(k))||Object.values(input.consents).some(v=>typeof v!=='boolean'))fail('检索配置无效；请选择关闭、影子或自动混合召回');
  await this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} AND status='active' FOR UPDATE`);await this.assertAgent(agent,db);const old=await this.config(agent,db);if(old.version!==input.version)conflict();
   const consents:Record<string,Consent>={};for(const scope of ['index','query','inspector']){const r=await this.resolved(scope==='inspector'?'inspector':'embedding',db);if(input.consents[scope]&&!r)fail('请先选择此范围的功能模型');consents[scope]={allowed:input.consents[scope]===true,fingerprint:r?.fingerprint??null};}
   await db.execute(sql`INSERT INTO memory_retrieval_config_v2(agent_id,mode,consents,daily_tokens,daily_requests) VALUES(${agent},${input.mode},${JSON.stringify(consents)}::jsonb,${input.daily_tokens},${input.daily_requests}) ON CONFLICT(agent_id) DO UPDATE SET version=memory_retrieval_config_v2.version+1,mode=excluded.mode,consents=excluded.consents,daily_tokens=excluded.daily_tokens,daily_requests=excluded.daily_requests,updated_at=now()`);
   if(input.mode==='off'||!consents.index!.allowed)await db.execute(sql`UPDATE memory_embedding_job_v2 SET status='cancelled',lease_token=NULL WHERE agent_id=${agent} AND status IN ('queued','running')`);
   if(input.mode==='off'||!consents.query!.allowed)await db.execute(sql`UPDATE memory_shadow_run_v2 SET status='skipped',lease_token=NULL,metrics='{"reason":"consent_revoked"}' WHERE agent_id=${agent} AND status IN ('queued','running')`);
  });return this.view(agent);
 }
 async permitted(agent:string,scope:'index'|'query',db:DbClient=this.db){const c=await this.config(agent,db),r=await this.resolved('embedding',db);const s=c.consents[scope];if(!['shadow','active'].includes(c.mode)||!s?.allowed||!r?.verified||s.fingerprint!==r.fingerprint||(await new ManagedMemoryService(db).settings(agent)).memory!=='managed')return null;await this.assertAgent(agent,db);return{c,r};}
 async reindex(agent:string,cursor=''){
  if(cursor.length>100)fail('分页标识无效');if(!await this.permitted(agent,'index'))fail('请先验证模型并单独允许索引外发');
  const rows=(await this.db.execute<{id:string}>(sql`SELECT id FROM managed_memory WHERE agent_id=${agent} AND read_policy='RECALL' AND fixed_slot IS NULL AND NOT(section='INTIMACY' AND keywords @> '["__yanlan_intimacy_preferences"]'::jsonb) AND deleted_at IS NULL AND lifecycle_state='active' AND id>${cursor} ORDER BY id LIMIT 21`)).rows;
  let queued=0;await this.db.transaction(async db=>{for(const m of rows.slice(0,20)){const result=await db.execute(sql`INSERT INTO memory_embedding_job_v2(agent_id,memory_id) VALUES(${agent},${m.id}) ON CONFLICT(agent_id,memory_id) DO UPDATE SET revision=memory_embedding_job_v2.revision+1,status='queued',attempts=0,lease_token=NULL,outbound_started_at=NULL,updated_at=now() WHERE memory_embedding_job_v2.status NOT IN ('running','queued') RETURNING memory_id`);queued+=result.rows.length;}});
  return{queued,scanned:Math.min(20,rows.length),next_cursor:rows.length>20?rows[19]!.id:null};
 }
 async erase(agent:string){await this.db.transaction(async db=>{if(await this.vectorAvailable())await db.execute(sql`DELETE FROM public.memory_embedding_value_v2 WHERE agent_id=${agent}`);await db.execute(sql`DELETE FROM memory_embedding_index_v2 WHERE agent_id=${agent}`);await db.execute(sql`DELETE FROM memory_embedding_job_v2 WHERE agent_id=${agent}`);});return this.view(agent);}
 async reserve(agent:string,tokens:number,scope:'index'|'query',token=ulid()){
  return this.db.transaction(async db=>{await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);const p=await this.permitted(agent,scope,db);if(!p)return false;
   await db.execute(sql`INSERT INTO memory_embedding_usage_v2(agent_id,day) VALUES(${agent},(now() AT TIME ZONE 'UTC')::date) ON CONFLICT DO NOTHING`);
   return(await db.execute(sql`UPDATE memory_embedding_usage_v2 SET requests=requests+1,reserved_tokens=reserved_tokens+${tokens},inflight_token=${token},inflight_until=now()+interval '30 seconds' WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date AND (inflight_until IS NULL OR inflight_until<now()) AND requests<${p.c.daily_requests} AND reserved_tokens+${tokens}<=${p.c.daily_tokens} RETURNING agent_id`)).rows.length>0;
  });
 }
 async request(agent:string,scope:'index'|'query',text:string,signal?:AbortSignal,expected?:{version:number;fingerprint:string},beforeOutbound?:()=>Promise<void>){
  const p=await this.permitted(agent,scope);if(expected&&(p?.c.version!==expected.version||p.r.fingerprint!==expected.fingerprint))throw new EmbeddingError('embedding_config_changed');if(!p||!this.secrets)throw new EmbeddingError('embedding_not_authorized');
  const token=ulid();
  if(estimateTokens(text)>8192)throw new EmbeddingError('embedding_input_limit');if(!await this.reserve(agent,estimateTokens(text),scope,token))throw new EmbeddingError('embedding_quota_or_consent');
  try{
  const latest=await this.permitted(agent,scope);if(!latest||latest.r.fingerprint!==p.r.fingerprint||latest.c.version!==p.c.version)throw new EmbeddingError('embedding_config_changed');
  const key=await new ProviderConnectionSecretService(new ProviderConnectionRepository(this.db),this.secrets).getDecryptedApiKey(p.r.connection);
  // Recheck immediately before outbound; revoke cannot retract already delivered requests.
  const beforeSend=await this.permitted(agent,scope);
  if(beforeSend?.r.fingerprint!==p.r.fingerprint||beforeSend.c.version!==p.c.version||signal?.aborted)throw new EmbeddingError('embedding_not_authorized');
  await beforeOutbound?.();
  if(signal?.aborted)throw new EmbeddingError('embedding_not_authorized');
  const result=await embed({baseUrl:p.r.base,key,selection:p.r.model.selection!,text,signal},this.fetcher);
  validateVector(result.vector,p.r.model.verified_dimensions!);
  if(result.tokens!==null)await this.db.execute(sql`UPDATE memory_embedding_usage_v2 SET actual_tokens=actual_tokens+${result.tokens} WHERE agent_id=${agent} AND day=(now() AT TIME ZONE 'UTC')::date`);
  return{...result,fingerprint:p.r.fingerprint,configVersion:p.c.version};
  }finally{await this.db.execute(sql`UPDATE memory_embedding_usage_v2 SET inflight_token=NULL,inflight_until=NULL WHERE agent_id=${agent} AND inflight_token=${token}`);}
 }
 async enqueueShadow(id:string,db:DbClient=this.db){
  await db.execute(sql`INSERT INTO memory_shadow_run_v2(generation_id,agent_id,status,metrics) SELECT g.id,g.agent_id,'queued',jsonb_build_object('config_version',c.version,'fingerprint',c.consents->'query'->>'fingerprint') FROM generation g JOIN conversation v ON v.id=g.conversation_id JOIN memory_retrieval_config_v2 c ON c.agent_id=g.agent_id WHERE g.id=${id} AND g.status='completed' AND g.parent_generation_id IS NULL AND g.created_at>=c.updated_at AND g.runtime_snapshot->'wakeup' IS NULL AND g.runtime_snapshot->'reading' IS NULL AND g.runtime_snapshot->'maintenance_task_id' IS NULL AND v.internal_task_id IS NULL AND v.deleted_at IS NULL AND c.mode='shadow' AND c.consents->'query'->>'allowed'='true' ON CONFLICT DO NOTHING`);
 }
 async shadow(id:string,signal?:AbortSignal){
  const g=(await this.db.execute<{agent_id:string;conversation_id:string;runtime_snapshot:{memory_recall?:{items?:{id:string;policy?:string}[]};context_messages?:{isTrigger?:boolean;content:string}[]};system_prompt_snapshot:string}>(sql`SELECT agent_id,conversation_id,runtime_snapshot,system_prompt_snapshot FROM generation WHERE id=${id} AND status='completed'`)).rows[0];
  if(!g)return{reason:'generation_unavailable'};
  const queued=(await this.db.execute<{metrics:{config_version:number;fingerprint:string}}>(sql`SELECT metrics FROM memory_shadow_run_v2 WHERE generation_id=${id}`)).rows[0];
  const p=await this.permitted(g.agent_id,'query');if(!p)return{reason:'query_not_authorized'};
  if(queued?.metrics.config_version!==p.c.version||queued.metrics.fingerprint!==p.r.fingerprint)return{reason:'configuration_changed'};
  if(!await this.vectorAvailable())return{reason:'vector_unavailable'};
  // Only frozen human text links; never attachment bodies, private reasoning or synthetic triggers.
  const links=(await this.db.execute<{message_id:string;content_snapshot:string;is_trigger:boolean}>(sql`SELECT l.message_id,m.content AS content_snapshot,l.is_trigger FROM generation_message_link l JOIN message m ON m.id=l.message_id JOIN generation g ON g.id=l.generation_id WHERE l.generation_id=${id} AND l.direction='input' AND l.role_snapshot IN ('user','assistant') AND m.source_event IS NULL AND NOT m.hidden AND m.deleted_at IS NULL AND m.content=coalesce((SELECT value->>'sourceContent' FROM jsonb_array_elements(g.runtime_snapshot->'context_messages') WHERE value->>'messageId'=l.message_id LIMIT 1),l.content_snapshot) ORDER BY l.is_trigger DESC,l.seq_in_generation DESC LIMIT 5`)).rows;
  if(!links.some(l=>l.is_trigger))return{reason:'no_user_trigger'};
  const query=Array.from(links.reverse().map(l=>l.content_snapshot).join('\n')).slice(-2000).join('');
  const start=Date.now();const out=await this.request(g.agent_id,'query',query,signal,{version:p.c.version,fingerprint:p.r.fingerprint});
  if((await this.permitted(g.agent_id,'query'))?.r.fingerprint!==out.fingerprint)return{reason:'configuration_changed'};
  const near=(await this.db.execute<{memory_id:string;memory_version:number;content_hash:string;distance:number}>(sql`SELECT i.memory_id,i.memory_version,i.content_hash,(v.embedding <=> ${JSON.stringify(out.vector)}::public.vector) AS distance FROM memory_embedding_index_v2 i JOIN public.memory_embedding_value_v2 v USING(agent_id,memory_id) JOIN managed_memory m ON m.id=i.memory_id AND m.agent_id=i.agent_id WHERE i.agent_id=${g.agent_id} AND i.fingerprint=${out.fingerprint} AND i.dimensions=${out.vector.length} AND v.fingerprint=i.fingerprint AND i.state='ready' AND m.version=i.memory_version AND m.append_epoch=i.append_epoch AND m.deleted_at IS NULL AND m.lifecycle_state='active' AND m.read_policy='RECALL' ORDER BY distance,i.memory_id LIMIT 20`)).rows;
  const valid:string[]=[];for(const row of near){const current=await projection(this.db,g.agent_id,row.memory_id);if(current?.hash===row.content_hash&&Number(row.distance)<=.35)valid.push(row.memory_id);}
  const lexical=(await new ManagedMemoryService(this.db).recall({agentId:g.agent_id,conversationId:g.conversation_id,includeAlways:false,triggerText:query,modeConfig:{},toolDeclarations:[]},{query,vectorIds:valid})).items.filter(i=>i.policy==='RECALL'&&i.matchedKeyword).map(i=>i.id).slice(0,20);
  const frozen=(g.runtime_snapshot.memory_recall?.items??[]).filter(i=>i.policy==='RECALL').map(i=>i.id);
  const merged=fuse(lexical,valid);
  return{reason:'shadow_only',keyword_count:lexical.length,vector_count:valid.length,fused_count:merged.length,legacy_frozen_count:frozen.length,frozen_overlap:merged.filter(id=>frozen.includes(id)).length,comparison:'post_generation_shadow',overlap:merged.filter(x=>lexical.includes(x)).length,elapsed_ms:Date.now()-start,input_tokens:out.tokens,context_modified:false};
 }
}
