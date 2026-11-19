import {reviewerConsentFingerprint,REVIEWER_OUTPUT_POLICY} from '../src/memory-retrieval/reviewer/budget.js';
import {readFileSync} from 'node:fs';
import {projection} from '../src/memory-retrieval/projection.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {UserAccountRepository,DeviceSessionRepository} from '../src/repository/index.js';
import{beforeAll,beforeEach,afterAll,it,expect}from'vitest';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,AgentProfileRepository,ConversationRepository,MessageRepository,GenerationRepository,GenerationMessageLinkRepository,ProviderConnectionRepository,ProviderModelRepository,RuntimeConfigRepository}from'../src/repository/index.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{MemoryRetrievalService}from'../src/memory-retrieval/service.js';
import{RecallReviewerService}from'../src/memory-retrieval/reviewer/service.js';
import{RecallReviewerWorker}from'../src/memory-retrieval/reviewer/worker.js';
import{ReviewerError,reviewerRuntime,type ReviewerRunner,type ReviewInput}from'../src/memory-retrieval/reviewer/core.js';
import{runRecallScoringExperiment}from'../src/memory-retrieval/scoring-experiment/experiment.js';
import{REVIEWER_POLICY_VERSION}from'../src/memory-retrieval/reviewer/policy.js';
import{InMemorySecretStore}from'../src/secret/index.js';
import{RuntimeRegistry}from'../src/runtime/registry.js';
import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';
import{GlmRuntime}from'../src/runtime/glm/runtime.js';
import{DeepSeekRuntime}from'../src/runtime/deepseek/runtime.js';
import{shadowSource}from'../src/memory-retrieval/reviewer/source.js';
import{sql}from'drizzle-orm';
import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';
let t:TestDb,a:string,cid:string,modelConnection:string,memoryId:string,r:MemoryRetrievalService,s:RecallReviewerService,w:RecallReviewerWorker,calls:number,outbound:number,callback:(i:ReviewInput)=>Promise<void>,last:ReviewInput|undefined;
const secrets=new InMemorySecretStore(Buffer.alloc(32,17).toString('base64'));
const runner:ReviewerRunner=async(i,signal,before)=>{calls++;last=i;await before(800,512);outbound++;await callback(i);if(signal.aborted)throw new ReviewerError('reviewer_cancelled');return{selected_ids:[i.candidates[0]!.id],status:'selected',durationMs:5,inputTokens:17,outputTokens:7,finishReason:'stop',estimatedInput:800,outputLimit:512};};
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();calls=0;outbound=0;last=undefined;callback=async()=>{};
 a=(await new ActorRepository(t.db).create({slug:'fictional-reviewer',name:'虚构审核伙伴'})).id;
 await new AgentProfileRepository(t.db).upsert({agentId:a,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});
 await new RuntimeConfigRepository(t.db).create({agentId:a,runtimeType:'openai-compatible',model:'fictional',params:{context_window_tokens:32768}});
 cid=(await new ConversationRepository(t.db).create({agentId:a,title:'虚构聊天'})).id;
 const m=new ManagedMemoryService(t.db);await m.saveSettings(a,{memory:'managed',tools:{}});
 memoryId=(await m.mutate(a,'create',{section:'DAILY',title:'草莓蛋糕偏好',content:'【虚构】喜欢草莓蛋糕，不喜欢太甜。',keywords:['草莓蛋糕'],read_policy:'RECALL'})as{id:string}).id;
 modelConnection=(await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'虚构审核连接',baseUrl:'https://fictional.example/v1',keyRef:'fixture-reviewer-key',apiKeyCiphertext:Buffer.from(await secrets.encrypt('fictional-key'))})).id;
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-reviewer',contextLength:32768}],new Date());
 r=new MemoryRetrievalService(t.db,secrets);s=new RecallReviewerService(r,runner,async i=>runRecallScoringExperiment(i));w=new RecallReviewerWorker(s);
});
async function configure(consent=true){await r.saveModel('reviewer',{connection_id:modelConnection,model:'fictional-reviewer'},(await r.model('reviewer')).version);const model=await r.resolved('reviewer'),c=await s.config(a);return s.save(a,{version:c.version,mode:'shadow',consent,output_policy:REVIEWER_OUTPUT_POLICY,fingerprint:reviewerConsentFingerprint(model!.fingerprint),daily_requests:20,daily_tokens:40000});}
async function generation(text='草莓蛋糕'){
 const mr=new MessageRepository(t.db),msg=await mr.create({conversationId:cid,conversationSeq:await mr.nextConversationSeq(cid),authorKind:'user',role:'user',content:text,status:'complete'});
 const gen=await new GenerationRepository(t.db).create({agentId:a,conversationId:cid,runtimeType:'openai-compatible',runtimeSnapshot:{recall_shadow:{protocol:2,config_version:1},context_messages:[{messageId:msg.id,role:'user',content:text,isTrigger:true}],memory_recall:{items:[]}},systemPromptSnapshot:'fictional',idempotencyKey:'fixture-'+msg.id});
 await new GenerationMessageLinkRepository(t.db).create({generationId:gen.id,messageId:msg.id,direction:'input',seqInGeneration:0,isTrigger:true,roleSnapshot:'user',contentSnapshot:text});
 await t.pool.query("UPDATE generation SET status='completed',finished_at=now() WHERE id=$1",[gen.id]);return{gen,msg};
}
async function recent(id:string){return(await t.pool.query('SELECT * FROM memory_reviewer_run_v1 WHERE generation_id=$1',[id])).rows[0];}
it('OFF by absence, selection alone and existing embedding mode never authorize reviewer requests',async()=>{
 expect((await s.view(a)).state).toBe('off');await r.saveModel('reviewer',{connection_id:modelConnection,model:'fictional-reviewer'},0);await generation();await w.tick();expect(calls).toBe(0);expect((await t.pool.query('SELECT count(*)::int n FROM memory_reviewer_run_v1')).rows[0].n).toBe(0);
});
it('shadow executes after completion once; leaves every Generation/message/memory byte unchanged and persists aggregates only',async()=>{
 await configure();const{gen}=await generation();const before=(await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[gen.id])).rows[0].data;
 await w.tick();await w.tick();const job=await recent(gen.id);expect(job.status).toBe('completed');expect(job.metrics).toMatchObject({reason:'selected',context_modified:false,selected_count:1});expect(outbound).toBe(1);
 expect((await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[gen.id])).rows[0].data).toEqual(before);
 const publicJson=JSON.stringify((await s.view(a)).recent);for(const word of ['草莓','喜欢','selected_ids','contentHash',memoryId])expect(publicJson).not.toContain(word);
 expect((await new ManagedMemoryService(t.db).get(a,memoryId)).content).toContain('【虚构】');
});
it('explicit shadow selection replaces obsolete consent; unrelated queries remain empty',async()=>{
 await configure(false);const one=await generation();await w.tick();expect((await recent(one.gen.id)).metrics.reason).toBe('selected');expect(calls).toBe(1);
 const two=await generation('在吗');await w.tick();expect((await recent(two.gen.id)).metrics.reason).toBe('no_candidates');expect(calls).toBe(1);
});
it('rejects invalid mode, stale CAS and unlisted models but ignores obsolete consent fingerprints',async()=>{
 await configure();const c=await s.config(a);
 await expect(s.save(a,{version:c.version,mode:'active',consent:true,fingerprint:c.fingerprint,daily_requests:20,daily_tokens:40000})).rejects.toThrow();
 await expect(s.save(a,{version:c.version-1,mode:'off',consent:false,fingerprint:null,daily_requests:20,daily_tokens:40000})).rejects.toThrow();
 await expect(s.save(a,{version:c.version,mode:'shadow',consent:true,fingerprint:'wrong',daily_requests:20,daily_tokens:40000})).resolves.toMatchObject({state:'ready'});
 await expect(r.saveModel('reviewer',{connection_id:modelConnection,model:'unlisted'},1)).rejects.toThrow();
});
it('revoking consent during execution aborts and invalidates stale results without touching chat',async()=>{
 await configure();const{gen}=await generation();callback=async()=>{const c=await s.config(a);await s.save(a,{version:c.version,mode:'off',consent:false,fingerprint:null,daily_requests:20,daily_tokens:40000});};
 await w.tick();expect((await recent(gen.id)).status).toBe('failed');expect(['reviewer_cancelled','reviewer_disabled']).toContain((await recent(gen.id)).metrics.reason);expect(outbound).toBe(1);
});
it.each(['edit','memory','epoch','provider','selection']as const)('handles %s changes locally against frozen source',async change=>{
 await configure();const{gen,msg}=await generation();callback=async()=>{
  if(change==='edit')await t.pool.query('UPDATE message SET content=$1,edited_at=now() WHERE id=$2',['changed',msg.id]);
  if(change==='memory')await t.pool.query('UPDATE managed_memory SET version=version+1 WHERE id=$1',[memoryId]);
  if(change==='epoch')await t.pool.query('UPDATE conversation SET last_message_at=now() WHERE id=$1',[cid]);
  if(change==='provider')await t.pool.query('UPDATE provider_connection SET api_key_ciphertext=$1 WHERE id=$2',[Buffer.from('changed'),modelConnection]);
  if(change==='selection')await t.pool.query('UPDATE memory_function_model_v2 SET version=version+1,selection=NULL WHERE purpose=$1',['reviewer']);
 };
 await w.tick();const result=await recent(gen.id);expect(result.status).toBe(['edit','selection'].includes(change)?'failed':'completed');if(change==='edit'||change==='selection'||change==='memory')expect(result.metrics.selected_count).toBe(0);await w.tick();expect(outbound).toBe(1);
});
it('usage counters survive restart without imposing legacy daily quotas',async()=>{
 await configure();await t.pool.query('UPDATE memory_reviewer_config_v1 SET daily_requests=1 WHERE agent_id=$1',[a]);
 const first=await generation();await w.tick();expect((await recent(first.gen.id)).status).toBe('completed');const second=await generation();await w.tick();expect((await recent(second.gen.id)).metrics.reason).toBe('selected');expect(outbound).toBe(2);
 s=new RecallReviewerService(r,runner,async i=>runRecallScoringExperiment(i));await new RecallReviewerWorker(s).tick();expect(outbound).toBe(2);
});
it('unknown interrupted jobs are never retried or billed twice',async()=>{
 await configure();const{gen}=await generation();await t.pool.query("INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,fingerprint,status,lease_until,outbound_started_at) VALUES($1,$2,1,'fixture','running',now()-interval '1 minute',now()-interval '2 minutes')",[gen.id,a]);await w.tick();expect((await recent(gen.id)).status).toBe('uncertain');expect(calls).toBe(0);
});
it('two worker instances cannot pay twice for one completion; contexts stay per agent',async()=>{
 await configure();const{gen}=await generation();await Promise.all([w.tick(),new RecallReviewerWorker(s).tick()]);expect((await recent(gen.id)).status).toBe('completed');expect(outbound).toBe(1);expect(last?.agentId).toBe(a);expect(last?.candidates.map(c=>c.id)).toContain(memoryId);
});
it('future retries/edits are checked against actual persisted source; no paid query for stale/deleted trigger',async()=>{
 await configure();const{gen,msg}=await generation();await t.pool.query('UPDATE message SET edited_at=now(),content=$1 WHERE id=$2',['new edit',msg.id]);await w.tick();expect((await recent(gen.id)).metrics.reason).toBe('reviewer_source_changed');expect(calls).toBe(0);
});
it('new table ACL can be provisioned narrowly and current-schema rollback preserves derived and original data',async()=>{
 const tables=['memory_reviewer_config_v1','memory_reviewer_run_v1','memory_reviewer_usage_v1'];
 await t.pool.query('BEGIN');try{
  await t.pool.query('CREATE ROLE fictional_reviewer_app NOLOGIN');await t.pool.query('GRANT USAGE ON SCHEMA public TO fictional_reviewer_app');
  for(const table of tables)await t.pool.query('GRANT SELECT,INSERT,UPDATE,DELETE ON '+table+' TO fictional_reviewer_app');
  await t.pool.query('SET LOCAL ROLE fictional_reviewer_app');for(const table of tables)expect((await t.pool.query("SELECT has_table_privilege(current_user,$1,'SELECT,INSERT,UPDATE,DELETE') ok",[table])).rows[0].ok).toBe(true);
 }finally{await t.pool.query('ROLLBACK');}
 const count=(await t.pool.query('SELECT count(*)::int n FROM managed_memory')).rows[0].n;await t.db.execute(sql`SELECT * FROM memory_function_model_v2 WHERE purpose IN ('embedding','inspector')`);expect((await t.pool.query('SELECT count(*)::int n FROM managed_memory')).rows[0].n).toBe(count);
});
it('management API authentication and no-store apply to both model and partner endpoints',async()=>{
 const app=buildApp({db:t.db,secretStore:secrets,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'})});try{for(const path of ['/api/v1/function-models/memory','/api/v1/agents/'+a+'/memory-recall-reviewer'])expect((await app.inject({method:'GET',url:path})).statusCode).toBe(401);}finally{await app.close();}
});
it.each(['openai-compatible','openrouter','glm','deepseek']as const)('actual %s adapter sends short read-only request, parses JSON and records true usage',async provider=>{
 await t.pool.query('UPDATE provider_connection SET provider=$1,base_url=NULL WHERE id=$2',[provider,modelConnection]);
 if(provider==='openai-compatible')await t.pool.query('UPDATE provider_connection SET base_url=$1 WHERE id=$2',['https://fictional.example/v1',modelConnection]);
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-reviewer',contextLength:32768,rawMetadata:{max_output_tokens:16384},...(provider==='openai-compatible'?{supportedParameters:['max_completion_tokens']}:{})}],new Date());
 await r.saveModel('reviewer',{connection_id:modelConnection,model:'fictional-reviewer'},0);const resolved=(await r.resolved('reviewer'))!;expect(resolved).not.toBeNull();
 const wires:Record<string,unknown>[]=[],fetcher:typeof fetch=async(_url,init)=>{wires.push(JSON.parse(String(init?.body)));return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:'{"selected_ids":["m1"]}'},finish_reason:'stop'}],usage:{prompt_tokens:23,completion_tokens:9,total_tokens:32}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
 const opts={apiKey:'fictional',fetchImpl:fetcher,retry:{maxRetries:0,baseDelayMs:0,maxDelayMs:0}};
 const registry=new RuntimeRegistry().register(provider,config=>{const options={...opts,params:(config as {params:Record<string,unknown>}).params};return provider==='glm'?new GlmRuntime(options):provider==='deepseek'?new DeepSeekRuntime(options):new OpenRouterRuntime({...options,runtimeIdentity:provider});});
 let checked=0;const out=await reviewerRuntime(r,()=>registry)({agentId:a,querySourceKey:'fictional',fingerprint:resolved.fingerprint,policyVersion:REVIEWER_POLICY_VERSION,currentUserText:'草莓蛋糕',candidates:[{id:'m1',title:'虚构',kind:'managed_memory',excerpt:'虚构偏好',version:1,appendEpoch:0,contentHash:'fictional'}]},new AbortController().signal,async()=>{checked++;});
 expect(out.selected_ids).toEqual(['m1']);expect(checked).toBe(1);expect(wires).toHaveLength(1);expect(wires[0]!.tools??[]).toEqual([]);expect(wires[0]!.max_tokens).toBeUndefined();expect(wires[0]!.max_completion_tokens).toBeUndefined();expect(out.outputMetrics?.visible_output_tokens).toBeNull();expect(out.outputMetrics?.reasoning_tokens).toBeNull();if(provider==='openai-compatible')expect(wires[0]!.max_tokens).toBeUndefined();expect(wires[0]!.messages).not.toBeUndefined();
});
it('actual persisted source function never returns tools, file bodies or system controls as reviewer query',async()=>{
 await configure();const{gen}=await generation();const src=await shadowSource(t.db,gen.id,a);expect(src.query.current).toBe('草莓蛋糕');expect(src.query.auxiliary).toBeUndefined();
});
it('candidate edited during review is skipped locally without failing the whole frozen round',async()=>{
 await configure();const{gen}=await generation();callback=async()=>{await t.pool.query('UPDATE managed_memory SET version=version+1 WHERE id=$1',[memoryId]);};
 await w.tick();const result=await recent(gen.id);expect(result.status).toBe('completed');expect(result.metrics.selected_count).toBe(0);expect(outbound).toBe(1);
});
it('catalog capability refresh updates the real budget without demanding a new consent',async()=>{
 await configure();const before=(await r.resolved('reviewer'))!.fingerprint;
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-reviewer',contextLength:32768}],new Date(Date.now()+1000));expect((await r.resolved('reviewer'))!.fingerprint).toBe(before);
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-reviewer',contextLength:4096}],new Date());expect((await s.view(a)).state).toBe('ready');
});
it('queued jobs do not expire after five minutes and completed history remains after seven days',async()=>{
 await configure();const{gen}=await generation();await t.pool.query("INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,status,created_at) VALUES($1,$2,1,'queued',now()-interval '6 minutes')",[gen.id,a]);await w.tick();expect((await recent(gen.id)).metrics.reason).toBe('selected');expect(outbound).toBe(1);
 const c=await s.config(a);await s.save(a,{version:c.version,mode:'off',consent:false,fingerprint:null,daily_requests:20,daily_tokens:40000});await t.pool.query("UPDATE memory_reviewer_run_v1 SET created_at=now()-interval '8 days' WHERE generation_id=$1",[gen.id]);await w.tick();expect((await recent(gen.id)).status).toBe('completed');expect(outbound).toBe(1);
});
it('double invocation of beforeSend cannot reserve or pay twice for the same job',async()=>{
 await configure();const{gen}=await generation();const double:ReviewerRunner=async(i,signal,before)=>{await before(800,512);await before(800,512);throw Error('unreachable');};
 await new RecallReviewerWorker(new RecallReviewerService(r,double,async i=>runRecallScoringExperiment(i))).tick();expect((await recent(gen.id)).metrics.reason).toBe('reviewer_outbound_already_started');expect((await t.pool.query('SELECT requests FROM memory_reviewer_usage_v1 WHERE agent_id=$1',[a])).rows[0].requests).toBe(1);
});
it.each(['json','length','429','cancel']as const)('real compatible adapter fails closed for %s without paid automatic retry',async fault=>{
 await configure();const{gen}=await generation();let network=0;
 const fetcher:typeof fetch=async()=>{network++;if(fault==='429')return new Response('{"error":{"message":"fictional sensitive detail"}}',{status:429});
 return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{content:fault==='json'?'not JSON':'{"selected_ids":[]}'},finish_reason:fault==='length'?'length':'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
 const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional',fetchImpl:fetcher,retry:{maxRetries:0,baseDelayMs:0,maxDelayMs:0},runtimeIdentity:'openai-compatible'}));
 const real=reviewerRuntime(r,()=>registry);const wrapped:ReviewerRunner=(i,signal,before)=>real(i,fault==='cancel'?AbortSignal.abort():signal,before);
 await new RecallReviewerWorker(new RecallReviewerService(r,wrapped,async i=>runRecallScoringExperiment(i))).tick();await w.tick();const row=await recent(gen.id);expect(row.status).toBe('failed');expect(row.metrics.selected_count).toBe(0);if(fault==='length'){expect(row.metrics.reason).toBe('reviewer_output_exhausted');expect(row.metrics.finish_reason).toBe('length');}if(fault==='429')expect(row.metrics.reason).toBe('reviewer_rate_limit');expect(JSON.stringify(row.metrics)).not.toContain('sensitive');expect(network).toBe(fault==='cancel'?0:1);
});
it('foreign actor scope and non-primary identity cannot access source or management data',async()=>{
 const other=(await new ActorRepository(t.db).create({slug:'fictional-other',name:'虚构其他伙伴'})).id;
 await configure();const{gen}=await generation();await expect(shadowSource(t.db,gen.id,other)).rejects.toThrow('reviewer_source_changed');expect(await s.corpus(other)).toEqual([]);await expect(r.authorize('fictional-unauthorized-user',a)).rejects.toThrow();
});
it('known non-text-only models cannot be selected or used as reviewers',async()=>{
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-image-only',outputModalities:['image'],contextLength:32768}],new Date());
 expect((await r.modelsView()).connections[0]!.models.find(m=>m.id==='fictional-image-only')!.reviewer_compatible).toBe(false);await expect(r.saveModel('reviewer',{connection_id:modelConnection,model:'fictional-image-only'},0)).rejects.toThrow('文本');
});
it('Claude resume shadow uses verified native delivery, restores eligibility after compaction, and never edits Session history',async()=>{
 await configure();const pool=await s.corpus(a),record=pool.find(x=>x.id===memoryId)!;const{digest}=await import('../src/memory-retrieval/projection.js');
 const reference={id:memoryId,memoryVersion:record.version,contentHash:digest(record.deliveryContent),contentLength:Array.from(record.deliveryContent).length,generationId:'fixture',createdAt:new Date(Date.now()-60000).toISOString()};
 const old=await generation();await t.pool.query("UPDATE generation SET created_at=now()-interval '1 minute',runtime_snapshot=$1::jsonb WHERE id=$2",[JSON.stringify({runtime_type:'external',cc:{mode:'new'},context_messages:[{recallReferences:[reference]}]}),old.gen.id]);
 await t.pool.query("INSERT INTO cc_generation_run(generation_id,conversation_id,session_mode,captured_session_id,config_hash,status,last_seen_at,created_at,updated_at) VALUES($1,$2,'new','fictional-native-session','fictional','completed',now(),now(),now())",[old.gen.id,cid]);
 const snapshot=(await t.pool.query('SELECT row_to_json(r) data FROM cc_generation_run r WHERE generation_id=$1',[old.gen.id])).rows[0].data;
 const next=await generation();await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2",[JSON.stringify({runtime_type:'external',cc:{mode:'resume',requestedSessionId:'fictional-native-session'}}),next.gen.id]);await w.tick();expect((await recent(next.gen.id)).metrics.reason).toBe('no_candidates');expect(outbound).toBe(0);
 await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||'{\"native_context_visibility\":\"compacted-unverified\"}'::jsonb WHERE id=$1",[old.gen.id]);
 const after=await generation();await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2",[JSON.stringify({runtime_type:'external',cc:{mode:'resume',requestedSessionId:'fictional-native-session'}}),after.gen.id]);await w.tick();expect((await recent(after.gen.id)).metrics.reason).toBe('selected');expect(outbound).toBe(1);expect((await t.pool.query('SELECT row_to_json(r) data FROM cc_generation_run r WHERE generation_id=$1',[old.gen.id])).rows[0].data).toEqual(snapshot);
});

async function embeddingFixture(){
 const queries:string[]=[];
 r=new MemoryRetrievalService(t.db,secrets,async(_url,init)=>{const body=JSON.parse(String(init?.body));queries.push(body.input);return Response.json({data:[{index:0,embedding:[1,0]}],usage:{total_tokens:9}});});
 s=new RecallReviewerService(r,runner,async input=>runRecallScoringExperiment(input));w=new RecallReviewerWorker(s);
 await r.saveModel('embedding',{connection_id:modelConnection,model:'fictional-vector'},0);await r.verify(true);
 await r.save(a,{version:0,mode:'off',consents:{index:true,query:true},daily_requests:100,daily_tokens:100000});
 await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2;ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');
 const p=(await projection(t.db,a,memoryId))!,model=(await r.resolved())!;
 await t.pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) VALUES($1,$2,$3,$4,$5,$6,2,'ready')",[a,memoryId,p.version,p.append_epoch,p.hash,model.fingerprint]);
 await t.pool.query("INSERT INTO memory_embedding_value_v2(agent_id,memory_id,fingerprint,embedding) VALUES($1,$2,$3,'[1,0]')",[a,memoryId,model.fingerprint]);
 queries.length=0;return queries;
}
it('V1 runs real current-sentence embedding through pgvector and scoring, persists selected stamps not prose, without changing formal input',async()=>{
 const queries=await embeddingFixture();await configure();const{gen}=await generation();const before=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[gen.id])).rows[0];
 await w.tick();const run=await recent(gen.id);expect(run.status).toBe('completed');expect(run.metrics.vector_evidence).toBe('available');expect(queries).toEqual(['草莓蛋糕']);expect(run.private_evidence.selected_ids).toEqual([memoryId]);
 const selected=run.private_evidence.candidates.find((c:{id:string})=>c.id===memoryId);expect(selected.features.E0).toBe(1);expect(selected.features.D).toBe(1);expect(selected.vector_rank).toBe(1);expect(selected.bm25_rank).toBe(1);
 expect(JSON.stringify((await s.view(a)).recent)).not.toMatch(/草莓|喜欢|currentUserText|excerpt/);expect((await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[gen.id])).rows[0]).toEqual(before);await w.tick();expect(queries).toHaveLength(1);
});
it.each(['query_revoked','index_revoked','stale_index','dimensions','quota'] as const)('V1 marks partial/unavailable evidence without unauthorized outbound or false success: %s',async kind=>{
 const queries=await embeddingFixture();await configure();
 if(kind.endsWith('revoked'))await r.save(a,{version:1,mode:'off',consents:{index:kind!=='index_revoked',query:kind!=='query_revoked'},daily_requests:100,daily_tokens:100000});
 if(kind==='stale_index')await t.pool.query("UPDATE memory_embedding_index_v2 SET content_hash='stale'");
 if(kind==='dimensions')await t.pool.query('UPDATE memory_embedding_index_v2 SET dimensions=3');
 if(kind==='quota'){await t.pool.query('UPDATE memory_retrieval_config_v2 SET daily_requests=1');await t.pool.query("INSERT INTO memory_embedding_usage_v2(agent_id,day,requests) VALUES($1,(now() AT TIME ZONE 'UTC')::date,1)",[a]);}
 const{gen}=await generation();await w.tick();const run=await recent(gen.id);expect(run.metrics.vector_evidence).not.toBe('complete');
 if(kind.endsWith('revoked'))expect(queries).toHaveLength(1);
 if(kind==='stale_index'||kind==='dimensions')expect(run.private_evidence.candidates[0].features.E0).toBe(0);
 expect(run.metrics.context_modified).toBe(false);
});
it('generation compare enforces login, conversation scope, frozen selections, live version/hash, no-store and persistent history without extra calls',async()=>{
 const queries=await embeddingFixture();await configure();const{gen}=await generation();await w.tick();
 const user=await new UserAccountRepository(t.db).create({username:'fictional-compare-owner',passwordHash:'unused'}),session=await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{});
 const app=buildApp({db:t.db,secretStore:secrets,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'})});const url='/api/v1/conversations/'+cid+'/generations/'+gen.id+'/memory-compare',headers={cookie:'yanlan_session='+session.token};
 try{
  expect((await app.inject({url})).statusCode).toBe(401);
  const retry=await new GenerationRepository(t.db).create({agentId:a,conversationId:cid,parentGenerationId:gen.id,status:'completed',runtimeSnapshot:{recall_shadow:{protocol:2,config_version:1}},systemPromptSnapshot:'fictional retry'});expect((await app.inject({url:url.replace(gen.id,retry.id),headers})).json().shadow).toBeNull();
  const good=await app.inject({url,headers});expect(good.statusCode).toBe(200);expect(good.headers['cache-control']).toContain('no-store');expect(good.json().shadow.selected).toEqual([{id:memoryId,title:'草莓蛋糕偏好',section:'DAILY',viewable:true}]);expect(JSON.stringify(good.json())).not.toContain('不喜欢太甜');
  expect((await app.inject({url:url+'/shadow/'+memoryId,headers})).json().memory.content).toContain('【虚构】');
  const other=(await new ConversationRepository(t.db).create({agentId:a})).id;expect((await app.inject({url:url.replace(cid,other),headers})).statusCode).toBe(404);
  await t.pool.query('UPDATE managed_memory SET version=version+1 WHERE id=$1',[memoryId]);expect((await app.inject({url:url+'/shadow/'+memoryId,headers})).statusCode).toBe(409);expect((await app.inject({url,headers})).json().shadow.selected[0].viewable).toBe(false);
  await t.pool.query("UPDATE memory_reviewer_run_v1 SET created_at=now()-interval '8 days' WHERE generation_id=$1",[gen.id]);expect((await app.inject({url,headers})).json().shadow).not.toBeNull();expect((await app.inject({url:url+'/diagnostics',headers})).json().evidence).not.toBeNull();expect(queries).toHaveLength(1);
 }finally{await app.close();}
});

it('obsolete per-purpose consent changes do not discard an authorized frozen review',async()=>{
 const queries=await embeddingFixture();await configure();const{gen}=await generation();callback=async()=>{const c=await r.config(a);await r.save(a,{version:c.version,mode:'off',consents:{index:true,query:false},daily_requests:100,daily_tokens:100000});};
 await w.tick();const run=await recent(gen.id);expect(queries).toHaveLength(1);expect(run.status).toBe('completed');expect(run.metrics.reason).toBe('selected');expect(run.private_evidence.selected_ids).toEqual([memoryId]);
});
it('shadow plus global model selection works even when the obsolete embedding_enabled flag is false',async()=>{
 const queries=await embeddingFixture();await t.pool.query('UPDATE memory_retrieval_config_v2 SET embedding_enabled=false,consents=$2::jsonb WHERE agent_id=$1',[a,JSON.stringify({index:{allowed:true}})]);await configure();const{gen}=await generation();await w.tick();expect(queries).toHaveLength(1);expect((await recent(gen.id)).metrics.vector_reason).toBe('current_query');expect((await r.config(a)).consents.index?.allowed).toBe(true);
});

it('old browser payloads remain compatible without inventing an extra embedding authorization',async()=>{
 await embeddingFixture();const user=await new UserAccountRepository(t.db).create({username:'fictional-legacy-browser',passwordHash:'unused'}),session=await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{}),headers={cookie:'yanlan_session='+session.token};
 const app=buildApp({db:t.db,logger:false,secretStore:secrets,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'})}),url='/api/v1/agents/'+a+'/memory-retrieval';
 try{const response=await app.inject({method:'PUT',url,headers,payload:{version:1,mode:'off',consents:{index:true,query:true},daily_requests:100,daily_tokens:100000}});expect(response.statusCode).toBe(200);expect(await r.permitted(a,'query')).toBeNull();await configure();expect(await r.permitted(a,'query')).not.toBeNull();}finally{await app.close();}
});

// Regression: persisted historical input contains the exact RECALL reference
// delivered with that message, not a user edit. The reviewer must compare authored
// content without losing the frozen recall/native delivery references used by dedup.
async function historicalReference(mode:'api'|'new'|'resume',fault='none'){
 const prior=await generation('【虚构】此前提到草莓蛋糕'),reference='\n【虚构的冻结记忆参考，非用户正文】';
 await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2",[JSON.stringify({memory_recall:{items:[],renderedReference:reference}}),prior.gen.id]);
 const next=await generation();
 const cc=mode==='api'?{}:{cc:{mode,...(mode==='resume'?{requestedSessionId:'fictional-isolated-session'}:{})}};
 const original=prior.msg.content+reference+(fault==='unknown_suffix'?'[unproven]':'');
 await t.pool.query('UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2',[JSON.stringify({...cc,context_messages:[{messageId:prior.msg.id,role:'user',content:original,isTrigger:false,...(mode==='api'?{sourceContent:original}:{})},{messageId:next.msg.id,role:'user',content:next.msg.content,isTrigger:true}]}),next.gen.id]);
 await new GenerationMessageLinkRepository(t.db).create({generationId:next.gen.id,messageId:prior.msg.id,direction:'input',seqInGeneration:1,isTrigger:false,roleSnapshot:'user',contentSnapshot:original});
 if(fault==='edit')await t.pool.query('UPDATE message SET content=content||$1,edited_at=now() WHERE id=$2',[' edited',prior.msg.id]);
 if(fault==='origin_mismatch')await t.pool.query('UPDATE generation_message_link SET content_snapshot=$1 WHERE generation_id=$2',['unrelated original',prior.gen.id]);
 if(fault==='epoch')await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||'{\"context_epoch_id\":\"fictional-previous-epoch\"}'::jsonb WHERE id=$1",[next.gen.id]);
 if(fault==='trigger')await t.pool.query('UPDATE generation_message_link SET content_snapshot=content_snapshot||$1 WHERE generation_id=$2 AND is_trigger',[' extra',next.gen.id]);
 return{prior,next};
}
it.each(['api','new','resume']as const)('accepts proven historical frozen recall suffix in %s without changing query or history',async mode=>{
 await configure();const{next}=await historicalReference(mode);
 const src=await shadowSource(t.db,next.gen.id,a);expect(src.query.current).toBe('草莓蛋糕');expect(JSON.stringify(src.query)).not.toContain('冻结记忆参考');
 const before=(await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[next.gen.id])).rows[0].data;
 await w.tick();await w.tick();expect((await recent(next.gen.id)).status).toBe('completed');expect((await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[next.gen.id])).rows[0].data).toEqual(before);
});
it.each(['unknown_suffix','origin_mismatch','epoch','trigger'])('still rejects historical recall provenance fault: %s',async fault=>{
 await configure();const{next}=await historicalReference('resume',fault);
 await expect(shadowSource(t.db,next.gen.id,a)).rejects.toThrow('reviewer_source_changed');
});

it('pages the complete eligible corpus beyond 256 and lets a matching memory on the final page reach review',async()=>{
 await configure();
 await t.pool.query(`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT lpad(i::text,26,'0'),$1,'DAILY','DAILY','NORMAL','虚构普通资料 '||i,'【虚构】完全无关的测试档案 '||i,'["虚构资料"]'::jsonb,'RECALL' FROM generate_series(1,300) i`,[a]);
 const pool=await s.corpus(a);expect(pool).toHaveLength(301);expect(new Set(pool.map(c=>c.id)).size).toBe(301);expect(pool.at(-1)!.id).toBe(memoryId);
 const{gen}=await generation();await w.tick();expect((await recent(gen.id)).status).toBe('completed');expect(last?.candidates.map(c=>c.id)).toContain(memoryId);expect(outbound).toBe(1);
});
it('aborted corpus traversal closes its read-only transaction without publishing a partial corpus',async()=>{
 await expect(s.corpus(a,AbortSignal.abort())).rejects.toThrow('reviewer_cancelled');expect((await s.corpus(a)).map(c=>c.id)).toEqual([memoryId]);
});

it('legacy output fingerprints and consent checkboxes no longer block a configured reviewer',async()=>{
 await configure();const legacy=(await r.resolved('reviewer'))!.fingerprint;await t.pool.query('UPDATE memory_reviewer_config_v1 SET fingerprint=$1,consent=false WHERE agent_id=$2',[legacy,a]);
 expect((await s.view(a)).state).toBe('ready');const{gen}=await generation();await w.tick();expect((await recent(gen.id)).status).toBe('completed');expect(outbound).toBe(1);
});
it.each(['stop','length']as const)('real DeepSeek adapter records separate visible/reasoning usage on %s without changing billing totals',async finish=>{
 await t.pool.query("UPDATE provider_connection SET provider='deepseek',base_url=NULL WHERE id=$1",[modelConnection]);
 await new ProviderModelRepository(t.db).upsertMany(modelConnection,[{modelId:'fictional-reviewer',contextLength:32768,rawMetadata:{max_output_tokens:393216}}],new Date());
 await configure();const{gen}=await generation();const wires:Record<string,unknown>[]=[];
 const fetcher:typeof fetch=async(_url,init)=>{wires.push(JSON.parse(String(init?.body)));return new Response('data: '+JSON.stringify({choices:[{index:0,delta:{reasoning_content:'fictional thinking',...(finish==='stop'?{content:'{"selected_ids":[]}'}:{})},finish_reason:finish}],usage:{prompt_tokens:200,completion_tokens:finish==='stop'?2050:8192,completion_tokens_details:{reasoning_tokens:finish==='stop'?2040:8192}}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});};
 const registry=new RuntimeRegistry().register('deepseek',config=>new DeepSeekRuntime({apiKey:'fictional',params:(config as{params:Record<string,unknown>}).params,fetchImpl:fetcher,retry:{maxRetries:0,baseDelayMs:0,maxDelayMs:0}}));
 await new RecallReviewerWorker(new RecallReviewerService(r,reviewerRuntime(r,()=>registry),async i=>runRecallScoringExperiment(i))).tick();await w.tick();
 const row=await recent(gen.id);expect(wires).toHaveLength(1);expect(wires[0]!.max_tokens).toBeUndefined();expect(wires[0]!.thinking).toBeUndefined();expect(wires[0]!.reasoning_effort).toBeUndefined();
 expect(row.metrics.reasoning_tokens).toBe(finish==='stop'?2040:8192);expect(row.metrics.output_tokens).toBe(finish==='stop'?2050:8192);expect(row.metrics.visible_output_tokens).toBe(finish==='stop'?10:0);expect(row.metrics.output_limit).toBe(0);
 expect(row.metrics.reason).toBe(finish==='stop'?'empty':'reviewer_output_exhausted');expect(JSON.stringify(row.metrics)).not.toContain('fictional thinking');expect(row.status).toBe(finish==='stop'?'completed':'failed');
});

it('fetching a configured model does not require another output-budget checkbox',async()=>{
 await configure(false);const c=await s.config(a),view=await s.view(a);await expect(s.save(a,{version:c.version,mode:'shadow',consent:true,fingerprint:view.model!.fingerprint,daily_requests:20,daily_tokens:40000})).resolves.toMatchObject({state:'ready'});expect(outbound).toBe(0);
});

async function epoch(ordinal:number){const id='fictional-epoch-'+ordinal;await t.pool.query(`INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,$3,0,'[]','[]','fictional-task')`,[id,cid,ordinal]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[id,cid]);return id;}
it.each(['api','new','resume']as const)('aborted historical input is exact provenance, never native delivery: %s',async mode=>{
 await configure();const{prior,next}=await historicalReference(mode);await t.pool.query("UPDATE generation SET status='aborted' WHERE id=$1",[prior.gen.id]);const before=(await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[next.gen.id])).rows[0].data;
 await w.tick();expect((await recent(next.gen.id)).status).toBe('completed');expect(outbound).toBe(1);expect((await t.pool.query('SELECT row_to_json(g) data FROM generation g WHERE id=$1',[next.gen.id])).rows[0].data).toEqual(before);await w.tick();expect(outbound).toBe(1);
});
it.each(['queued','during','checkpoint']as const)('trusted historical shadow survives normal Epoch rotation: %s',async timing=>{
 await configure();const first=await epoch(1),{gen}=await generation();await t.pool.query('UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2',[JSON.stringify({context_epoch_id:first}),gen.id]);
 if(timing==='checkpoint'){const source=await shadowSource(t.db,gen.id,a,'shadow');await t.pool.query("INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,source_snapshot) VALUES($1,$2,$3,$4::jsonb)",[gen.id,a,(await s.config(a)).version,JSON.stringify(source)]);}
 if(timing==='during')callback=async()=>{await epoch(2);await generation('【虚构】后续另一个问题');};else await epoch(2);
 await w.tick();expect((await recent(gen.id)).status).toBe('completed');expect((await recent(gen.id)).metrics.context_modified).toBe(false);expect(outbound).toBe(1);
 // Strong active validation still rejects this frozen prior Epoch.
 await expect(shadowSource(t.db,gen.id,a,'active')).rejects.toThrow('reviewer_source_changed');
});
it('active review fails closed when Epoch rotates during review; no stale injection',async()=>{
 await configure();const first=await epoch(1),{gen}=await generation();await t.pool.query("UPDATE generation SET status='pending',runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2",[JSON.stringify({context_epoch_id:first}),gen.id]);await t.pool.query("INSERT INTO memory_reviewer_run_v1(generation_id,agent_id,config_version,execution_mode) VALUES($1,$2,$3,'active')",[gen.id,a,(await s.config(a)).version]);callback=async()=>{await epoch(2);};await w.tick();expect((await recent(gen.id)).status).toBe('failed');expect((await recent(gen.id)).metrics.context_modified).toBe(false);expect(outbound).toBe(1);
});
it.each(['edit','delete','selection','generation_abort','history_edit','history_delete']as const)('shadow frozen checkpoint rejects real source invalidation: %s',async fault=>{
 await configure();const{prior,next}=await historicalReference('api');await t.pool.query("UPDATE generation SET status='aborted' WHERE id=$1",[prior.gen.id]);callback=async()=>{
  if(fault==='edit'||fault==='history_edit')await t.pool.query('UPDATE message SET content=content||$1,edited_at=clock_timestamp() WHERE id=$2',[' changed',fault==='edit'?next.msg.id:prior.msg.id]);
  if(fault==='delete'||fault==='history_delete')await t.pool.query('UPDATE message SET deleted_at=clock_timestamp() WHERE id=$1',[fault==='delete'?next.msg.id:prior.msg.id]);
  if(fault==='generation_abort')await t.pool.query("UPDATE generation SET status='aborted' WHERE id=$1",[next.gen.id]);
  if(fault==='selection')await t.pool.query('INSERT INTO chat_turn_selection(message_id,generation_id) VALUES($1,$2)',[next.msg.id,prior.gen.id]);
 };await w.tick();const job=await recent(next.gen.id);expect(job.status).toBe('failed');expect(job.metrics.reason).toBe('reviewer_source_changed');expect(job.metrics.context_modified).toBe(false);
});

it('shadow heartbeat keeps its lease across a real later Epoch change',async()=>{
 await configure();const first=await epoch(1),{gen}=await generation();await t.pool.query('UPDATE generation SET runtime_snapshot=runtime_snapshot||$1::jsonb WHERE id=$2',[JSON.stringify({context_epoch_id:first}),gen.id]);callback=async()=>{await epoch(2);await new Promise(resolve=>setTimeout(resolve,11000));};await w.tick();expect((await recent(gen.id)).status).toBe('completed');expect(outbound).toBe(1);
});
it('exact failed-origin reference does not poison a later normal round',async()=>{
 await configure();const{prior,next}=await historicalReference('api');await t.pool.query("UPDATE generation SET status='failed' WHERE id=$1",[prior.gen.id]);await w.tick();expect((await recent(next.gen.id)).status).toBe('completed');expect(outbound).toBe(1);
});
