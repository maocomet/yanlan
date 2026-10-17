import {beforeAll,afterAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {buildApp} from '../src/server/app.js';
import {ActorRepository,ConversationRepository,MessageRepository,GenerationRepository,GenerationEventRepository,GenerationMessageLinkRepository,GenerationUsageRepository} from '../src/repository/index.js';
let t:TestDb,app:Awaited<ReturnType<typeof buildApp>>,cid:string,gid:string,first:string,last:string;
const executor=vi.fn(),headers={authorization:'Bearer fictional-only'};
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});
afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();executor.mockClear();
 const actor=await new ActorRepository(t.db).create({name:'fictional',slug:'fictional'});
 cid=(await new ConversationRepository(t.db).create({agentId:actor.id})).id;
 gid=(await new GenerationRepository(t.db).create({conversationId:cid,runtimeSnapshot:{runtime_type:'external'},systemPromptSnapshot:'',status:'completed'})).id;
 const messages=new MessageRepository(t.db),links=new GenerationMessageLinkRepository(t.db);
 for(let i=1;i<=2;i++){
  const m=await messages.create({conversationId:cid,conversationSeq:i,authorKind:'ai',role:'assistant',content:'fictional reply '+i});
  await links.create({generationId:gid,messageId:m.id,direction:'output',seqInGeneration:i,isTrigger:false,roleSnapshot:'assistant',contentSnapshot:m.content});
  if(i===1)first=m.id;else last=m.id;
 }
 await new GenerationUsageRepository(t.db).upsert({generationId:gid,inputTokens:60000,outputTokens:101,cacheReadTokens:59900,accuracy:'official'});
 const events=new GenerationEventRepository(t.db);
 for(const [eventType,payload] of [['message.started',{message_id:last}],['reasoning.delta',{message_id:last,delta:'fictional public summary'}],['text.delta',{message_id:last,delta:'fictional reply'}]] as const)await events.appendNext(gid,eventType,payload);
 app=await buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,maxRequestBodyBytes:1048576,authToken:'fictional-only'},generationExecutor:executor});
});
afterEach(async()=>app.close());
it('pages persisted real events in order without invoking a model; supports cursors/replay',async()=>{
 const a=await app.inject({url:`/api/v1/generations/${gid}/events?after_seq=0&limit=2`,headers});
 expect(a.statusCode).toBe(200);expect(a.json().events.map((e:{seq:number})=>e.seq)).toEqual([1,2]);expect(a.json().has_more).toBe(true);
 const b=await app.inject({url:`/api/v1/generations/${gid}/events?after_seq=2&limit=2`,headers});
 expect(b.json().events.map((e:{type:string})=>e.type)).toEqual(['text.delta']);expect(b.json().has_more).toBe(false);expect(executor).not.toHaveBeenCalled();
 expect(a.headers['cache-control']).toContain('no-store');
});
it('requires authentication and validates bounded page parameters',async()=>{
 expect((await app.inject({url:`/api/v1/generations/${gid}/events`})).statusCode).toBe(401);
 for(const q of ['after_seq=-1','limit=201','after_seq=not-a-number'])expect((await app.inject({url:`/api/v1/generations/${gid}/events?${q}`,headers})).statusCode).toBe(400);
});
it('restores official usage only on the final output, without duplicating generation totals',async()=>{
 const response=await app.inject({url:`/api/v1/conversations/${cid}/messages`,headers});expect(response.statusCode).toBe(200);
 const rows=response.json().messages;
 expect(rows.find((m:{id:string})=>m.id===first).usage).toBeUndefined();
 expect(rows.find((m:{id:string})=>m.id===last).usage).toMatchObject({input_tokens:60000,output_tokens:101,cache_read_tokens:59900});
 expect(rows.find((m:{id:string})=>m.id===last).generation_id).toBe(gid);
});

it('discovers active external generation without preferences or API last-turn and without executing it',async()=>{
 const path=`/api/v1/conversations/${cid}/generation-state`;
 expect((await app.inject({url:path})).statusCode).toBe(401);
 expect((await app.inject({url:path,headers})).json()).toEqual({active_generation:null});
 await new GenerationRepository(t.db).updateStatus(gid,'running');
 const found=await app.inject({url:path,headers});
 expect(found.json()).toEqual({active_generation:{generation_id:gid,status:'running'}});
 expect(found.headers['cache-control']).toContain('no-store');
 expect(executor).not.toHaveBeenCalled();
 expect((await app.inject({url:'/api/v1/conversations/fictional-missing/generation-state',headers})).statusCode).toBe(404);
});
