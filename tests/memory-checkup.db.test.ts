import{beforeAll,beforeEach,afterAll,it,expect}from'vitest';
import pg from'pg';import{readFileSync}from'node:fs';import{execFileSync}from'node:child_process';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{createDb,type Database}from'../src/db/db.js';
import{ActorRepository,ProviderConnectionRepository,ProviderModelRepository}from'../src/repository/index.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{MemoryRetrievalService}from'../src/memory-retrieval/service.js';
import{MemoryCheckService}from'../src/memory-checkup/service.js';
import{MemoryCheckWorker,checkWorkerRoles}from'../src/memory-checkup/worker.js';
import{DEFAULTS,localDay,nextMidnight,midnight,ref,type CheckRun,type Candidate}from'../src/memory-checkup/types.js';
import{sources,selectCandidates}from'../src/memory-checkup/sources.js';import{projection}from'../src/memory-retrieval/projection.js';
import{validateIssues,planInspector,inspectorRuntime,type InspectorRunner}from'../src/memory-checkup/inspector.js';
import{MEMORY_TODO_TOOLS,registerTodoTools}from'../src/memory-checkup/tools.js';
import{ToolRegistry}from'../src/tools/registry.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';
import{ulid}from'../src/types/ulid.js';
let t:TestDb,reader:Database,writer:Database,rp:pg.Pool,wp:pg.Pool,a:string,m:ManagedMemoryService,s:MemoryCheckService,now:Date,calls:number;
const suffix=process.pid+'_'+Math.random().toString(16).slice(2,8),readerRole='check_reader_'+suffix,workerRole='check_worker_'+suffix;
let runtime:InspectorRunner,w:MemoryCheckWorker;
beforeAll(async()=>{const url=resolveTestDatabaseUrl()!;t=await createTestDb(url);await t.pool.query('CREATE ROLE '+pg.escapeIdentifier(readerRole)+" LOGIN PASSWORD 'fixture-only'");await t.pool.query('CREATE ROLE '+pg.escapeIdentifier(workerRole)+" LOGIN PASSWORD 'fixture-only'");const owner=(await t.pool.query('SELECT current_user AS name')).rows[0].name;execFileSync('psql',[url,'-v','reader_role='+readerRole,'-v','worker_role='+workerRole,'-v','app_role='+owner,'-f','ops/memory-checkup/grant-roles.sql'],{stdio:'pipe'});const connection=(role:string)=>{const u=new URL(url);u.username=role;u.password='fixture-only';return new pg.Pool({connectionString:u.href,max:3});};rp=connection(readerRole);wp=connection(workerRole);reader=createDb(rp);writer=createDb(wp);});
afterAll(async()=>{await rp?.end();await wp?.end();for(const role of[readerRole,workerRole]){await t.pool.query('DROP OWNED BY '+pg.escapeIdentifier(role));await t.pool.query('DROP ROLE '+pg.escapeIdentifier(role));}await t.pool.end();});
beforeEach(async()=>{await t.truncateAll();a=(await new ActorRepository(t.db).create({slug:'fictional-checkup',name:'虚构体检伙伴'})).id;m=new ManagedMemoryService(t.db);await m.saveSettings(a,{memory:'managed',tools:{}});s=new MemoryCheckService(t.db);now=new Date('2026-11-02T15:59:00Z');calls=0;runtime=async(_i,_signal,before)=>{await before();calls++;return{text:'{"todo_memory_ids":[]}',finish_reason:'stop',output_tokens:10,reasoning_tokens:0};};w=new MemoryCheckWorker(reader,writer,(...args)=>runtime(...args),()=>now);});
async function enable(extra:Record<string,unknown>={}){const c=await s.config(a);const{next_due_at,...defaults}=DEFAULTS;void next_due_at;await s.save(a,{...defaults,...extra,version:c.version,enabled:true},now);}
const midnightNow=()=>{now=new Date('2026-11-02T16:00:00Z');};
async function memory(content='虚构记忆',old=false,keywords=['虚构主题']){const id=ulid();await t.pool.query("INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy,created_at) VALUES($1,$2,'DAILY','DAILY','NORMAL',$3,$4,$5,'RECALL',$6)",[id,a,'虚构记忆 '+id.slice(-5),content,JSON.stringify(keywords),old?'2026-10-01T00:00:00Z':'2026-11-02T00:00:00Z']);return id;}
async function inspector(){const r=new MemoryRetrievalService(t.db),c=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'虚构整理员',baseUrl:'https://fictional.example/v1',keyRef:'fixture:key',apiKeyCiphertext:Buffer.from('fictional-cipher')});await new ProviderModelRepository(t.db).upsertMany(c.id,[{modelId:'fictional-inspector',contextLength:32768,supportsStreaming:true}],new Date());await r.saveModel('inspector',{connection_id:c.id,model:'fictional-inspector'},0);await r.save(a,{version:0,mode:'off',consents:{inspector:true},daily_tokens:100000,daily_requests:100});return r;}
async function latest(){return(await t.pool.query('SELECT *,target_day::text AS target_day FROM memory_check_run_v2 ORDER BY id DESC LIMIT 1')).rows[0] as CheckRun;}
async function pending(){return(await s.list(a,{limit:20,status:'pending'})).items;}
async function resolve(id:string,outcome='kept',extra:Record<string,unknown>={}){const d=await s.get(a,id);return s.resolve(a,{id,expected_version:d.todo.version,outcome,memory_versions:d.current_memories.map(m=>({id:m.id,version:m.version})),operation_key:ulid(),reason:'虚构验收，不更改正式内容',...extra},'user:fixture');}
it('local midnight, DST and timezone validation do not depend on server/device timezone',async()=>{
 expect(nextMidnight(new Date('2026-03-28T23:00Z'),'Europe/Berlin').toISOString()).toBe('2026-03-29T22:00:00.000Z');expect(midnight('2026-10-26','Europe/Berlin').toISOString()).toBe('2026-10-25T23:00:00.000Z');expect(localDay(new Date('2026-11-02T16:00Z'),'Asia/Shanghai')).toBe('2026-11-03');
 await expect(enable({timezone:'+08:00'})).rejects.toThrow();await enable();await w.tick();expect(await latest()).toBeUndefined();midnightNow();await w.tick();expect((await latest()).target_day).toBe('2026-11-03');await w.tick();expect((await t.pool.query('SELECT count(*)::int AS n FROM memory_check_run_v2')).rows[0].n).toBe(1);expect(calls).toBe(0);
});
it('restricted database roles actually reject authoritative writes; normal app credentials cannot run the worker',async()=>{
 await checkWorkerRoles(reader,writer);await expect(checkWorkerRoles(t.db,t.db)).rejects.toThrow('restricted_roles');await t.pool.query('GRANT UPDATE(content) ON managed_memory TO '+pg.escapeIdentifier(workerRole));try{await expect(checkWorkerRoles(reader,writer)).rejects.toThrow('restricted_roles');}finally{await t.pool.query('REVOKE UPDATE(content) ON managed_memory FROM '+pg.escapeIdentifier(workerRole));}
 for(const pool of[rp,wp])for(const table of['managed_memory','social_person_v03','memory_review_v1','generation','conversation','cc_session_binding'])await expect(pool.query('UPDATE '+table+' SET '+(table==='managed_memory'?'content=content':table==='cc_session_binding'?'status=status':'id=id')+' WHERE false')).rejects.toThrow(/permission denied/i);
 await expect(rp.query('UPDATE memory_check_config_v2 SET enabled=true')).rejects.toThrow(/permission denied/i);await expect(wp.query('UPDATE memory_todo_event_v2 SET actor=actor')).rejects.toThrow(/permission denied/i);
});
it('old records go directly to todos and active Unicode appends enter the long sample',async()=>{
 const one=await memory('🐱'.repeat(851),true),boundary=await memory('猫'.repeat(850));const x=await memory('短');await m.mutate(a,'append',{id:x,expected_version:1,content:'🐱'.repeat(850)});
 // Historical append is not current even if huge.
 const hist=await memory('短');await t.pool.query("INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES($1,$2,$3,0)",[ulid(),hist,'猫'.repeat(900)]);await t.pool.query('UPDATE managed_memory SET append_epoch=1 WHERE id=$1',[hist]);
 await enable({pair_quota:0});midnightNow();await w.tick();const todos=await pending();expect(todos).toHaveLength(1);expect((await s.get(a,todos[0]!.id)).todo.memory_refs[0]!.id).toBe(one);
 const candidates=(await latest()).candidates;
 expect(candidates[1]!.refs[0]!.id).toBe(x);
 expect((await sources(reader,a,[boundary,hist])).map(r=>r.char_count).sort((a,b)=>a-b)).toEqual([1,850]);
 expect(calls).toBe(0);
 expect((await t.pool.query('SELECT count(*)::int AS n FROM generation')).rows[0].n).toBe(0);expect((await t.pool.query('SELECT count(*)::int AS n FROM context_epoch_v1')).rows[0].n).toBe(0);
});
it('multiple workers enforce active and daily limits, pause at backlog capacity and resume without losing the cursor',async()=>{
 for(let i=0;i<16;i++)await memory('猫'.repeat(900),i<8,['主题'+i]);await enable({pair_quota:0,active_cap:2});midnightNow();const other=new MemoryCheckWorker(reader,writer,(...x)=>runtime(...x),()=>now);await Promise.all([w.tick(),other.tick()]);expect((await pending()).length).toBeLessThanOrEqual(10);
 now=new Date(now.getTime()+86400000);await Promise.all([w.tick(),other.tick()]);const all=(await t.pool.query("SELECT count(*)::int AS n FROM memory_todo_v2 WHERE status IN ('pending','deferred')")).rows[0].n;expect(all).toBe(2);expect((await latest()).status).toBe('paused');const cursor=(await latest()).cursor;
 const todo=(await pending())[0]!;await expect(resolve(todo.id,'deferred',{defer_until:new Date(Date.now()+86400000).toISOString()})).rejects.toThrow();now=new Date(now.getTime()+120000);await w.tick();expect((await latest()).cursor).toBe(cursor);expect((await t.pool.query("SELECT count(*)::int AS n FROM memory_todo_v2 WHERE status IN ('pending','deferred')")).rows[0].n).toBe(2);
 const next=(await pending())[0]!;await resolve(next.id);now=new Date(now.getTime()+120000);await w.tick();expect((await latest()).cursor).toBeGreaterThan(cursor);expect((await t.pool.query("SELECT count(*)::int AS n FROM memory_todo_v2 WHERE status IN ('pending','deferred')")).rows[0].n).toBeLessThanOrEqual(10);
 expect((await t.pool.query('SELECT max(n)::int AS n FROM (SELECT count(*) n FROM memory_todo_v2 GROUP BY agent_id,created_day)t')).rows[0].n).toBeLessThanOrEqual(10);
});
it('daily new cap stays spent after resolution; unfinished coverage rotates to the next day with no catchup storm',async()=>{
 for(let i=0;i<9;i++)await memory('猫'.repeat(900),true,['主题'+i]);await enable({daily_cap:2,pair_quota:0});midnightNow();await w.tick();expect(await pending()).toHaveLength(2);await resolve((await pending())[0]!.id);now=new Date(now.getTime()+120000);await w.tick();expect((await latest()).status).toBe('paused');expect((await t.pool.query('SELECT count(*)::int AS n FROM memory_todo_v2')).rows[0].n).toBe(2);
 now=new Date(now.getTime()+4*86400000);await w.tick();expect((await t.pool.query('SELECT count(*)::int AS n FROM memory_check_run_v2')).rows[0].n).toBe(2);expect((await t.pool.query("SELECT status,error_code FROM memory_check_run_v2 ORDER BY id LIMIT 1")).rows[0]).toMatchObject({status:'partial',error_code:'coverage_deferred_to_next_day'});
});
it('pending issue evidence refreshes without duplication; kept same-version issues do not reopen daily',async()=>{
 await memory('猫'.repeat(900),true);await enable({pair_quota:0});midnightNow();await w.tick();const first=(await pending())[0]!;now=new Date(now.getTime()+86400000);await w.tick();expect(await pending()).toHaveLength(1);expect((await s.get(a,first.id)).todo.status).toBe('expired');await resolve((await pending())[0]!.id);now=new Date(now.getTime()+86400000);await w.tick();expect(await pending()).toHaveLength(0);expect((await t.pool.query('SELECT count(*)::int AS n FROM memory_todo_v2')).rows[0].n).toBe(2);
});
it('inspector authorization is independent; zero issues is valid and creates no chat/session/lake mutations',async()=>{
 await memory('我在虚构故事里喜欢蓝色');await memory('我在虚构故事里不喜欢蓝色');await inspector();await enable({old_quota:0,long_quota:0});midnightNow();let captured='';runtime=async(i,_s,before)=>{captured=i.prompt;expect(i.outputBudget).toBeLessThanOrEqual(2000);await before();calls++;return{text:'{"todo_memory_ids":[]}',finish_reason:'stop',output_tokens:8,reasoning_tokens:0};};await w.tick();expect(calls).toBe(1);expect(JSON.parse(captured).memories).toHaveLength(2);expect((await latest()).status,JSON.stringify({error:(await latest()).error_code,metrics:(await latest()).metrics})).toBe('completed');expect(await pending()).toHaveLength(0);
 for(const table of['generation','message','cc_session_binding','memory_review_v1','context_epoch_v1'])expect((await t.pool.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n).toBe(0);
});
it('verified neutral conflicts persist; malformed IDs, advice, invented excerpts and output exhaustion are rejected without paid retry',async()=>{
 const one=await memory('虚构观察：对象A说喜欢蓝色'),two=await memory('虚构观察：对象A说不喜欢蓝色');await inspector();await enable({old_quota:0,long_quota:0});midnightNow();
 runtime=async(i,_s,before)=>{await before();calls++;return{text:JSON.stringify({todo_memory_ids:[one]}),finish_reason:'stop',output_tokens:100,reasoning_tokens:1};};await w.tick();expect(calls).toBe(1);expect((await pending())[0]!.kinds).toEqual(['mixed_events']);
 const ss=await sources(reader,a,[one,two]),candidate:Candidate={kinds:['possible_conflict'],refs:ss.map(ref),evidence:{},check_kind:'semantic'};const issue={kind:'possible_conflict',memory_ids:[one,two],basis:'描述不同，原因未知',uncertainty:'possible',evidence:ss.map(m=>({id:m.id,version:m.version,excerpt:m.body.slice(0,5)}))};
 for(const invalid of[{...issue,basis:'建议修改为新的判断'},{...issue,memory_ids:[one,ulid()]},{...issue,evidence:[{...issue.evidence[0],excerpt:'根本不存在的摘录'},issue.evidence[1]]},{...issue,suggestion:'delete'}])expect(()=>validateIssues(JSON.stringify({issues:[invalid]}),[candidate],ss)).toThrow();
 now=new Date(now.getTime()+86400000);runtime=async(_i,_s,before)=>{await before();calls++;return{text:'{"todo_memory_ids":[]}',finish_reason:'length',output_tokens:2000,reasoning_tokens:1990};};await w.tick();expect((await latest()).status).toBe('failed');const paid=calls;now=new Date(now.getTime()+120000);await w.tick();expect(calls).toBe(paid);
});
it('removed inspector model and changed source at the final outbound gate send nothing; late results never publish',async()=>{
 const one=await memory('虚构对象颜色描述一');await memory('虚构对象颜色描述二');const r=await inspector();await enable({old_quota:0,long_quota:0});midnightNow();runtime=async(_i,_s,before)=>{await m.mutate(a,'update',{id:one,expected_version:1,content:'用户已修改'});await before();calls++;throw Error('should not send');};await w.tick();expect(calls).toBe(0);expect((await latest()).error_code).toBe('source_changed');expect(await pending()).toHaveLength(0);
 now=new Date(now.getTime()+86400000);runtime=async(_i,_s,before)=>{await r.saveModel('inspector',null,(await r.model('inspector')).version);await before();calls++;throw Error('should not send');};await w.tick();expect(calls).toBe(0);expect((await latest()).error_code).toBe('consent_or_configuration_changed');
});
it('lease recovery resumes unprocessed local work and refuses to replay unknown outbound requests',async()=>{
 await memory('猫'.repeat(900),true);await enable({pair_quota:0});midnightNow();await w.tick();const run=await latest();await t.pool.query("UPDATE memory_check_run_v2 SET status='running',lease_until=$1,lease_token='fictional',outbound_started_at=$2,semantic_result=NULL WHERE id=$3",[new Date(now.getTime()-1000),now,run.id]);await new MemoryCheckWorker(reader,writer,(...x)=>runtime(...x),()=>now).tick();expect((await latest()).status).toBe('uncertain');expect(calls).toBe(0);
 await t.pool.query("UPDATE memory_check_run_v2 SET status='running',attempts=1,cursor=0,lease_until=$1,outbound_started_at=NULL WHERE id=$2",[new Date(now.getTime()-1000),run.id]);await w.tick();expect((await latest()).status).toBe('completed');expect(await pending()).toHaveLength(1);
});
it('resolve uses todo CAS, current memory versions and real mutation audit; kept and idempotency do not edit formal memories',async()=>{
 const mid=await memory('猫'.repeat(900),true);await enable({pair_quota:0});midnightNow();await w.tick();const todo=(await pending())[0]!;await expect(resolve(todo.id,'handled')).rejects.toThrow('真实记忆变更');const d=await s.get(a,todo.id),args={id:todo.id,expected_version:d.todo.version,outcome:'kept',memory_versions:d.current_memories.map(m=>({id:m.id,version:m.version})),operation_key:ulid(),reason:'这条长记忆可以保留'};
 const two=await Promise.allSettled([s.resolve(a,args,'tool:fixture'),s.resolve(a,{...args,operation_key:ulid()},'user:fixture')]);expect(two.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect((await m.get(a,mid)).version).toBe(1);
 const done=await s.todo(a,todo.id);if(done.resolution?.actor==='tool:fixture')expect(await s.resolve(a,args,'tool:fixture')).toMatchObject({status:'kept'});
 const next=await memory('猫'.repeat(900),true);now=new Date(now.getTime()+86400000);await w.tick();const title=(await m.get(a,next)).title,t2=(await pending()).find(t=>t.titles.includes(title));expect(t2).toBeTruthy();await m.mutate(a,'update',{id:next,expected_version:1,content:'确实通过原记忆工具改动'});await expect(resolve(t2!.id,'kept')).rejects.toThrow('已变化');await resolve(t2!.id,'handled');expect((await s.todo(a,t2!.id)).status).toBe('handled');
 await expect(s.get('another-agent',todo.id)).rejects.toThrow();
});
it('three tools are closed schemas and run through the real registry with live agent grants',async()=>{
 await memory('猫'.repeat(900),true);await enable({pair_quota:0});midnightNow();await w.tick();await t.pool.query("UPDATE memory_todo_v2 SET created_day=(now() AT TIME ZONE 'Asia/Shanghai')::date");const registry=new ToolRegistry();registerTodoTools(registry,s);for(const d of MEMORY_TODO_TOOLS)expect(d.parameters).toMatchObject({additionalProperties:false});
 const invoke=(name:string,args:unknown)=>registry.resolve(name)!.handler({toolName:name,arguments:args},{agentId:a,toolCallId:ulid()});const list=await invoke('list_memory_todos',{});const id=((list.result as{items:{id:string}[]}).items[0]!).id;expect((await invoke('get_memory_todo',{id})).status).toBe('completed');await expect(invoke('list_memory_todos',{agent_id:'other'})).rejects.toThrow();await m.saveSettings(a,{memory:'managed',tools:{get_memory_todo:false}});await expect(invoke('get_memory_todo',{id})).rejects.toThrow('未授权');
});
it('unknown/disabled inspector and small windows never silently switch provider or force oversized input',async()=>{
 await memory('虚构一');await memory('虚构二');await enable({old_quota:0,long_quota:0});midnightNow();await w.tick();expect(calls).toBe(0);expect((await latest()).error_code).toBe('inspector_not_authorized');const r=await inspector(),resolved=await r.resolved('inspector');await t.pool.query('UPDATE provider_model SET context_length=512 WHERE provider_connection_id=$1',[resolved!.connection.id]);const current=await sources(reader,a,(await m.list(a)).filter(x=>x.section==='DAILY').map(x=>x.id)),c=await s.config(a),pair:Candidate={kinds:['possible_conflict'],refs:current.map(ref),evidence:{},check_kind:'semantic'};expect(JSON.parse((await planInspector(r,c,[pair],current))!.input.prompt).memories.map((m:{body:string})=>m.body).sort()).toEqual(['虚构一','虚构二'].sort());
});
it('a metadata-only edit cannot mark an issue handled; superseded sources are excluded and timezone schedules stay agent-specific',async()=>{
 const id=await memory('猫'.repeat(900),true);await enable({pair_quota:0});const b=(await new ActorRepository(t.db).create({slug:'fictional-check-other',name:'虚构另一个时区'})).id;await m.saveSettings(b,{memory:'managed',tools:{}});const{next_due_at,...defaults}=DEFAULTS;void next_due_at;await s.save(b,{...defaults,enabled:true,timezone:'America/New_York'},now);midnightNow();await w.tick();expect((await t.pool.query('SELECT agent_id FROM memory_check_run_v2')).rows.map(r=>r.agent_id)).toEqual([a]);
 const todo=(await pending())[0]!;await m.mutate(a,'update',{id,expected_version:1,title:'只改虚构标题'},'user:fixture');await expect(resolve(todo.id,'handled')).rejects.toThrow('真实记忆变更');await expect(resolve(todo.id,'kept')).rejects.toThrow();await resolve(todo.id,'expired');
 await t.pool.query("UPDATE managed_memory SET lifecycle_state='superseded' WHERE id=$1",[id]);now=new Date(now.getTime()+86400000);await w.tick();const runs=(await t.pool.query('SELECT agent_id,candidates FROM memory_check_run_v2')).rows;expect(runs.filter(r=>r.agent_id===a).at(-1).candidates).toEqual([]);
});
it('a persisted partial inspector result survives lease recovery without another request or false full-coverage mark',async()=>{
 await memory('猫'.repeat(2000));await memory('猫'.repeat(2000)+'另一种观察');await inspector();await enable({old_quota:0,long_quota:0});midnightNow();await w.tick();const run=await latest();expect(run.status).toBe('completed');expect(run.metrics.partial_coverage).toBe(false);expect(calls).toBe(1);
 await t.pool.query("UPDATE memory_check_run_v2 SET status='running',attempts=1,lease_until=$1,lease_token='fictional-expired' WHERE id=$2",[new Date(now.getTime()-1000),run.id]);await w.tick();expect((await latest()).status).toBe('completed');expect((await latest()).error_code).toBeNull();expect(calls).toBe(1);expect((await t.pool.query("SELECT count(*)::int n FROM memory_check_item_v2 WHERE kind='semantic'")).rows[0].n).toBe(2);
});
it('late inspector model removal discards the returned result, and pre-send failures have only three bounded attempts',async()=>{
 await memory('虚构对象红色');await memory('虚构对象蓝色');const retrieval=await inspector(),selection=(await retrieval.model('inspector')).selection!;await enable({old_quota:0,long_quota:0});midnightNow();runtime=async(_i,_signal,before)=>{await before();calls++;await retrieval.saveModel('inspector',null,(await retrieval.model('inspector')).version);return{text:'{"todo_memory_ids":[]}',finish_reason:'stop',output_tokens:10,reasoning_tokens:0};};await w.tick();expect(calls).toBe(1);expect((await latest()).status).toBe('failed');expect((await latest()).error_code).toBe('consent_or_configuration_changed');expect(await pending()).toHaveLength(0);
 await retrieval.saveModel('inspector',selection,(await retrieval.model('inspector')).version);now=new Date(now.getTime()+86400000);runtime=async()=>{throw Error('fictional connection preflight unavailable');};for(let n=0;n<5;n++){await w.tick();now=new Date(now.getTime()+240000);}const failed=await latest();expect(failed.attempts).toBe(3);expect(failed.status).toBe('partial');expect(failed.requests).toBe(0);expect(calls).toBe(1);
});
it('ready-vector candidates use current hashes; malformed vector dimensions fall back inside a savepoint without losing local work',async()=>{
 await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2; ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');await t.pool.query('GRANT SELECT ON memory_embedding_value_v2 TO '+pg.escapeIdentifier(readerRole));
 const x=await memory('虚构相近观察甲',false,['主题甲']),y=await memory('虚构相近观察乙',false,['主题乙']);await t.pool.query("INSERT INTO memory_function_model_v2(purpose,selection,verified_fingerprint,verified_dimensions) VALUES('embedding','{}','fictional-index',3)");
 for(const id of[x,y]){const p=(await projection(t.db,a,id))!;await t.pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) VALUES($1,$2,1,0,$3,'fictional-index',3,'ready')",[a,id,p.hash]);await t.pool.query("INSERT INTO memory_embedding_value_v2(agent_id,memory_id,fingerprint,embedding) VALUES($1,$2,'fictional-index','[1,0,0]')",[a,id]);}
 await enable({old_quota:0,long_quota:0});const cfg=await s.config(a),first=await reader.transaction(tx=>selectCandidates(tx,a,cfg,'2026-11-03'));expect(first.items.flatMap(c=>c.refs.map(r=>r.id)).sort()).toEqual([x,y].sort());
 await t.pool.query("UPDATE memory_embedding_value_v2 SET embedding='[1,0]' WHERE memory_id=$1",[x]);
 const next=await reader.transaction(tx=>selectCandidates(tx,a,cfg,'2026-11-03'));expect(next.items).toEqual(first.items);expect(calls).toBe(0);
});
it('the actual inspector Runtime sends bounded ordinary API input with no tools, no chat persistence and rejects attempted tool calls',async()=>{
 const x=await memory('虚构原文甲'),y=await memory('虚构原文乙'),retrieval=await inspector(),cfg=await s.config(a),ss=await sources(reader,a,[x,y]),pair:Candidate={refs:ss.map(ref),kinds:['possible_conflict'],check_kind:'semantic',evidence:{}};const plan=(await planInspector(retrieval,cfg,[pair],ss))!,registry=new RuntimeRegistry();let wire:Record<string,unknown>,attemptTool=false,sends=0;
 registry.register('openai-compatible',snapshot=>new OpenRouterRuntime({model:'fictional-inspector',apiKey:'fixture-only',params:{...snapshot.params,stream:false},fetchImpl:async(_u,init)=>{wire=JSON.parse(String(init?.body));return Response.json({choices:[{message:attemptTool?{role:'assistant',tool_calls:[{id:'fictional-tool',type:'function',function:{name:'memory_delete',arguments:'{}'}}]}:{role:'assistant',content:'{"todo_memory_ids":[]}'},finish_reason:attemptTool?'tool_calls':'stop'}],usage:{prompt_tokens:30,completion_tokens:10}});}}));
 const run=inspectorRuntime(retrieval,()=>registry),result=await run(plan.input,new AbortController().signal,async()=>{sends++;});expect(result).toMatchObject({text:'{"todo_memory_ids":[]}',finish_reason:'stop'});expect(wire!.tools??[]).toEqual([]);expect(wire!.max_tokens).toBe(2000);expect(sends).toBe(1);attemptTool=true;await expect(run(plan.input,new AbortController().signal,async()=>{sends++;})).rejects.toThrow();expect(sends).toBe(2);
 for(const table of['generation','message','tool_call','cc_session_binding'])expect((await t.pool.query('SELECT count(*)::int n FROM '+table)).rows[0].n).toBe(0);expect((await m.get(a,x)).version).toBe(1);
});
it('semantic capacity pause persists the checked result and resumes publication without another model call',async()=>{
 const filler=await memory('虚构填充来源',false,['填充独有']),one=await memory('虚构相同对象描述甲');await memory('虚构相同对象描述乙');await inspector();await enable({old_quota:0,long_quota:0,active_cap:1});midnightNow();runtime=async(i,_signal,before)=>{await before();calls++;const run=await latest(),source=(await sources(reader,a,[filler]))[0]!;await t.db.transaction(db=>s.publish(db,run,{refs:[ref(source)],kinds:['stale_review'],check_kind:'stale_review',evidence:{older_than_days:14}},now));return{text:JSON.stringify({todo_memory_ids:[one]}),finish_reason:'stop',output_tokens:40,reasoning_tokens:0};};await w.tick();expect((await latest()).status).toBe('paused');expect((await latest()).semantic_result).toBeTruthy();expect(calls).toBe(1);await resolve((await pending())[0]!.id);now=new Date(now.getTime()+120000);await w.tick();expect((await latest()).status).toBe('completed');expect(calls).toBe(1);expect((await pending())[0]!.kinds).toEqual(['mixed_events']);
});
it('excludes all four stable anchors before rules, keyword/relation neighbors, legacy queues and publication; preserves ALWAYS and old todo history',async()=>{
 const anchors=await m.anchors(a);expect(anchors).toHaveLength(4);
 const ids=anchors.map(x=>x.id);await t.pool.query("UPDATE managed_memory SET content=repeat('固定资料',300),created_at='2026-01-01',keywords=CASE WHEN section='INTIMACY' THEN '[\"__yanlan_intimacy_preferences\",\"虚构主题\"]'::jsonb ELSE '[\"虚构主题\"]'::jsonb END WHERE id=ANY($1::text[])",[ids]);
 const normal=await memory('普通亲密资料'.repeat(200),true);await t.pool.query("UPDATE managed_memory SET section='INTIMACY',read_policy='ALWAYS' WHERE id=$1",[normal]);const other=await memory('其他普通记忆'.repeat(200),true);
 await inspector();await enable();const selected=await selectCandidates(reader,a,await s.config(a),'2026-11-03');expect(selected.items.flatMap(x=>x.refs.map(r=>r.id))).not.toEqual(expect.arrayContaining(ids));expect(selected.items.some(x=>x.refs.some(r=>ids.includes(r.id)))).toBe(false);expect(selected.items.some(x=>x.refs.some(r=>r.id===normal))).toBe(true);
 const full=await sources(reader,a,ids,true);expect(full).toHaveLength(4);expect(await sources(reader,a,ids)).toEqual([]);
 const config=await s.config(a),runId=ulid(),frozen:Candidate[]=[{kinds:['too_long'],refs:[ref(full[0]!)],evidence:{},check_kind:'too_long'},{kinds:['possible_conflict'],refs:[ref(full[0]!),ref((await sources(reader,a,[other]))[0]!)],evidence:{screening:'legacy_frozen'},check_kind:'semantic'}];
 await t.pool.query("INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,snapshot,candidates) VALUES($1,$2,'2026-11-02','Asia/Shanghai',$3,$4,$5)",[runId,a,config.version,JSON.stringify({config}),JSON.stringify(frozen)]);
 await w.tick();expect(calls).toBe(0);expect((await t.pool.query('SELECT status FROM memory_check_run_v2 WHERE id=$1',[runId])).rows[0].status).toBe('completed');expect(await pending()).toHaveLength(0);
 const run=(await t.pool.query('SELECT * FROM memory_check_run_v2 WHERE id=$1',[runId])).rows[0] as CheckRun;expect(await t.db.transaction(db=>s.publish(db,run,frozen[0]!,now))).toBe('duplicate');
 const recalled=await m.recall({agentId:a,conversationId:'fixture',triggerText:'无关',modeConfig:{},toolDeclarations:[]});expect(recalled.items.filter(x=>ids.includes(x.id))).toHaveLength(4);
 const b=(await new ActorRepository(t.db).create({slug:'fixture-other-anchors',name:'另一伙伴'})).id;expect(await sources(reader,b,ids)).toEqual([]);
});
it('Inspector planning itself refuses a protected pair from a historical snapshot and never refreshes its old todo',async()=>{
 await inspector();const anchor=(await m.anchors(a))[0]!;await t.pool.query("UPDATE managed_memory SET content='虚构固定资料内容' WHERE id=$1",[anchor.id]);const normal=await memory('普通对照内容');
 const all=await sources(reader,a,[anchor.id,normal],true),c:Candidate={kinds:['possible_conflict'],refs:all.map(ref),evidence:{basis:'旧的待办依据'},check_kind:'semantic'};
 expect(await planInspector(new MemoryRetrievalService(t.db),await s.config(a),[c],all)).toBeNull();
 await enable();midnightNow();await w.tick();const run=await latest(),id=ulid();
 await t.pool.query("INSERT INTO memory_todo_v2(id,agent_id,run_id,issue_key,kinds,memory_refs,evidence,fingerprint,created_day) VALUES($1,$2,$3,$4,$5,$6,$7,'historical-fixture','2026-11-02')",[id,a,run.id,c.refs.map(r=>r.id).sort().join(':'),JSON.stringify(c.kinds),JSON.stringify(c.refs),JSON.stringify(c.evidence)]);
 const before=(await t.pool.query('SELECT * FROM memory_todo_v2 WHERE id=$1',[id])).rows[0];expect(await t.db.transaction(db=>s.publish(db,run,c,now))).toBe('duplicate');expect((await t.pool.query('SELECT * FROM memory_todo_v2 WHERE id=$1',[id])).rows[0]).toEqual(before);
});
it('filters protected relationship and ready-vector neighbors before their LIMIT while ordinary MANUAL/ALWAYS sources remain checkable',async()=>{
 await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2; ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');await t.pool.query('GRANT SELECT ON memory_embedding_value_v2 TO '+pg.escapeIdentifier(readerRole));
 const anchorIds=(await m.anchors(a)).map(m=>m.id);await t.pool.query("UPDATE managed_memory SET content='虚构四张资料' WHERE id=ANY($1::text[])",[anchorIds]);
 const x=await memory('虚构正常甲',false,['独立甲']),y=await memory('虚构正常乙',false,['独立乙']);await t.pool.query("UPDATE managed_memory SET read_policy=CASE WHEN id=$1 THEN 'MANUAL' ELSE 'ALWAYS' END WHERE id=ANY($2::text[])",[x,[x,y]]);
 expect(await sources(reader,a,[x,y])).toHaveLength(2);await t.pool.query("UPDATE managed_memory SET read_policy='RECALL' WHERE id=ANY($1::text[])",[[x,y]]);
 await t.pool.query("INSERT INTO memory_relation_v2(id,agent_id,from_memory_id,to_memory_id,kind,from_version,to_version,source,reason) VALUES($1,$2,$3,$4,'continues',1,1,'fixture','虚构边')",[ulid(),a,x,anchorIds[0]]);
 await t.pool.query("INSERT INTO memory_function_model_v2(purpose,selection,verified_fingerprint,verified_dimensions) VALUES('embedding','{}','fictional-anchor-index',3)");
 for(const id of[...anchorIds,x,y]){const row=(await sources(reader,a,[id],true))[0]!;const p=await projection(t.db,a,id)??{version:row.version,append_epoch:row.append_epoch,hash:row.content_hash};await t.pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) VALUES($1,$2,$3,$4,$5,'fictional-anchor-index',3,'ready')",[a,id,p.version,p.append_epoch,p.hash]);await t.pool.query("INSERT INTO memory_embedding_value_v2(agent_id,memory_id,fingerprint,embedding) VALUES($1,$2,'fictional-anchor-index','[1,0,0]')",[a,id]);}
 await enable({old_quota:0,long_quota:0});
 const cfg=await s.config(a),result=await reader.transaction(tx=>selectCandidates(tx,a,cfg,'2026-11-03'));
 expect(result.items.flatMap(c=>c.refs.map(r=>r.id)).sort()).toEqual([x,y].sort());
 const {recallCandidate}=await import('../src/memory-retrieval/candidates.js');for(const id of anchorIds)expect(await recallCandidate(t.db,a,id)).toBeNull();
});

it('screens ten complete individual memories and publishes only returned IDs alongside four old todos',async()=>{
 await inspector();
 await enable();
 for(let i=0;i<4;i++)await memory('旧记忆'+i,true);
 for(let i=0;i<5;i++)await memory('长'.repeat(851)+i);
 for(let i=0;i<5;i++)await memory('随机'+i);
 runtime=async(input,_signal,before)=>{
  const payload=JSON.parse(input.prompt) as {memories:Array<{id:string;body:string}>};
  expect(payload.memories).toHaveLength(10);
  expect(payload.memories.filter(m=>m.body.length===852)).toHaveLength(5);
  await before();
  calls++;
  return{text:JSON.stringify({todo_memory_ids:[payload.memories[0]!.id]}),finish_reason:'stop',output_tokens:12,reasoning_tokens:null};
 };
 midnightNow();await w.tick();
 expect(calls).toBe(1);
 expect((await latest()).status).toBe('completed');
 const todos=await pending();
 expect(todos.filter(t=>t.kinds.includes('stale_review'))).toHaveLength(4);
 expect(todos.filter(t=>t.kinds.includes('mixed_events'))).toHaveLength(1);
});

it('draws fresh todos across days and starts cooldown only upon completion',async()=>{
 await enable(); const id=await memory('跨日待办',true);
 midnightNow();await w.tick();
 const [first]=await pending();expect(first).toBeDefined();
 now=new Date(now.getTime()+86400000);await w.tick();
 expect((await latest()).candidates.flatMap(c=>c.refs.map(r=>r.id))).toContain(id);
 const [today]=await pending();expect(today).toBeDefined();expect(today!.id).not.toBe(first!.id);
 expect((await s.todo(a,first!.id)).status).toBe('expired');
 await expect(s.get(a,first!.id,true)).rejects.toThrow('待办不存在');
 await t.pool.query("UPDATE memory_todo_v2 SET created_day=(now() AT TIME ZONE 'Asia/Shanghai')::date WHERE id=$1",[today!.id]);
 const visible=await s.list(a,{},true);
 expect(visible.items.map(t=>t.id)).toEqual([today!.id]);
 expect((await s.get(a,today!.id,true)).todo.id).toBe(today!.id);
 await expect(s.resolve(a,{id:first!.id,expected_version:1,outcome:'kept',reason:'完成',operation_key:ulid(),memory_versions:[{id,version:1}]},'tool:fixture',true)).rejects.toThrow('待办不存在');
 await t.pool.query('UPDATE memory_todo_v2 SET created_day=$1::date WHERE id=$2',[localDay(now,'Asia/Shanghai'),today!.id]);
 const finished=new Date(now);
 await resolve(today!.id);
 await t.pool.query('UPDATE memory_todo_v2 SET resolved_at=$1 WHERE id=$2',[finished,today!.id]);
 for(const days of [13,14]){
  now=new Date(finished.getTime()+days*86400000);await w.tick();
  expect((await latest()).candidates.some(c=>c.refs.some(r=>r.id===id))).toBe(days===14);
 }
});

it('applies daily edits, split and hard delete, retaining the original ID and timestamp',async()=>{
 await enable();const id=await memory('原始记录',true);
 midnightNow();await w.tick();
 const [todo]=await pending();
 const reset=async()=>{const [live]=await sources(t.db,a,[id]);await t.pool.query("UPDATE memory_todo_v2 SET status='pending',created_day=(now() AT TIME ZONE 'Asia/Shanghai')::date,memory_refs=$2::jsonb WHERE id=$1",[todo!.id,JSON.stringify([ref(live!)])]);};
 const timestamp=(await m.get(a,id)).created_at;
 for(let n=1;n<=4;n++){await reset();await s.apply(a,{id:todo!.id,action:'update',content:'新版'+n});}
 expect((await t.pool.query('SELECT old_content FROM memory_revision_v03 WHERE memory_id=$1 ORDER BY old_content',[id])).rows.map(r=>r.old_content)).toEqual(['新版1','新版2','新版3']);
 const current=await m.toolGet(a,{id});expect(current).toMatchObject({id,content:'新版4',created_at:timestamp});expect(current).not.toHaveProperty('revisions');
 await reset();await s.apply(a,{id:todo!.id,action:'split',parts:[{title:'一',content:'甲'},{title:'二',content:'乙',related:true}]});
 expect(await m.relations(a,[id])).toHaveLength(1);
 await reset();await s.apply(a,{id:todo!.id,action:'delete'});
 for(const [table,key] of [['managed_memory','id'],['memory_revision_v03','memory_id'],['memory_append_v03','memory_id'],['memory_mutation_v03','memory_id']])expect((await t.pool.query('SELECT 1 FROM '+table+' WHERE '+key+'=$1',[id])).rowCount).toBe(0);
});

it('carries fragmented SSE through selection and persistence, and records the failed stage without retaining model text',async()=>{
 const id=await memory('虚构测试材料');
 const retrieval=await inspector();
 await enable({old_quota:0,long_quota:0});midnightNow();
 let answer=JSON.stringify({todo_memory_ids:[id]});
 let providerError=false;
 const registry=new RuntimeRegistry();
 registry.register('openai-compatible',()=>new OpenRouterRuntime({
  apiKey:'fixture',model:'fictional-inspector',fetchImpl:async()=>{
   const frame=(payload:unknown)=>'data: '+JSON.stringify(payload)+'\r\n\r\n';
   const content=providerError?frame({error:{code:502,message:'private-fixture-upstream-text'}}):
    [answer.slice(0,9),answer.slice(9)].map(text=>frame({choices:[{delta:{content:text}}]})).join('')+
    frame({choices:[{delta:{},finish_reason:'stop'}]});
   const bytes=new TextEncoder().encode(': comment\r\n\r\n'+content+'data: [DONE]\r\n\r\n');
   return new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}),{headers:{'content-type':'text/event-stream'}});
  }
 }));
 runtime=inspectorRuntime(retrieval,()=>registry);
 await w.tick();
 expect(await latest()).toMatchObject({status:'completed',metrics:{finish_reason:'stop',delta_count:2,transport_completion:'done'}});
 expect(await pending()).toMatchObject([{kinds:['mixed_events']}]);
 async function nextDay(){now=new Date(now.getTime()+86400000);await memory('虚构新候选');await w.tick();return latest();}
 answer='not-json private-fixture-body';
 let run=await nextDay();
 expect(run).toMatchObject({status:'failed',requests:1,error_code:'inspector_invalid_json',semantic_result:null,metrics:{last_failure:{stage:'validate_result',finish_reason:'stop',delta_count:2}}});
 expect(JSON.stringify(run.metrics)).not.toContain('private-fixture-body');
 providerError=true;
 run=await nextDay();
 expect(run).toMatchObject({error_code:'inspector_generation_error',metrics:{last_failure:{stage:'stream',generation_error:{code:'provider_error'}}}});
 expect(JSON.stringify(run.metrics)).not.toContain('private-fixture-upstream-text');
 providerError=false;answer='{"todo_memory_ids":[]}';
 // Inject failure only on saving the semantic result; the diagnostic write must still succeed.
 await t.pool.query("CREATE FUNCTION fixture_reject_result() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private-fixture-db'; END $$; CREATE TRIGGER fixture_reject_result BEFORE UPDATE OF semantic_result ON memory_check_run_v2 FOR EACH ROW EXECUTE FUNCTION fixture_reject_result()");
 try {
  run=await nextDay();
  expect(run).toMatchObject({error_code:'inspector_save_result_failed',semantic_result:null,metrics:{last_failure:{stage:'save_result',sqlstate:'P0001'}}});
  expect(JSON.stringify(run.metrics)).not.toContain('private-fixture-db');
 }finally{await t.pool.query('DROP TRIGGER fixture_reject_result ON memory_check_run_v2; DROP FUNCTION fixture_reject_result()');}
 // A failed todo transaction rolls back only publication, retaining the validated result.
 const fresh=await memory('虚构待发布记忆');answer=JSON.stringify({todo_memory_ids:[fresh]});
 await t.pool.query("CREATE FUNCTION fixture_reject_todo() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private-fixture-db'; END $$; CREATE TRIGGER fixture_reject_todo BEFORE INSERT ON memory_todo_v2 FOR EACH ROW EXECUTE FUNCTION fixture_reject_todo()");
 try {
  run=await nextDay();
  expect(run).toMatchObject({error_code:'inspector_publish_todos_failed',requests:1,metrics:{last_failure:{stage:'publish_todos',sqlstate:'P0001'}}});
  expect(run.semantic_result).toMatchObject({issues:[{kinds:['mixed_events']}]});
 }finally{await t.pool.query('DROP TRIGGER fixture_reject_todo ON memory_todo_v2; DROP FUNCTION fixture_reject_todo()');}

});
