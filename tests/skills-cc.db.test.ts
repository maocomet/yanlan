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
import {SkillService} from '../src/skills/service.js';
import {packageFiles} from '../src/skills/package.js';
import {skillDocument} from './helpers/skill-zip.js';
import {BridgeGenerationRegistry} from '../src/mcp-bridge/generation-registry.js';
import {PrivateToolRuntimeService} from '../src/mcp-bridge/service.js';
import type {ExternalGenerateRequest} from '../src/external/protocol.js';
import type {FrozenCcSessionPlan} from '../src/cc-worker/session-coordinator.js';
import type {RuntimeSnapshot} from '../src/chat/types.js';
it('Claude new/resume/rebuild/fork use the same generation-bound Skill Bridge and retain versioned tool history without native Skills',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();
 const user=await new UserAccountRepository(t.db).create({username:'fictional-skills-cc',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const actor=await new ActorRepository(t.db).create({name:'虚构 Claude 伙伴',slug:'fictional-skills-cc'});await new AgentProfileRepository(t.db).upsert({agentId:actor.id,systemPrompt:'fictional persona',userManaged:{configuration_state:'ready'}});
 const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional Worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional-only'});
 await new RuntimeConfigRepository(t.db).create({agentId:actor.id,runtimeType:'external',externalRuntimeConfigId:external.id,model:'claude-sonnet-4-6',params:{adapter:'claude-code'},capabilities:{tools:true}});
 const skillService=new SkillService(t.db),skill=(await skillService.install(user.id,packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument('fictional-novel','CC-FROZEN-FICTIONAL-SKILL-BODY'))}]),{type:'upload'},'fixture','127.0.0.1')).skill;
 await skillService.grant(user.id,actor.id,skill.id,true,'fixture','127.0.0.1');let cid=(await new ConversationRepository(t.db).create({agentId:actor.id})).id;
 const bridge=new BridgeGenerationRegistry(),calls=new PrivateToolRuntimeService({registry:bridge}),coordinator=new CcSessionCoordinator(new TransactionManager(t.db));
 const wires:Array<ExternalGenerateRequest&{params:{cc_session:FrozenCcSessionPlan}}>=[];let session='fictional-native-0',round=0;
 const registry=new RuntimeRegistry().register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(url,init)=>{
  if(String(url).endsWith('/tool-results'))return Response.json({ok:true});
  const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(wire.params.cc_session.mode!=='resume')session='fictional-native-'+round;
  // Simulate Claude calling only its existing strict Yanlan MCP Bridge, never native CLI Skill/file tools.
  if(calls.list(wire.generation_id,actor.id).some(t=>t.name==='skill_read')){
   const result=await calls.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'native-skill-'+round,toolName:'skill_read',arguments:{skill_id:skill.id}});expect(result.status).toBe('completed');
  }
  const frame=(event:string,data:unknown)=>`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response(frame('started',{cc_session_id:session})+frame('message.started',{external_message_id:'answer-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'answer-'+round,delta:'fictional skill reply'})+frame('message.completed',{external_message_id:'answer-'+round,role:'assistant',content:'fictional skill reply',seq:1})+frame('done',{external_message_ids:['answer-'+round],usage:{}}),{headers:{'content-type':'text/event-stream'}});
 }}));
 const app=buildApp({db:t.db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'}),secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry,bridgeRegistry:bridge});
 async function call(method:'POST',path:string,payload:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(300);return r.json();}
 async function generate(text:string){const m=(await call('POST',`/conversations/${cid}/messages`,{content:text})).message;const gid=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status,{timeout:15000}).toBe('completed');return gid as string;}
 try{
  await generate('小克，用小说 Skill');expect(wires[0]!.params.cc_session.mode).toBe('new');expect(JSON.stringify(wires[0]!.tools)).not.toContain('skill_catalog');
  await generate('同一会话继续');expect(wires[1]!.params.cc_session.mode).toBe('resume');
  const resumed=selectCcPromptMessages(wires[1]!.messages,{mode:'resume',sessionId:wires[1]!.params.cc_session.requestedSessionId!});expect(resumed.length).toBeLessThan(wires[1]!.messages.length);
  await skillService.configure(user.id,skill.id,false,'fixture','127.0.0.1');const rebuilt=await generate('改变授权后的会话重建');expect(wires[2]!.params.cc_session.mode).toBe('new');
  expect(serializeCcContext(selectCcPromptMessages(wires[2]!.messages,{mode:'new'}))).toContain('CC-FROZEN-FICTIONAL-SKILL-BODY');
  const snapshot=(await new GenerationRepository(t.db).findById(rebuilt))!.runtimeSnapshot as RuntimeSnapshot;expect(snapshot.cc?.previousBinding?.ccSessionId).toBe('fictional-native-1');
  await skillService.configure(user.id,skill.id,true,'fixture','127.0.0.1');await generate('重新允许 Skill');expect(wires[3]!.params.cc_session.mode).toBe('new');
  const source=cid;cid=(await call('POST','/conversations',{agent_id:actor.id,forked_from_conversation_id:source})).conversation.id;await generate('分叉后使用 Skill');expect(wires[4]!.params.cc_session.mode).toBe('fork');
  expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='skill_read' AND status='completed'")).rows[0].n).toBe(4);
 }finally{await app.close();await t.pool.end();}
});
