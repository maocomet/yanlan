import {beforeAll,beforeEach,afterEach,afterAll,it,expect,vi} from 'vitest';
import {createTestDb,resolveTestDatabaseUrl,type TestDb}from './helpers/test-db.js';
import {buildApp}from '../src/server/app.js';
import {loadConfig}from '../src/config/load.js';
import {InMemorySecretStore}from '../src/secret/SecretStore.js';
import {RuntimeRegistry}from '../src/runtime/registry.js';
import {OpenRouterRuntime}from '../src/runtime/openrouter/runtime.js';
import {ManagedMemoryService}from '../src/managed-memory/service.js';
import{UserAccountRepository,DeviceSessionRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';
import {randomBytes}from'node:crypto';
let t:TestDb,app:ReturnType<typeof buildApp>,s:ManagedMemoryService,cookie:string,agent:string,cid:string;
let wires:Array<{messages:Array<{role:string;content:unknown;tool_calls?:unknown[]}>}>;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();wires=[];s=new ManagedMemoryService(t.db);
 const u=await new UserAccountRepository(t.db).create({username:'fictional-context-owner',passwordHash:'unused-fixture-hash'});
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(u.id,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional-key',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{
  wires.push(JSON.parse(String(init?.body)));return new Response('data: '+JSON.stringify({choices:[{delta:{content:'fictional response'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry});
 agent=(await call('POST','/agents',{name:'虚构上下文伙伴',slug:'fictional-context'})).agent.id;
 const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'fictional',base_url:'https://fixture.example/v1',api_key:'fictional-key'})).provider_connection;
 await call('POST',`/provider-connections/${provider.id}/models/manual`,{model:'fixture-context',supports_tools:true});
 await call('PUT',`/agents/${agent}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fixture-context',params:{},capabilities:{tools:true}});
 await call('PUT',`/agents/${agent}/settings`,{memory:'managed',tools:{}});await call('POST',`/agents/${agent}/configuration/complete`,{});
 cid=(await call('POST','/conversations',{agent_id:agent})).conversation.id;
});afterEach(async()=>{vi.restoreAllMocks();await app?.close();});
async function call(method:'GET'|'POST'|'PUT',url:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+url,headers:{cookie},payload:payload as never});if(r.statusCode>=400)throw Error(`${method} ${url} ${r.statusCode}: ${r.body}`);return r.json();}
async function generate(content:string){const m=(await call('POST',`/conversations/${cid}/messages`,{content})).message;
 const g=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[g])).rows[0].status,{timeout:10000}).toBe('completed');return {gid:g,mid:m.id};}
it('initializes ALWAYS once and reconstructs second-round frozen RECALL through five actual provider requests',async()=>{
 const anchor=(await s.anchors(agent))[0]!;await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:'fictional-always-v1'},'user:fixture');
 const memory=await s.mutate(agent,'create',{section:'DAILY',title:'virtual recall',content:'fictional-recall-v1',keywords:['pebble'],read_policy:'RECALL'},'user:fixture')as{id:string;version:number};
 const ensure=vi.spyOn(ManagedMemoryService.prototype,'ensureFixed');
 expect((await t.pool.query('SELECT memory_initialization FROM conversation WHERE id=$1',[cid])).rows[0].memory_initialization).toBeNull();
 await generate('round one');await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version+1,content:'fictional-always-v2'},'user:fixture');
 const second=await generate('round two pebble');await s.mutate(agent,'update',{id:memory.id,expected_version:memory.version,content:'fictional-recall-v2'},'user:fixture');
 await generate('round three');await generate('round four');await generate('round five pebble');
 expect(ensure).toHaveBeenCalledTimes(1);expect(wires).toHaveLength(5);
 for(const wire of wires){const text=JSON.stringify(wire);expect(text).toContain('fictional-always-v1');expect(text).not.toContain('fictional-always-v2');expect(text.split('fictional-always-v1')).toHaveLength(2);}
 expect(JSON.stringify(wires[2])).toContain('fictional-recall-v1');expect(JSON.stringify(wires[3])).toContain('fictional-recall-v1');
 expect(JSON.stringify(wires[4])).toContain('fictional-recall-v2');expect(JSON.stringify(wires[4])).toContain('fictional-recall-v1');
 const secondSnapshot=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[second.gid])).rows[0].runtime_snapshot;
 expect(secondSnapshot.memory_recall.initializedThisGeneration).toBe(false);
 const publicView=await call('GET','/generations/'+second.gid);expect(JSON.stringify(publicView)).not.toContain('fictional-always-v1');expect(publicView.generation.runtime_snapshot.context_messages).toBeUndefined();
});
it('rolls back initialization with rejected or failing first generation and serializes concurrent first creation',async()=>{
 const m=(await call('POST',`/conversations/${cid}/messages`,{content:'fictional concurrent trigger'})).message;
 const invoke=()=>app.inject({method:'POST',url:`/api/v1/conversations/${cid}/generations`,headers:{cookie},payload:{message_ids:[m.id]}});
 const replies=await Promise.all([invoke(),invoke()]);expect(replies.filter(r=>r.statusCode===202)).toHaveLength(1);
 const init=(await t.pool.query('SELECT memory_initialization FROM conversation WHERE id=$1',[cid])).rows[0].memory_initialization;
 expect(init.generationId).toBe(replies.find(r=>r.statusCode===202)!.json().generation.generation_id);
});
