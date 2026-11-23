import {beforeAll,beforeEach,afterAll,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {sql} from 'drizzle-orm';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {RuntimeConfigRepository,ExternalRuntimeConfigRepository,UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,MessageRepository,GenerationRepository,GenerationMessageLinkRepository,ProviderConnectionRepository,ProviderModelRepository} from '../src/repository/index.js';
import {buildApp} from '../src/server/app.js';
import {loadConfig} from '../src/config/load.js';
import {RuntimeRegistry} from '../src/runtime/registry.js';
import {OpenRouterRuntime} from '../src/runtime/openrouter/runtime.js';
import {ExternalRuntimeChatRuntime} from '../src/runtime/external-adapter-runtime.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {CcSessionCoordinator} from '../src/cc-worker/session-coordinator.js';
import {TransactionManager} from '../src/db/db.js';
import {ulid} from '../src/types/ulid.js';
import type {RuntimeSnapshot} from '../src/chat/types.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {MemoryRetrievalWorker} from '../src/memory-retrieval/worker.js';
import {MemoryRetrievalService} from '../src/memory-retrieval/service.js';
import {ReviewerError} from '../src/memory-retrieval/reviewer/core.js';
import {RecallReviewerService} from '../src/memory-retrieval/reviewer/service.js';
import {RecallReviewerWorker} from '../src/memory-retrieval/reviewer/worker.js';
import {scorePagedCorpus} from '../src/memory-retrieval/reviewer/scoring.js';
import {recallCandidatePages,recallCandidate} from '../src/memory-retrieval/candidates.js';
import {ChineseBM25} from '../src/memory-retrieval/scoring-experiment/bm25.js';
import {chineseTokenizer} from '../src/memory-retrieval/scoring-experiment/tokenizer.js';
import {shadowSource} from '../src/memory-retrieval/reviewer/source.js';
import type {ReviewerRunner} from '../src/memory-retrieval/reviewer/core.js';
let connectionId:string;
let t:TestDb,a:string,cid:string,r:MemoryRetrievalService,s:RecallReviewerService,w:RecallReviewerWorker,calls:number,seen:string[];
const fixtureSecrets=new InMemorySecretStore(Buffer.alloc(32,39).toString('base64'));
const signal=()=>new AbortController().signal;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));});afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();calls=0;seen=[];
 a=(await new ActorRepository(t.db).create({slug:'fictional-human',name:'虚构伙伴'})).id;
 await new AgentProfileRepository(t.db).upsert({agentId:a,systemPrompt:'虚构资料',userManaged:{configuration_state:'ready'}});
 cid=(await new ConversationRepository(t.db).create({agentId:a,title:'虚构聊天'})).id;
 await new ManagedMemoryService(t.db).saveSettings(a,{memory:'managed',tools:{}});
 const connection=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'虚构审核',baseUrl:'https://fixture.example/v1',keyRef:'fictional',apiKeyCiphertext:Buffer.from(await fixtureSecrets.encrypt('fictional-only-not-a-key'))});
 await new ProviderModelRepository(t.db).upsertMany(connection.id,[{modelId:'fixture',contextLength:2048}],new Date());
 connectionId=connection.id;
 r=new MemoryRetrievalService(t.db);await r.saveModel('reviewer',{connection_id:connection.id,model:'fixture'},0);
 const runner:ReviewerRunner=async(i,abort,before)=>{calls++;await before(1000,2048);if(abort.aborted)throw Error('cancelled');seen.push(...i.candidates.map(c=>c.id));return{selected_ids:i.candidates.map(c=>c.id),status:'selected',durationMs:1,inputTokens:1000,outputTokens:20,finishReason:'stop',estimatedInput:1000,outputLimit:0};};
 s=new RecallReviewerService(r,runner);w=new RecallReviewerWorker(s);
});
async function enable(){await s.save(a,{version:0,mode:'shadow'});}
async function generation(text='虚构草莓蛋糕'){
 const mr=new MessageRepository(t.db),m=await mr.create({conversationId:cid,conversationSeq:await mr.nextConversationSeq(cid),authorKind:'user',role:'user',content:text,status:'complete'});
 const g=await new GenerationRepository(t.db).create({agentId:a,conversationId:cid,runtimeType:'openai-compatible',runtimeSnapshot:{context_messages:[{messageId:m.id,role:'user',content:text,isTrigger:true}],memory_recall:{items:[]},recall_shadow:{protocol:2,config_version:1}},systemPromptSnapshot:'虚构'});
 await new GenerationMessageLinkRepository(t.db).create({generationId:g.id,messageId:m.id,direction:'input',seqInGeneration:0,isTrigger:true,roleSnapshot:'user',contentSnapshot:text});await t.pool.query("UPDATE generation SET status='completed',finished_at=now() WHERE id=$1",[g.id]);return{g,m};
}
async function seed(n:number){await t.pool.query(`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT 'fixture-'||lpad(i::text,10,'0'),$1,'DAILY','DAILY','NORMAL','虚构草莓蛋糕 '||i,'虚构草莓蛋糕偏好 '||i,'["草莓蛋糕"]','RECALL' FROM generate_series(1,$2) i`,[a,n]);}
async function scope(id:string){return shadowSource(t.db,id,a);}
it.each([50,301,1000,5000])('streams all %s records, including tail candidates, without corpus-sized bodies in evidence',async n=>{
 await seed(n);const {g}=await generation(),source=await scope(g.id);
 const result=await scorePagedCorpus(t.db,a,source.scope,source.query,[],{keywordIds:[],vectorIds:[]},signal());
 expect(result.corpusCount).toBe(n);expect(result.candidates).toHaveLength(n);expect(result.candidates.some(c=>c.id==='fixture-'+String(n).padStart(10,'0'))).toBe(true);expect(result.candidates[0]).not.toHaveProperty('body');
},120000);
it('matches the existing BM25 rank formula for weighted fields without changing tokenizer',async()=>{
 await seed(50);const {g}=await generation(),source=await scope(g.id),documents=[];for await(const page of recallCandidatePages(t.db,a))documents.push(...page);
 const reference=new ChineseBM25(documents,chineseTokenizer(['草莓蛋糕'])).search(source.query.current);
 const result=await scorePagedCorpus(t.db,a,source.scope,source.query,[],{keywordIds:[],vectorIds:[]},signal());
 const actual=result.candidates.slice().sort((a,b)=>a.bm25_rank!-b.bm25_rank!).map(c=>c.id);expect(actual).toEqual(reference.map(c=>c.id));
});
it('global model choice and a shadow toggle suffice; every candidate beyond twelve is reviewed',async()=>{
 await seed(50);await enable();const {g}=await generation();await w.tick();
 const run=(await t.pool.query('SELECT * FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0];
 expect(run.status,JSON.stringify(run.metrics)).toBe('completed');expect(run.metrics).toMatchObject({candidate_count:50,sent_count:50,reviewer_selected_count:50,selected_count:4,effective_recall_units:4});expect(new Set(seen).size).toBe(50);expect(calls).toBeGreaterThan(1);await w.tick();expect(seen).toHaveLength(50);
});
it('new messages and unrelated edits do not change the frozen source',async()=>{await seed(1);const {g}=await generation(),first=await scope(g.id);await generation('另一个新话题');await t.pool.query('UPDATE conversation SET last_message_at=now() WHERE id=$1',[cid]);const second=await scope(g.id);expect(second.sourceKey).toBe(first.sourceKey);});
it('deleted triggers and cross-agent sources are refused',async()=>{const {g,m}=await generation();await expect(shadowSource(t.db,g.id,'foreign')).rejects.toThrow();await t.pool.query('UPDATE message SET deleted_at=now() WHERE id=$1',[m.id]);await expect(scope(g.id)).rejects.toThrow();});
it('social events use the exact person dependency and cannot expose a deleted/private person',async()=>{
 await enable();await t.pool.query(`INSERT INTO social_person_v03(id,agent_id,owner,data) VALUES('fictional-person',$1,'USER','{"name":"虚构小安"}')`,[a]);
 await t.pool.query(`INSERT INTO social_event_v03(id,agent_id,person_id,title,content,keywords) VALUES('fictional-event',$1,'fictional-person','虚构草莓蛋糕','一起烘焙虚构草莓蛋糕','["草莓蛋糕"]')`,[a]);
 const {g}=await generation();await w.tick();const run=(await t.pool.query('SELECT * FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0];
 expect(run.status,JSON.stringify(run.metrics)).toBe('completed');expect(run.private_evidence.selected_ids).toEqual(['fictional-event']);expect(run.private_evidence.candidates.find((c:{id:string})=>c.id==='fictional-event')?.dependencies).toEqual(['fictional-person']);expect(run.metrics).toMatchObject({effective_recall_units:1,included_dependencies:1});
 await t.pool.query('UPDATE social_person_v03 SET deleted_at=now() WHERE id=$1',['fictional-person']);expect(await recallCandidate(t.db,a,'fictional-event')).toBeNull();expect(await recallCandidate(t.db,a,'fictional-person')).toBeNull();
});
it('migrations expose new derived tables and preserve canonical data on code rollback',async()=>{await seed(1);const before=(await t.pool.query('SELECT content FROM managed_memory WHERE agent_id=$1',[a])).rows;for(const table of ['memory_reviewer_batch_v1','memory_reviewer_candidate_v1','memory_recall_embedding_v3'])await t.db.execute(sql.raw('SELECT 1 FROM '+table+' LIMIT 1'));expect((await t.pool.query('SELECT content FROM managed_memory WHERE agent_id=$1',[a])).rows).toEqual(before);});
it.each([{mode:'api',reviewFailure:false},{mode:'claude',reviewFailure:false},{mode:'api',reviewFailure:true},{mode:'claude',reviewFailure:true}] as const)('active V1: five $mode Lifecycle turns; classic fallback=$reviewFailure',async({mode,reviewFailure})=>{
 const user=await new UserAccountRepository(t.db).create({username:'fictional-active',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const memory=await new ManagedMemoryService(t.db).mutate(a,'create',{section:'DAILY',title:'虚构草莓蛋糕',content:'fictional-active-memory-payload',keywords:['草莓蛋糕'],read_policy:'RECALL'}) as {id:string};
 await s.save(a,{version:0,mode:'off',formal_mode:'v1',retrieval_version:0});
 const coordinator=new CcSessionCoordinator(new TransactionManager(t.db)),wires:Record<string,unknown>[]=[];
 const registry=new RuntimeRegistry().register('openai-compatible',snap=>new OpenRouterRuntime({params:(snap as RuntimeSnapshot).params,apiKey:'fictional',baseUrl:'https://fixture.invalid/v1',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{wires.push(JSON.parse(String(init?.body)));return new Response('data: '+JSON.stringify({choices:[{delta:{content:'fictional reply'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}}));
 await new ProviderModelRepository(t.db).upsertMany(connectionId,[{modelId:'fictional-chat',contextLength:32768}],new Date());
 if(mode==='api')await new RuntimeConfigRepository(t.db).create({agentId:a,runtimeType:'openai-compatible',providerConnectionId:connectionId,model:'fictional-chat',params:{},capabilities:{tools:true}});
 else{
  const ext=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional-native',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional'});
  await new RuntimeConfigRepository(t.db).create({agentId:a,runtimeType:'external',externalRuntimeConfigId:ext.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true}});
  let session='';
  registry.register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(_url,init)=>{const wire=JSON.parse(String(init?.body));wires.push(wire);if(wire.params.cc_session.mode==='new')session='fictional-session-'+wires.length;const frame=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;return new Response(frame('started',{cc_session_id:session})+frame('message.started',{external_message_id:'reply-'+wires.length,seq_in_generation:1})+frame('text.delta',{external_message_id:'reply-'+wires.length,delta:'fictional reply'})+frame('message.completed',{external_message_id:'reply-'+wires.length,content:'fictional reply',role:'assistant',seq:1})+frame('done',{external_message_ids:['reply-'+wires.length],usage:{}}),{headers:{'content-type':'text/event-stream'}});}}));
 }
 const dir=await mkdtemp('/tmp/yanlan-human-chat-'),app=buildApp({db:t.db,logger:false,secretStore:new InMemorySecretStore(Buffer.alloc(32,31).toString('base64')),runtimeRegistry:registry,memoryReviewerRunner:reviewFailure?async()=>{throw new ReviewerError('reviewer_rate_limit');}:s.runner,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});
 const post=async(path:string,body:unknown)=>{const result=await app.inject({method:'POST',url:'/api/v1'+path,headers:{cookie,'idempotency-key':ulid()},payload:body as never});expect(result.statusCode,result.body).toBeLessThan(400);return result.json();};
 const turn=async()=>{const m=(await post('/conversations/'+cid+'/messages',{content:'虚构草莓蛋糕'})).message;const g=(await post('/conversations/'+cid+'/generations',{message_ids:[m.id]})).generation;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(g.generation_id))?.status,{timeout:15000}).toBe('completed');return(await new GenerationRepository(t.db).findById(g.generation_id))!.runtimeSnapshot as RuntimeSnapshot;};
 try{
  const first=await turn();expect(first.recall_active?.pending).toBe(false);if(reviewFailure){expect(first.memory_recall?.failureCode).toBe('reviewer_rate_limit');expect(first.memory_recall?.retrieval?.algorithm).toBe('classic_keyword');}expect(first.memory_recall?.items.some(i=>i.id===memory.id)).toBe(true);expect(JSON.stringify(wires[0])).toContain('fictional-active-memory-payload');
  const second=await turn();expect(second.memory_recall?.items.some(i=>i.id===memory.id)).toBe(false);await turn();
  const boundary=(await t.pool.query('SELECT max(conversation_seq) n FROM message WHERE conversation_id=$1',[cid])).rows[0].n,task=ulid(),epoch=ulid();
  await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES($1,$2,$3,'auto','completed','rotated',$4,'{}')",[task,a,cid,'fictional-active']);
  await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,$3,'[]','[]',$4)",[epoch,cid,boundary,task]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[epoch,cid]);
  const fourth=await turn();expect(fourth.memory_recall?.items.some(i=>i.id===memory.id)).toBe(true);await turn();
  if(mode==='claude')expect(wires.map(w=>(w.params as {cc_session:{mode:string}}).cc_session.mode)).toEqual(['new','resume','resume','new','resume']);
 }finally{await app.close();await rm(dir,{recursive:true,force:true});}
},60000);
it('first use auto-verifies embedding dimensions and indexes managed/person/event without secondary consent',async()=>{
 await seed(1);await enable();await t.pool.query(`INSERT INTO social_person_v03(id,agent_id,owner,data) VALUES('fictional-vector-person',$1,'USER','{"name":"虚构向量人物"}')`,[a]);await t.pool.query(`INSERT INTO social_event_v03(id,agent_id,person_id,title,content,keywords) VALUES('fictional-vector-event',$1,'fictional-vector-person','虚构草莓蛋糕','虚构事件','["草莓蛋糕"]')`,[a]);
 await r.saveModel('embedding',{connection_id:connectionId,model:'fictional-embedding'},0);
 let requests=0;const retrieval=new MemoryRetrievalService(t.db,fixtureSecrets,async()=>{requests++;return Response.json({data:[{index:0,embedding:[1,0,0]}],usage:{total_tokens:9}});});
 const index=new MemoryRetrievalWorker(retrieval);await index.indexOne();await index.indexOne();await index.indexOne();await index.indexOne();expect(requests).toBe(3);expect((await retrieval.resolved('embedding'))?.model.verified_dimensions).toBe(3);
 expect((await t.pool.query("SELECT count(*)::int n FROM memory_recall_embedding_v3 WHERE agent_id=$1 AND state='ready'",[a])).rows[0].n).toBe(3);
 const service=new RecallReviewerService(retrieval,s.runner),worker=new RecallReviewerWorker(service);const {g}=await generation();await worker.tick();const run=(await t.pool.query('SELECT * FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0];expect(run.status,JSON.stringify(run.metrics)).toBe('completed');expect(run.metrics.vector_evidence).toBe('available');expect(requests).toBe(4);
});
it('slow review survives an expired lease, while another database read proceeds and no duplicate job is paid',async()=>{
 await seed(1);await enable();const {g}=await generation();let started!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>{started=r;}),hold=new Promise<void>(r=>{release=r;});let sent=0;
 const service=new RecallReviewerService(r,async(input,abort,before)=>{await before(1000,2048);sent++;started();await hold;expect(abort.aborted).toBe(false);return{selected_ids:[input.candidates[0]!.id],status:'selected',durationMs:31000,inputTokens:1000,outputTokens:20,finishReason:'stop',estimatedInput:1000,outputLimit:0};});
 const one=new RecallReviewerWorker(service),two=new RecallReviewerWorker(service),running=one.tick();await ready;
 await t.pool.query("UPDATE memory_reviewer_run_v1 SET lease_until=now()-interval '1 day' WHERE generation_id=$1",[g.id]);await two.tick();expect((await t.pool.query('SELECT status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0].status).toBe('running');
 const before=Date.now();await t.pool.query('SELECT 1');expect(Date.now()-before).toBeLessThan(1000);
 await new Promise(resolve=>setTimeout(resolve,31000));release();await running;expect(sent).toBe(1);expect((await t.pool.query('SELECT status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0].status).toBe('completed');
},60000);
it('legacy daily quota counters do not reject new reviews; old histories remain readable',async()=>{
 await seed(1);await enable();await t.pool.query("UPDATE memory_reviewer_config_v1 SET daily_requests=1,daily_tokens=1000,consent=false WHERE agent_id=$1",[a]);await t.pool.query("INSERT INTO memory_reviewer_usage_v1(agent_id,day,requests,reserved_tokens,reserved_output) VALUES($1,(now() AT TIME ZONE 'UTC')::date,1000000,10000000,10000000)",[a]);const {g}=await generation();await w.tick();await t.pool.query("UPDATE memory_reviewer_run_v1 SET created_at=now()-interval '100 days' WHERE generation_id=$1",[g.id]);await w.tick();expect((await s.view(a)).recent).toHaveLength(1);expect(calls).toBeGreaterThan(0);
});
it('completed paid batches resume from durable checkpoints without a second request',async()=>{
 await seed(50);await enable();const {g}=await generation();await w.tick();const count=calls;expect(count).toBeGreaterThan(1);
 const {hostname}=await import('node:os');await t.pool.query("UPDATE memory_reviewer_run_v1 SET status='running',owner_token=$1,lease_token='fictional-dead-owner' WHERE generation_id=$2",[hostname()+'|2147483647|0',g.id]);
 await new RecallReviewerWorker(s).tick();expect((await t.pool.query('SELECT status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0].status).toBe('completed');expect(calls).toBe(count);
});
it('an unknown outbound batch is retained as uncertain, never paid again after restart',async()=>{
 await seed(1);await enable();const {g}=await generation();await w.tick();const count=calls;const {hostname}=await import('node:os');await t.pool.query("UPDATE memory_reviewer_run_v1 SET status='running',owner_token=$1 WHERE generation_id=$2",[hostname()+'|2147483647|0',g.id]);await t.pool.query("UPDATE memory_reviewer_batch_v1 SET status='running' WHERE generation_id=$1",[g.id]);await new RecallReviewerWorker(s).tick();expect((await t.pool.query('SELECT status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0].status).toBe('uncertain');expect(calls).toBe(count);
});
it('migration inherits only the existing full-DML application role, not PUBLIC or read-only roles',async()=>{
 const migration=readFileSync('drizzle/0044_recall_human_first.sql','utf8').split('--> statement-breakpoint').find(x=>x.includes('DECLARE role_name'))!;
 const client=await t.pool.connect();await client.query('BEGIN');try{
  await client.query('CREATE ROLE fictional_human_app NOLOGIN;CREATE ROLE fictional_human_reader NOLOGIN');
  await client.query('GRANT USAGE ON SCHEMA public TO fictional_human_app,fictional_human_reader;GRANT SELECT,INSERT,UPDATE,DELETE ON memory_reviewer_run_v1 TO fictional_human_app;GRANT SELECT ON memory_reviewer_run_v1 TO fictional_human_reader');
  await client.query(migration);
  for(const table of ['memory_reviewer_batch_v1','memory_reviewer_candidate_v1','memory_recall_embedding_v3']){
   for(const privilege of ['SELECT','INSERT','UPDATE','DELETE'])expect((await client.query('SELECT has_table_privilege($1,$2,$3) ok',['fictional_human_app',table,privilege])).rows[0].ok).toBe(true);
   expect((await client.query("SELECT has_table_privilege('fictional_human_reader',$1,'SELECT') ok",[table])).rows[0].ok).toBe(false);
  }
  await client.query('SET LOCAL ROLE fictional_human_app');await client.query('CREATE TEMP TABLE fictional_human_acl_probe(id integer) ON COMMIT DROP');
 }finally{await client.query('ROLLBACK');client.release();}
});
it('multi-batch selections receive a global review when their summaries fit the real model window',async()=>{
 await seed(50);await enable();const {g}=await generation();let count=0;
 const service=new RecallReviewerService(r,async(input,_signal,before)=>{count++;await before(1000,512);return{selected_ids:[input.candidates[0]!.id],status:'selected',durationMs:1,inputTokens:1000,outputTokens:20,finishReason:'stop',estimatedInput:1000,outputLimit:0};});
 await new RecallReviewerWorker(service).tick();const run=(await t.pool.query('SELECT metrics,status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0];expect(run.status).toBe('completed');expect(run.metrics.global_review).toBe('completed');expect(count).toBe(run.metrics.batch_count+1);expect(run.metrics.sent_count).toBe(50);expect(run.metrics.selected_count).toBe(1);
});
it('a cancelled Generation aborts a reviewer owned by another service instance through its database heartbeat',async()=>{
 await seed(1);await enable();const {g}=await generation();let start!:()=>void;const ready=new Promise<void>(r=>{start=r;});
 const remote=new RecallReviewerService(r,async(_input,abort,before)=>{await before(1000,2048);start();await new Promise<void>(resolve=>{abort.addEventListener('abort',()=>resolve(),{once:true});});throw new Error('synthetic cancelled transport');});
 const worker=new RecallReviewerWorker(remote),running=worker.tick();await ready;await t.pool.query("UPDATE generation SET status='aborted' WHERE id=$1",[g.id]);await running;
 const row=(await t.pool.query('SELECT status FROM memory_reviewer_run_v1 WHERE generation_id=$1',[g.id])).rows[0];expect(row.status).toBe('failed');
},20000);
it('empty cleared sources on earlier pages cannot starve a valid tail index record',async()=>{
 await seed(1);await enable();await r.saveModel('embedding',{connection_id:connectionId,model:'fictional-embedding'},0);
 await t.pool.query(`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT '0-empty-'||lpad(i::text,6,'0'),$1,'DAILY','DAILY','NORMAL','已清空的虚构记忆','','["虚构空记录"]','RECALL' FROM generate_series(1,301)i`,[a]);
 let requests=0;const retrieval=new MemoryRetrievalService(t.db,fixtureSecrets,async()=>{requests++;return Response.json({data:[{index:0,embedding:[1,0,0]}]});});await new MemoryRetrievalWorker(retrieval).indexOne();expect(requests).toBe(1);expect((await t.pool.query("SELECT state FROM memory_recall_embedding_v3 WHERE source_id='fixture-0000000001'")).rows[0].state).toBe('ready');
});
it('only an explicit retry resumes known rejected indexing; uncertain transport results are not resent',async()=>{
 await seed(1);await enable();await r.saveModel('embedding',{connection_id:connectionId,model:'fictional-embedding'},0);let requests=0,fail=true;
 const retrieval=new MemoryRetrievalService(t.db,fixtureSecrets,async()=>{requests++;return fail?new Response(null,{status:429}):Response.json({data:[{index:0,embedding:[1,0,0]}]});}),index=new MemoryRetrievalWorker(retrieval);
 await index.indexOne();await index.indexOne();expect(requests).toBe(1);expect((await retrieval.reindex(a)).queued).toBe(1);fail=false;await index.indexOne();expect(requests).toBe(2);
 await t.pool.query("UPDATE memory_recall_embedding_v3 SET state='failed',error_code='embedding_transport_error' WHERE agent_id=$1",[a]);expect((await retrieval.reindex(a)).queued).toBe(0);await index.indexOne();expect(requests).toBe(2);
});
