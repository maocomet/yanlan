import {it,expect} from 'vitest';
import {createTestDb,resolveTestDatabaseUrl} from './helpers/test-db.js';
import {buildApp} from '../src/server/app.js';
import {loadConfig} from '../src/config/load.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {randomBytes} from 'node:crypto';
import {RuntimeRegistry} from '../src/runtime/registry.js';
import {ExternalRuntimeChatRuntime} from '../src/runtime/external-adapter-runtime.js';
import {UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,ExternalRuntimeConfigRepository,RuntimeConfigRepository,GenerationRepository}from'../src/repository/index.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {CcSessionCoordinator} from '../src/cc-worker/session-coordinator.js';
import {TransactionManager} from '../src/db/db.js';
import {selectCcPromptMessages,serializeCcContext} from '../src/cc-worker/server.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {SEARCH,TOOL} from '../src/toolbox/core.js';
import {BridgeGenerationRegistry} from '../src/mcp-bridge/generation-registry.js';
import {PrivateToolRuntimeService} from '../src/mcp-bridge/service.js';
import type {ExternalGenerateRequest} from '../src/external/protocol.js';
import type {FrozenCcSessionPlan} from '../src/cc-worker/session-coordinator.js';
it('Claude toolbox uses the existing Bridge, separates new/resume/fork, and reconstructs compact discovery history',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();
 const user=await new UserAccountRepository(t.db).create({username:'fictional-skills-cc',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const actor=await new ActorRepository(t.db).create({name:'虚构 Claude 伙伴',slug:'fictional-skills-cc'});await new AgentProfileRepository(t.db).upsert({agentId:actor.id,systemPrompt:'fictional persona',userManaged:{configuration_state:'ready'}});
 const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional Worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional-only'});
 await new RuntimeConfigRepository(t.db).create({agentId:actor.id,runtimeType:'external',externalRuntimeConfigId:external.id,model:'claude-sonnet-4-6',params:{adapter:'claude-code'},capabilities:{tools:true}});
 const memory=new ManagedMemoryService(t.db);await memory.saveSettings(actor.id,{memory:'managed',tools:{},toolbox:{memory_search:true}});const pc=await new (await import('../src/repository/provider-connection.js')).ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'fictional search',baseUrl:'https://fixture.invalid/v1',keyRef:'fictional',apiKeyCiphertext:'fictional-ciphertext'});await new (await import('../src/repository/provider-model.js')).ProviderModelRepository(t.db).upsertMany(pc.id,[{modelId:'fictional-search'}],new Date());await new (await import('../src/toolbox/service.js')).ToolboxService(t.db,{resolveTools:async()=>[],runSearch:async()=>''}).save(user.id,{connection_id:pc.id,model:'fictional-search'},0);let cid=(await new ConversationRepository(t.db).create({agentId:actor.id})).id;
 const bridge=new BridgeGenerationRegistry(),calls=new PrivateToolRuntimeService({registry:bridge}),coordinator=new CcSessionCoordinator(new TransactionManager(t.db));
 const wires:Array<ExternalGenerateRequest&{params:{cc_session:FrozenCcSessionPlan}}>=[];let session='fictional-native-0',round=0;
 const registry=new RuntimeRegistry().register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(url,init)=>{
  if(String(url).endsWith('/tool-results'))return Response.json({ok:true});
  const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(wire.params.cc_session.mode!=='resume')session='fictional-native-'+round;
  // Simulate Claude calling only its existing strict Yanlan MCP Bridge, never native CLI Skill/file tools.
  const listed=calls.list(wire.generation_id,actor.id);expect(JSON.stringify(listed)).not.toContain('toolbox_catalog');
  const query=await calls.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'search-'+round,toolName:SEARCH.name,arguments:{query:'find fictional memory'}});expect(query.status).toBe('completed');const candidate=(query.result as {candidates:Array<{tool_id:string;version:string}>}).candidates[0]!;
  const args={tool_id:candidate.tool_id,version:candidate.version};
  if(round===1)expect((await calls.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'describe-'+round,toolName:TOOL.name,arguments:{...args,action:'describe'}})).status).toBe('completed');
  expect((await calls.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'execute-'+round,toolName:TOOL.name,arguments:{...args,action:'execute',arguments:{query:'fictional'}}})).status).toBe('completed');
  const frame=(event:string,data:unknown)=>`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response(frame('started',{cc_session_id:session})+frame('message.started',{external_message_id:'answer-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'answer-'+round,delta:'fictional skill reply'})+frame('message.completed',{external_message_id:'answer-'+round,role:'assistant',content:'fictional skill reply',seq:1})+frame('done',{external_message_ids:['answer-'+round],usage:{}}),{headers:{'content-type':'text/event-stream'}});
 }}));
 const app=buildApp({db:t.db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'}),secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry,bridgeRegistry:bridge,toolboxSearchRunner:async()=>JSON.stringify({status:'found',tool_ids:['memory_search']})});
 async function call(method:'POST',path:string,payload:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(300);return r.json();}
 async function generate(text:string){const m=(await call('POST',`/conversations/${cid}/messages`,{content:text})).message;const gid=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status,{timeout:15000}).toBe('completed');return gid as string;}
 try{
  await generate('find fictional memory');expect(wires[0]!.params.cc_session.mode).toBe('new');expect(JSON.stringify(wires[0]!.tools)).not.toContain('toolbox_catalog');
  await generate('continue same session');expect(wires[1]!.params.cc_session.mode).toBe('resume');
  const resumed=selectCcPromptMessages(wires[1]!.messages,{mode:'resume',sessionId:wires[1]!.params.cc_session.requestedSessionId!});expect(resumed.length).toBeLessThan(wires[1]!.messages.length);
  await memory.saveSettings(actor.id,{memory:'managed',tools:{},toolbox:{memory_search:true,memory_get:true}});await generate('config change rebuild');expect(wires[2]!.params.cc_session.mode).toBe('new');
  const restored=serializeCcContext(selectCcPromptMessages(wires[2]!.messages,{mode:'new'}));expect(restored).toContain('schema_loaded');expect(restored).not.toContain('匹配标题、当前正文');
  const source=cid;cid=(await call('POST','/conversations',{agent_id:actor.id,forked_from_conversation_id:source})).conversation.id;await generate('forked conversation');expect(wires[3]!.params.cc_session.mode).toBe('fork');
  expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='toolbox_tool' AND arguments->>'action'='describe'")).rows[0].n).toBe(1);
  expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_search' AND status='completed'")).rows[0].n).toBe(4);
 }finally{await app.close();await t.pool.end();}
});
