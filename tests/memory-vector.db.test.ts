import{beforeAll,beforeEach,afterAll,it,expect}from'vitest';
import{readFileSync}from'node:fs';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,ProviderConnectionRepository,ProviderModelRepository,UserAccountRepository,ConversationRepository,GenerationRepository,MessageRepository,GenerationMessageLinkRepository}from'../src/repository/index.js';
import{InMemorySecretStore}from'../src/secret/SecretStore.js';
import{MemoryRetrievalService}from'../src/memory-retrieval/service.js';
import{MemoryRetrievalWorker}from'../src/memory-retrieval/worker.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{projection}from'../src/memory-retrieval/projection.js';
import pg from 'pg';
import{createDb}from'../src/db/db.js';
import{ulid}from'../src/types/ulid.js';
let t:TestDb,s:MemoryRetrievalService,w:MemoryRetrievalWorker,m:ManagedMemoryService,a:string,calls:string[],afterRequest:(()=>Promise<void>)|undefined;
const secrets=new InMemorySecretStore(Buffer.alloc(32,17).toString('base64'));
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2; ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');});
afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();calls=[];afterRequest=undefined;a=(await new ActorRepository(t.db).create({slug:'vector-fixture',name:'虚构伙伴'})).id;m=new ManagedMemoryService(t.db);await m.saveSettings(a,{memory:'managed',tools:{}});s=new MemoryRetrievalService(t.db,secrets,async(_u,init)=>{const wire=JSON.parse(String(init?.body));expect(wire).not.toHaveProperty('dimensions');calls.push(wire.input);await afterRequest?.();return Response.json({data:[{index:0,embedding:[1,.5,0]}],usage:{total_tokens:8}});});w=new MemoryRetrievalWorker(s);});
async function model(){const c=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'虚构向量',baseUrl:'https://fictional.example/v1',keyRef:'fixture:key',apiKeyCiphertext:Buffer.from(await secrets.encrypt('fixture-secret'))});await s.saveModel('embedding',{connection_id:c.id,model:'fixture-vector'},0);await s.verify(true);return c;}
async function configure(consents:Record<string,boolean>={index:true,query:true}){const c=await s.config(a);await s.save(a,{version:c.version,mode:'shadow',consents,daily_tokens:100000,daily_requests:100});}
async function memory(content='虚构记忆正文'){return await m.mutate(a,'create',{section:'DAILY',title:'虚构灯塔',content,read_policy:'RECALL',keywords:['灯塔']}) as{id:string;version:number};}
it('separates consent, never calls on save, rejects unsupported modes, false authority and stale config',async()=>{await model();const before=calls.length;await configure({index:true});expect(calls).toHaveLength(before);await expect(s.request(a,'query','虚构消息')).rejects.toThrow('embedding_not_authorized');await expect(s.authorize('other')).rejects.toThrow();await expect(s.save(a,{version:0,mode:'shadow',consents:{},daily_tokens:100000,daily_requests:100})).rejects.toThrow();await expect(s.save(a,{version:1,mode:'invalid',consents:{},daily_tokens:100000,daily_requests:100})).rejects.toThrow();});
it('trigger atomically queues current state, indexes real vectors and invalidates append, clear/delete versions',async()=>{await model();await configure();const x=await memory();await w.indexOne();expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state).toBe('ready');expect(calls.at(-1)).toContain('虚构记忆正文');const next=await m.mutate(a,'append',{id:x.id,expected_version:1,content:'有效补充'}) as{version:number};expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state).toBe('stale');await w.indexOne();expect(calls.at(-1)).toContain('有效补充');await m.mutate(a,'delete',{id:x.id,expected_version:next.version});expect(await projection(t.db,a,x.id)).toBeNull();await w.indexOne();expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state).toBe('stale');});
it('rejects stale vector publication when memory changes during outbound and does not mix model fingerprints',async()=>{const c=await model();await configure();const x=await memory();afterRequest=async()=>{afterRequest=undefined;await m.mutate(a,'update',{id:x.id,expected_version:1,content:'并发新版本'});};await w.indexOne();expect((await t.pool.query('SELECT * FROM memory_embedding_index_v2')).rowCount).toBe(0);await w.indexOne();expect((await t.pool.query('SELECT memory_version FROM memory_embedding_index_v2')).rows[0].memory_version).toBe(2);await s.saveModel('embedding',{connection_id:c.id,model:'different-model'},1);expect(await s.permitted(a,'index')).toBeNull();});
it('revocation stops calls and cancels pending work; inspector consent is not query consent',async()=>{await model();await configure();await memory();await configure({});const before=calls.length;await w.indexOne();expect(calls).toHaveLength(before);expect((await t.pool.query('SELECT status FROM memory_embedding_job_v2')).rows[0].status).toBe('cancelled');});
it('respects atomic daily quota across concurrent reservations and isolates agents',async()=>{await model();await configure();const cfg=await s.config(a);await s.save(a,{version:cfg.version,mode:'shadow',consents:{index:true,query:true},daily_tokens:100000,daily_requests:1});const results=await Promise.all([s.reserve(a,100,'index'),s.reserve(a,100,'query')]);expect(results.filter(Boolean)).toHaveLength(1);expect(await s.permitted('unknown','index')).toBeNull();});
it('restart marks expired paid jobs uncertain without replaying; absent vector degrades',async()=>{await model();await configure();await memory();await t.pool.query("UPDATE memory_embedding_job_v2 SET status='running',outbound_started_at=now(),lease_until=now()-interval '1 minute'");const n=calls.length;await w.tick();expect(calls).toHaveLength(n);expect((await t.pool.query('SELECT status FROM memory_embedding_job_v2')).rows[0].status).toBe('uncertain');await t.pool.query('ALTER TABLE memory_embedding_value_v2 RENAME TO fixture_value_disabled');try{expect(await s.vectorAvailable()).toBe(false);}finally{await t.pool.query('ALTER TABLE fixture_value_disabled RENAME TO memory_embedding_value_v2');}});
it('bounded reindex is resumable and does not start calls',async()=>{await model();await configure();for(let i=0;i<23;i++)await memory('虚构'+i);const n=calls.length;const first=await s.reindex(a);expect(first.scanned).toBe(20);expect(first.queued).toBe(0);expect(first.next_cursor).toBeTruthy();expect((await s.reindex(a,first.next_cursor!)).scanned).toBe(3);expect(calls).toHaveLength(n);});
it('projection excludes pre-clear appends and revisions and preserves Unicode content',async()=>{const x=await memory('当前🐱正文');await m.mutate(a,'append',{id:x.id,expected_version:1,content:'当前补充'});await t.pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES($1,$2,$3,9)',[ulid(),x.id,'旧epoch秘密']);const p=await projection(t.db,a,x.id);expect(p?.text).toContain('当前🐱正文');expect(p?.text).toContain('当前补充');expect(p?.text).not.toContain('旧epoch秘密');});

it('shadow compares real exact vectors, never mutates frozen input/session and excludes nonhuman executions',async()=>{
 await model();await configure();const x=await memory();await w.indexOne();
 const user=await new UserAccountRepository(t.db).create({username:'vector-owner',passwordHash:'unused'});await s.authorize(user.id,a);
 const conv=await new ConversationRepository(t.db).create({agentId:a});
 const snapshot={runtime_type:'external',cc:{mode:'resume',requestedSessionId:'fictional-session'},context_messages:[]};
 const gen=await new GenerationRepository(t.db).create({agentId:a,conversationId:conv.id,status:'completed',runtimeSnapshot:snapshot,systemPromptSnapshot:'fictional persona'});
 const message=await new MessageRepository(t.db).create({conversationId:conv.id,conversationSeq:1,authorKind:'user',role:'user',content:'虚构灯塔',status:'complete'});
 await new GenerationMessageLinkRepository(t.db).create({generationId:gen.id,messageId:message.id,direction:'input',isTrigger:true,roleSnapshot:'user',contentSnapshot:'虚构灯塔',seqInGeneration:1});
 await s.enqueueShadow(gen.id);await s.enqueueShadow(gen.id);expect((await t.pool.query('SELECT * FROM memory_shadow_run_v2')).rowCount).toBe(1);
 await w.tick();const r=(await t.pool.query('SELECT metrics,status FROM memory_shadow_run_v2')).rows[0];expect(r.status).toBe('completed');expect(r.metrics.vector_count).toBe(1);expect(r.metrics.context_modified).toBe(false);expect(JSON.stringify(r)).not.toContain('虚构记忆正文');expect((await new GenerationRepository(t.db).findById(gen.id))?.runtimeSnapshot).toEqual(snapshot);
 const before=calls.length;await w.tick();expect(calls).toHaveLength(before);
 // A queued query belongs to its original consent/config revision, not a later reauthorization.
 await t.pool.query("UPDATE memory_shadow_run_v2 SET status='queued',metrics=jsonb_build_object('config_version',0,'fingerprint','obsolete') WHERE generation_id=$1",[gen.id]);await w.tick();expect(calls).toHaveLength(before);expect((await t.pool.query('SELECT metrics FROM memory_shadow_run_v2 WHERE generation_id=$1',[gen.id])).rows[0].metrics.reason).toBe('configuration_changed');expect((await projection(t.db,a,x.id))?.version).toBe(1);
 for(const kind of ['wakeup','reading','maintenance_task_id']){const hidden=await new GenerationRepository(t.db).create({agentId:a,conversationId:conv.id,status:'completed',runtimeSnapshot:{[kind]:{}},systemPromptSnapshot:''});await s.enqueueShadow(hidden.id);expect((await t.pool.query('SELECT 1 FROM memory_shadow_run_v2 WHERE generation_id=$1',[hidden.id])).rowCount).toBe(0);}
});
it('independent query/index consent combinations never send the other scope or launch inspector',async()=>{
 await model();for(const index of[false,true])for(const query of[false,true]){await configure({index,query});for(const scope of ['index','query'] as const){const before=calls.length;if(scope==='index'?index:query)await s.request(a,scope,'虚构独立范围');else await expect(s.request(a,scope,'不允许发送的虚构内容')).rejects.toThrow();expect(calls.length-before).toBe((scope==='index'?index:query)?1:0);}}
 expect((await s.modelsView()).inspector_runtime_enabled).toBe(false);
 const connection=(await new ProviderConnectionRepository(t.db).listEnabled())[0]!;const catalog=new ProviderModelRepository(t.db);await catalog.upsertMany(connection.id,[{modelId:'fictional-inspector'}],new Date());await s.saveModel('inspector',{connection_id:connection.id,model:'fictional-inspector'},0);const n=calls.length;await configure({inspector:true});expect(calls).toHaveLength(n);expect(await s.permitted(a,'query')).toBeNull();await catalog.markMissingUnavailable(connection.id,[],new Date());expect((await s.modelsView()).models.find(x=>x.purpose==='inspector')?.status).toBe('connection_unavailable');
});
it('effective nonsuperuser application role can read/write new state but cannot install extensions',async()=>{
 await t.pool.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='fixture_memory_app') THEN CREATE ROLE fixture_memory_app NOSUPERUSER NOCREATEDB; END IF; END $$");
 await t.pool.query('GRANT USAGE ON SCHEMA public TO fixture_memory_app');await t.pool.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO fixture_memory_app');
 const client=await t.pool.connect();try{await client.query('SET ROLE fixture_memory_app');const row=await client.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user");expect(row.rows[0].rolsuper).toBe(false);await client.query("INSERT INTO memory_retrieval_config_v2(agent_id) VALUES($1)",[a]);expect((await client.query('SELECT version FROM memory_retrieval_config_v2 WHERE agent_id=$1',[a])).rows[0].version).toBe(1);await expect(client.query('CREATE EXTENSION hstore')).rejects.toThrow();expect((await client.query("SELECT has_table_privilege(current_user,'memory_embedding_value_v2','INSERT') AS ok")).rows[0].ok).toBe(true);
 }finally{await client.query('RESET ROLE');client.release();}
 const rolePool=new pg.Pool({connectionString:resolveTestDatabaseUrl(),options:'-c role=fixture_memory_app'});
 try{const roleService=new MemoryRetrievalService(createDb(rolePool));expect(await roleService.vectorAvailable()).toBe(true);expect((await roleService.view(a)).config.version).toBe(1);await t.pool.query('REVOKE INSERT ON memory_embedding_value_v2 FROM fixture_memory_app');expect(await roleService.vectorAvailable()).toBe(false);}finally{await t.pool.query('GRANT INSERT ON memory_embedding_value_v2 TO fixture_memory_app');await rolePool.end();}
});

it.each(['update','delete','clear','lease','revision'] as const)('blocks stale private outbound after projection and key resolution: %s',async kind=>{
 await model();await configure();const x=await memory('不得外发的旧虚构正文');
 let reached!:()=>void,resume!:()=>void;const paused=new Promise<void>(r=>{reached=r;}),release=new Promise<void>(r=>{resume=r;});
 const worker=new MemoryRetrievalWorker(s,async()=>{reached();await release;});const before=calls.length;const running=worker.indexOne();await paused;
 try{
  if(kind==='update'||kind==='delete')await m.mutate(a,kind,{id:x.id,expected_version:1,...(kind==='update'?{content:'新虚构正文'}:{})});
  // Fictional SQL fixture exercises the same clear epoch/content transition; ordinary RECALL has no public clear operation.
  if(kind==='clear')await t.pool.query("UPDATE managed_memory SET content='',append_epoch=append_epoch+1,version=version+1 WHERE id=$1",[x.id]);
  if(kind==='lease')await t.pool.query("UPDATE memory_embedding_job_v2 SET lease_until=now()-interval '1 second' WHERE memory_id=$1",[x.id]);
  if(kind==='revision')await t.pool.query("UPDATE memory_embedding_job_v2 SET revision=revision+1,status='queued',lease_token=NULL WHERE memory_id=$1",[x.id]);
 }finally{resume();await running;}
 expect(calls).toHaveLength(before);expect((await t.pool.query('SELECT * FROM memory_embedding_index_v2')).rowCount).toBe(0);
 if(kind==='delete')expect((await t.pool.query('SELECT status FROM memory_embedding_job_v2 WHERE memory_id=$1',[x.id])).rows[0].status).toBe('cancelled');
 else if(kind==='update'||kind==='clear'||kind==='revision')expect((await t.pool.query('SELECT status FROM memory_embedding_job_v2 WHERE memory_id=$1',[x.id])).rows[0].status).toBe('queued');
 else expect((await t.pool.query('SELECT error_code FROM memory_embedding_job_v2 WHERE memory_id=$1',[x.id])).rows[0].error_code).toBe('embedding_lease_changed');
});
