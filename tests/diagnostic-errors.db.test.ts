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
