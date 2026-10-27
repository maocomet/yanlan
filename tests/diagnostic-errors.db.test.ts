import {beforeAll,afterAll,beforeEach,afterEach,it,expect} from 'vitest';
import {buildApp} from '../src/server/app.js';
import {AppError} from '../src/errors/AppError.js';
import {ActorRepository,ConversationRepository,GenerationRepository}from'../src/repository/index.js';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
let t:TestDb,app:ReturnType<typeof buildApp>,headers:Record<string,string>;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();app=buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,maxRequestBodyBytes:1048576,authToken:'fixture-bootstrap'}});
 app.get('/api/v1/fixture-error',()=>{throw new AppError('database_error',{message:'PRIVATE SQL SECRET',technicalDetails:{code:'23503',private:'PRIVATE'}});});
 app.get('/api/v1/fixture-ok',()=>({ok:true}));
 await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:{authorization:'Bearer fixture-bootstrap'},payload:{username:'fictional',password:'fictional-password'}});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:'fictional',password:'fictional-password'}});headers={cookie:String(login.headers['set-cookie']).split(';')[0]};
});afterEach(async()=>app.close());
it('authenticated backend journal records error codes and SQLSTATE only, never success or private bodies',async()=>{
 expect((await app.inject({url:'/api/v1/diagnostics/errors'})).statusCode).toBe(401);
 await app.inject({url:'/api/v1/fixture-ok',headers});await app.inject({url:'/api/v1/fixture-error?token=SECRET',headers});
 const response=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toContain('no-store');
 const events=response.json().events;expect(events).toHaveLength(1);expect(events[0]).toMatchObject({code:'database_error',databaseCode:'23503',source:'backend',status:500});expect(JSON.stringify(events)).not.toMatch(/PRIVATE|SECRET|SQL|cookie|authorization/);expect(events[0].path).not.toContain('?');
});
it('background generation and MCP failures are readable after browser missed them, only machine metadata is selected',async()=>{
 const actor=await new ActorRepository(t.db).create({slug:'fixture',name:'fixture'}),conv=await new ConversationRepository(t.db).create({agentId:actor.id});
 const g=await new GenerationRepository(t.db).create({conversationId:conv.id,runtimeSnapshot:{secret:'PRIVATE'},systemPromptSnapshot:'PRIVATE',status:'failed'});
 await t.pool.query("UPDATE generation SET finished_at=now(),error_code='provider_error' WHERE id=$1",[g.id]);
 await t.pool.query("INSERT INTO tool_call(id,generation_id,call_seq,tool_name,tool_kind,arguments,result,error_code,status,finished_at) VALUES('fixture-tool',$1,1,'PRIVATE','mcp','{\"secret\":\"PRIVATE\"}','{\"body\":\"PRIVATE\"}','mcp_error','failed',now())",[g.id]);
 const r=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(r.statusCode).toBe(200);expect(r.json().events.map((e:{code:string})=>e.code).sort()).toEqual(['mcp_error','provider_error']);expect(r.body).not.toContain('PRIVATE');
 const again=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(again.json().events).toEqual(r.json().events);
});
it('keeps safe request details across a backend recreation without inventing model activity',async()=>{
 // Use the real rotation settings endpoint; the fictional partner deliberately has memory off.
 const actor=await new ActorRepository(t.db).create({slug:'fictional-off',name:'fictional'}),conv=await new ConversationRepository(t.db).create({agentId:actor.id});
 const r=await app.inject({method:'PUT',url:'/api/v1/agents/'+actor.id+'/rotation',headers,payload:{conversation_id:conv.id}});
 expect(r.statusCode).toBe(409);expect(r.json().error.user_message).toContain('尚未开启记忆');expect(r.json().error.diagnostic.reason).toBe('rotation_memory_disabled');
 const first=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(first.json().request_error_storage).toBe('persistent');expect(first.json().events[0].diagnostic.reason).toBe('rotation_memory_disabled');
 await app.close();app=buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,maxRequestBodyBytes:1048576,authToken:'fixture-bootstrap'}});
 const reload=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(reload.statusCode).toBe(200);expect(reload.json().events).toEqual(first.json().events);
 expect((await t.pool.query('SELECT count(*)::int n FROM generation')).rows[0].n).toBe(0);expect((await t.pool.query('SELECT count(*)::int n FROM rotation_task_v1')).rows[0].n).toBe(0);
});
it('a missing diagnostic store falls back to memory and recovers without breaking other requests',async()=>{
 await t.pool.query('ALTER TABLE diagnostic_error_v1 RENAME TO diagnostic_error_fixture_unavailable');
 try{expect((await app.inject({url:'/api/v1/fixture-error',headers})).statusCode).toBe(500);expect((await app.inject({url:'/api/v1/fixture-ok',headers})).statusCode).toBe(200);
 const r=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(r.json().request_error_storage).toBe('memory-only');expect(r.json().events).toHaveLength(1);
 }finally{await t.pool.query('ALTER TABLE diagnostic_error_fixture_unavailable RENAME TO diagnostic_error_v1');}
 const recovered=await app.inject({url:'/api/v1/diagnostics/errors',headers});expect(recovered.json().request_error_storage).toBe('persistent');expect(recovered.json().events).toHaveLength(1);
});
it('persistent retention prunes expired and excess diagnostic rows without touching chat history',async()=>{
 const owner=(await t.pool.query('SELECT id FROM user_account')).rows[0].id;
 await t.pool.query("INSERT INTO diagnostic_error_v1(id,owner_id,created_at,event) SELECT md5(i::text),$1,now()-interval '8 days','{}'::jsonb FROM generate_series(1,5)i",[owner]);
 await app.inject({url:'/api/v1/fixture-error',headers});await app.inject({url:'/api/v1/diagnostics/errors',headers});
 expect((await t.pool.query('SELECT count(*)::int n FROM diagnostic_error_v1')).rows[0].n).toBe(1);
 await t.pool.query("INSERT INTO diagnostic_error_v1(id,owner_id,created_at,event) SELECT md5(('recent'||i)::text),$1,now(),'{}'::jsonb FROM generate_series(1,405)i",[owner]);
 await app.inject({url:'/api/v1/fixture-error',headers});await app.inject({url:'/api/v1/diagnostics/errors',headers});
 expect((await t.pool.query('SELECT count(*)::int n FROM diagnostic_error_v1')).rows[0].n).toBe(400);
 expect((await t.pool.query('SELECT count(*)::int n FROM user_account')).rows[0].n).toBe(1);
});
