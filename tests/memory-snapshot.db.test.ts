import {beforeAll,beforeEach,afterEach,afterAll,it,expect}from'vitest';
import {createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,ConversationRepository,GenerationRepository,UserAccountRepository,DeviceSessionRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';
import{buildApp}from'../src/server/app.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{frozenMemoryView}from'../src/managed-memory/snapshot-route.js';
let t:TestDb,s:ManagedMemoryService,app:ReturnType<typeof buildApp>,a:string,cid:string,cookie:string,otherCookie:string,userId:string;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();s=new ManagedMemoryService(t.db);
 const users=new UserAccountRepository(t.db);const first=await users.create({username:'fictional-owner',passwordHash:'not-a-password-hash',createdAt:new Date('2020-01-01')});userId=first.id;
 // The real schema deliberately enforces one owner; never weaken it for a test.
 const sessions=new DeviceSessionService(new DeviceSessionRepository(t.db));
 cookie='yanlan_session='+(await sessions.issue(first.id,{})).token;otherCookie='yanlan_session=fictional-invalid-other-account';
 a=(await new ActorRepository(t.db).create({name:'虚构伙伴',slug:'snapshot-fixture'})).id;cid=(await new ConversationRepository(t.db).create({agentId:a})).id;
 await s.saveSettings(a,{memory:'managed',tools:{}});
 app=buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,authToken:'fixture-only',maxRequestBodyBytes:1048576}});
});afterEach(async()=>app?.close());
it('serves only frozen memory after current content changes, scoped to session, conversation and agent',async()=>{
 const m=(await s.anchors(a))[0]!;await s.mutate(a,'update',{id:m.id,expected_version:1,content:'fictional frozen secret'},'user:fixture');
 const frozen=await s.recall({agentId:a,conversationId:cid,triggerText:'fixture',modeConfig:{},toolDeclarations:[]});
 const gen=await new GenerationRepository(t.db).create({conversationId:cid,agentId:a,status:'completed',runtimeSnapshot:{memory_recall:{...frozen,initializedThisGeneration:true}},systemPromptSnapshot:'persona'+frozen.promptSections!.always});
 await s.mutate(a,'update',{id:m.id,expected_version:2,content:'later fictional secret'},'user:fixture');
 await expect(s.authorizeUser('fictional-other-account')).rejects.toThrow();
 const url=`/api/v1/conversations/${cid}/generations/${gen.id}/memory-snapshot`;
 expect((await app.inject({url})).statusCode).toBe(401);
 expect((await app.inject({url,headers:{cookie:otherCookie}})).statusCode).toBe(401);
 const r=await app.inject({url,headers:{cookie}});expect(r.statusCode).toBe(200);expect(r.headers['cache-control']).toBe('private, no-store');
 expect(r.body).not.toContain('fictional frozen secret');expect(r.json().memory.items[0]).not.toHaveProperty('content');expect(r.json().memory.items[0]).not.toHaveProperty('id');expect(r.body).not.toContain('later fictional secret');expect(r.json().memory.items[0].policy).toBe('ALWAYS');
 const other=(await new ConversationRepository(t.db).create({agentId:a})).id;
 expect((await app.inject({url:url.replace(cid,other),headers:{cookie}})).statusCode).toBe(404);
 const publicView=await app.inject({url:`/api/v1/generations/${gen.id}`,headers:{cookie}});
 expect(publicView.statusCode).toBe(200);expect(publicView.body).not.toContain('fictional frozen secret');
 expect(publicView.json().generation.runtime_snapshot.memory_recall.items[0].content).toBe('[redacted]');
});
it('retains authenticated owner controls for legacy pending opinion proposals',async()=>{
 const m=await s.mutate(a,'create',{section:'USER_OPINIONS',title:'虚构观点',content:'one',read_policy:'ALWAYS'},'user:fixture')as{id:string;version:number};
 const proposal={proposal_id:'fixture-legacy-opinion'};await t.pool.query("INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES($1,$2,$3,'user_opinion_proposal',$4::jsonb)",[proposal.proposal_id,a,m.id,JSON.stringify({action:'change_opinion',request:{id:m.id,expected_version:1,new_content:'two',reason:'旧提案',change_kind:'change'},source:'tool:legacy',base_snapshot:await s.get(a,m.id)})]);
 const url=`/api/v1/agents/${a}/memory-proposals/${proposal.proposal_id}/confirm`;
 expect((await app.inject({method:'POST',url,payload:{}})).statusCode).toBe(401);
 expect((await app.inject({method:'POST',url,headers:{cookie:otherCookie},payload:{}})).statusCode).toBe(401);
 expect((await app.inject({method:'POST',url,headers:{cookie,origin:'https://evil.fixture'},payload:{}})).statusCode).toBe(403);
 expect((await s.get(a,m.id)).content).toBe('one');
 expect((await app.inject({method:'POST',url,headers:{cookie},payload:{}})).statusCode).toBe(200);
 expect((await s.get(a,m.id)).content).toBe('two');
 expect((await s.history(a,m.id)).items[0]?.source).toBe('user:'+userId);
});
it('labels unavailable, disabled, unsupported and truncated historical snapshots without reading live data',()=>{
 expect(frozenMemoryView(undefined,'').status).toBe('unavailable');
 expect(frozenMemoryView({schemaVersion:9,items:[]},'').status).toBe('incompatible');
 expect(frozenMemoryView({schemaVersion:1,mode:'off',items:[]},'').status).toBe('disabled');
 const snapshot={schemaVersion:1,mode:'auto',status:'completed',toolName:'managed_memory',items:[{id:'fixture',policy:'RECALL',content:'complete tail that was not sent',truncated:false}],contextTruncated:true,renderedReference:'only submitted prefix',promptSections:{always:'',recall:'complete tail that was not sent'}};
 const view=frozenMemoryView(snapshot,'');expect(view.items).toEqual([]);expect(view).toMatchObject({status:'truncated',truncated:true});expect(view).not.toHaveProperty('partial_reference');expect(JSON.stringify(view)).not.toContain('complete tail');
});

it('returns only THIS round frozen titles and categories, never memory body, matching keywords or IDs',()=>{
 const raw={schemaVersion:1,mode:'auto',status:'completed',toolName:'managed_memory',initializedThisGeneration:false,items:[{id:'private-id',policy:'RECALL',title:'frozen title',section:'DAILY',content:'private-body',matchedKeyword:'private-key',memoryVersion:9}],renderedReference:'private-body',promptSections:{always:'',recall:'private-body'}};
 const view=frozenMemoryView(raw,'');expect(view.items).toEqual([{policy:'RECALL',title:'frozen title',section:'DAILY'}]);
 for(const secret of ['private-id','private-body','private-key','memoryVersion'])expect(JSON.stringify(view)).not.toContain(secret);
 const subsequent={...raw,items:[{id:'old-always',policy:'ALWAYS',title:'old init',section:'AI_PROFILE',content:'old'}],promptSections:{always:'\n[{"id":"old-always"}]',recall:''},renderedReference:undefined};
 expect(frozenMemoryView(subsequent,subsequent.promptSections.always).items).toEqual([]);
});
