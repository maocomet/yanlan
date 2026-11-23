import{beforeAll,beforeEach,afterAll,it,expect}from'vitest';
import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,UserAccountRepository,DeviceSessionRepository}from'../src/repository/index.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{MemoryRelationService}from'../src/managed-memory/relations.js';
import{MemoryCheckService}from'../src/memory-checkup/service.js';
import{sources}from'../src/memory-checkup/sources.js';
import{ref,type CheckRun}from'../src/memory-checkup/types.js';
import{registerTodoTools}from'../src/memory-checkup/tools.js';
import{ToolRegistry}from'../src/tools/registry.js';
import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';import{DeviceSessionService}from'../src/auth/device-session.js';
import{ulid}from'../src/types/ulid.js';
let t:TestDb,agent:string,m:ManagedMemoryService,s:MemoryCheckService;
const body='FICTIONAL_WITHDRAWN_BODY_猫猫',append='FICTIONAL_WITHDRAWN_APPEND_灯塔',newBody='FICTIONAL_CHANGED_CURRENT_BODY',oldBasis='FICTIONAL_OLD_BASIS',resolution='FICTIONAL_OLD_RESOLUTION';
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();agent=(await new ActorRepository(t.db).create({slug:'fictional-todo-privacy',name:'虚构隐私边界'})).id;m=new ManagedMemoryService(t.db);await m.saveSettings(agent,{memory:'managed',tools:{}});s=new MemoryCheckService(t.db);});
async function seed(fixed=false){
 let mem:{id:string};if(fixed){mem=(await m.list(agent)).find(m=>m.fixed_slot==='AI_PROFILE')!;const current=await m.get(agent,mem.id);await m.mutate(agent,'update',{id:mem.id,expected_version:current.version,content:body},'user:fixture');}else{mem=await m.mutate(agent,'create',{section:'DAILY',title:'虚构来源标题',content:body,read_policy:'RECALL',keywords:['虚构']},'user:fixture')as{id:string};await m.mutate(agent,'append',{id:mem.id,expected_version:1,content:append},'user:fixture');}
 const peer=await m.mutate(agent,'create',{section:'DAILY',title:'虚构配对来源',content:'FICTIONAL_VALID_PEER',read_policy:'RECALL',keywords:['虚构']},'user:fixture')as{id:string};const row=ulid();await t.pool.query("INSERT INTO memory_check_run_v2(id,agent_id,target_day,timezone,config_version,status) VALUES($1,$2,(now() AT TIME ZONE 'Asia/Shanghai')::date,'Asia/Shanghai',0,'completed')",[row,agent]);const run=(await t.pool.query('SELECT *,target_day::text AS target_day FROM memory_check_run_v2 WHERE id=$1',[row])).rows[0]as CheckRun,ss=await sources(t.db,agent,[mem.id,peer.id],fixed);
 if(fixed){
 // Old fixed-card todos existed before exclusion; preserve this actual historical
 // fixture so clear/history privacy remains verified without creating a new one.
 await t.pool.query("INSERT INTO memory_todo_v2(id,agent_id,run_id,issue_key,kinds,memory_refs,evidence,fingerprint,created_day) VALUES($1,$2,$3,$4,'[\"possible_conflict\"]'::jsonb,$5,$6,'old-anchor-fixture',(now() AT TIME ZONE 'Asia/Shanghai')::date)",[ulid(),agent,run.id,ss.map(m=>m.id).sort().join(':'),JSON.stringify(ss.map(ref)),JSON.stringify({basis:oldBasis+' '+body,excerpts:[{id:mem.id,version:2,excerpt:body}]})]);
 }else await t.db.transaction(db=>s.publish(db,run,{kinds:['possible_conflict'],refs:ss.map(ref),evidence:{basis:oldBasis+' '+body,excerpts:[{id:mem.id,version:2,excerpt:fixed?body:append}]},check_kind:'semantic'},new Date()));const todo=(await s.list(agent,{status:'pending'})).items[0]!;await t.pool.query('UPDATE memory_todo_v2 SET resolution=$1::jsonb WHERE id=$2',[JSON.stringify({reason:resolution+' '+body}),todo.id]);return{mem,peer,todo};
}
it.each(['delete','supersede','update','clear']as const)('withholds withdrawn content and evidence after actual %s; current CAS can expire without modifying history',async action=>{
 const{mem,peer,todo}=await seed(action==='clear'),registry=new ToolRegistry();registerTodoTools(registry,s);const invoke=(name:string,args:unknown)=>registry.resolve(name)!.handler({toolName:name,arguments:args},{agentId:agent,toolCallId:ulid()});
 const live=(await invoke('get_memory_todo',{id:todo.id})).result as Awaited<ReturnType<MemoryCheckService['get']>>;expect(live.needs_revalidation).toBe(false);expect(JSON.stringify(live)).toContain(body);if(action!=='clear')expect(JSON.stringify(live)).toContain(append);
 if(action==='supersede')await new MemoryRelationService(t.db).mutate(agent,'split',{operation_key:ulid(),reason:'虚构拆分',id:mem.id,expected_version:2,retain_sources:false,parts:[{title:'虚构新章节甲',content:'虚构新内容甲',keywords:['虚构'],read_policy:'RECALL'},{title:'虚构新章节乙',content:'虚构新内容乙',keywords:['虚构'],read_policy:'RECALL'}]},'user:fixture');
 else await m.mutate(agent,action==='update'?'update':action,{id:mem.id,expected_version:2,...(action==='update'?{content:newBody}:{})},'user:fixture');
 const detail=(await invoke('get_memory_todo',{id:todo.id})).result as Awaited<ReturnType<MemoryCheckService['get']>>;expect(detail).toMatchObject({needs_revalidation:true,evidence_withheld:true,todo:{evidence:{}}});const source=detail.current_memories.find(x=>x.id===mem.id)!;expect(source.content_available).toBe(false);expect(source).not.toHaveProperty('excerpt');expect(source).not.toHaveProperty('truncated');expect(detail.current_memories.find(x=>x.id===peer.id)?.content_available).toBe(true);
 for(const secret of[body,append,newBody,oldBasis,resolution])expect(JSON.stringify(detail)).not.toContain(secret);expect(detail.todo).not.toHaveProperty('resolution');
 const args={id:todo.id,expected_version:detail.todo.version,memory_versions:detail.current_memories.map(m=>({id:m.id,version:m.version})),reason:'来源已经变化，明确关闭旧待办',operation_key:ulid()};await expect(invoke('resolve_memory_todo',{...args,outcome:'kept'})).rejects.toThrow('已变化');
 if(action==='delete'||action==='supersede')await expect(invoke('resolve_memory_todo',{...args,outcome:'handled'})).rejects.toThrow('已删除或被取代');
 await expect(invoke('resolve_memory_todo',{...args,memory_versions:args.memory_versions.map(x=>({...x,version:1})),outcome:'expired'})).rejects.toThrow();
 const before=await m.get(agent,mem.id,t.db,false,true),auditBefore=(await t.pool.query('SELECT count(*)::int n FROM memory_mutation_v03')).rows[0].n;expect((await invoke('resolve_memory_todo',{...args,outcome:'expired'})).result).toMatchObject({status:'expired'});expect(await m.get(agent,mem.id,t.db,false,true)).toEqual(before);expect((await t.pool.query('SELECT count(*)::int n FROM memory_mutation_v03')).rows[0].n).toBe(auditBefore);expect((await t.pool.query("SELECT count(*)::int n FROM memory_todo_event_v2 WHERE todo_id=$1 AND action='resolved'",[todo.id])).rows[0].n).toBe(1);
 // History is retained internally and only available through the existing explicit user history path.
 expect(JSON.stringify(await m.history(agent,mem.id,undefined,20))).toContain(body);const persisted=await s.todo(agent,todo.id);expect(JSON.stringify(persisted.evidence)).toContain(action==='clear'?body:append);
 const other=(await new ActorRepository(t.db).create({slug:'fictional-other-todo',name:'虚构其他伙伴'})).id;await expect(s.get(other,todo.id)).rejects.toThrow();await expect(invoke('get_memory_todo',{id:todo.id,include_history:true})).rejects.toThrow();
});
it('authenticated detail never returns inactive bodies, rejects anonymous requests and keeps explicit history isolated from tools',async()=>{
 const{mem,todo}=await seed();await m.mutate(agent,'delete',{id:mem.id,expected_version:2},'user:fixture');const user=await new UserAccountRepository(t.db).create({username:'fictional-todo-owner',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token,dir=await mkdtemp('/tmp/yanlan-todo-privacy-'),app=buildApp({db:t.db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});
 try{const url=`/api/v1/agents/${agent}/memory-todos/${todo.id}`,unauth=await app.inject({method:'GET',url});expect(unauth.statusCode).toBe(401);const res=await app.inject({method:'GET',url:url+'?include_history=true',headers:{cookie}});expect(res.statusCode,res.body).toBe(200);expect(res.headers['cache-control']).toContain('no-store');expect(res.json().needs_revalidation).toBe(true);for(const secret of[body,append,oldBasis,resolution])expect(res.body).not.toContain(secret);expect((await app.inject({method:'GET',url:`/api/v1/agents/${agent}/memories/${mem.id}/history`})).statusCode).toBe(401);const history=await app.inject({method:'GET',url:`/api/v1/agents/${agent}/memories/${mem.id}/history`,headers:{cookie}});expect(history.statusCode,history.body).toBe(200);expect(history.body).toContain(body);
 }finally{await app.close();await rm(dir,{recursive:true,force:true});}
});

it('same-version legacy content changes still redact by hash and preserve the ability to expire',async()=>{
 const{mem,todo}=await seed();await t.pool.query('UPDATE managed_memory SET content=$1 WHERE id=$2',[newBody,mem.id]);const detail=await s.get(agent,todo.id);expect(detail.needs_revalidation).toBe(true);expect(detail.current_memories.find(m=>m.id===mem.id)).toMatchObject({version:2,content_available:false,revalidation_reason:'content_changed'});for(const secret of[body,append,newBody,oldBasis,resolution])expect(JSON.stringify(detail)).not.toContain(secret);
 const args={id:todo.id,expected_version:detail.todo.version,memory_versions:detail.current_memories.map(m=>({id:m.id,version:m.version})),operation_key:ulid(),reason:'旧格式来源正文哈希已变化'};await expect(s.resolve(agent,{...args,outcome:'kept'},'user:fixture')).rejects.toThrow();await expect(s.resolve(agent,{...args,outcome:'handled'},'user:fixture')).rejects.toThrow();expect(await s.resolve(agent,{...args,outcome:'expired'},'user:fixture')).toMatchObject({status:'expired'});
});
