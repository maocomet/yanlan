import{BridgeGenerationRegistry}from'../src/mcp-bridge/generation-registry.js';
import{PrivateToolRuntimeService}from'../src/mcp-bridge/service.js';
import{SkillService}from'../src/skills/service.js';
import{packageFiles}from'../src/skills/package.js';
import{getRotationRunner}from'../src/server/app.js';
import{InMemorySecretStore}from'../src/secret/SecretStore.js';
import type{ExternalGenerateRequest}from'../src/external/protocol.js';
import type{FrozenCcSessionPlan}from'../src/cc-worker/session-coordinator.js';
import{it,expect,vi}from'vitest';import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{ExternalRuntimeChatRuntime}from'../src/runtime/external-adapter-runtime.js';
import{UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,ExternalRuntimeConfigRepository,RuntimeConfigRepository,CcSessionBindingRepository,GenerationRepository,MessageRepository,GenerationMessageLinkRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';import{ManagedMemoryService}from'../src/managed-memory/service.js';import{CcSessionCoordinator}from'../src/cc-worker/session-coordinator.js';import{TransactionManager}from'../src/db/db.js';import{selectCcPromptMessages}from'../src/cc-worker/server.js';
it.each(['fork','unsafe','recovery'] as const)('automatic Claude maintenance isolates parent and records safe fork or explicit rebuild (mode=%s)',async(mode)=>{
 const unsafe=mode==='unsafe',rebuild=mode!=='fork';
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();const dir=await mkdtemp('/tmp/yanlan-cc-upgrade-');
 const user=await new UserAccountRepository(t.db).create({username:'fictional-cc-upgrade',passwordHash:'unused'});const cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const actor=await new ActorRepository(t.db).create({slug:'fictional-cc-upgrade',name:'虚构升级伙伴'});await new AgentProfileRepository(t.db).upsert({agentId:actor.id,systemPrompt:'fictional stable persona',userManaged:{configuration_state:'ready'}});
 const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'virtual-worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional-only'});
 await new RuntimeConfigRepository(t.db).create({agentId:actor.id,runtimeType:'external',externalRuntimeConfigId:external.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true}});
 const memory=new ManagedMemoryService(t.db);await memory.saveSettings(actor.id,{memory:'managed',tools:{}});const anchor=(await memory.anchors(actor.id))[0]!;await memory.mutate(actor.id,'update',{id:anchor.id,expected_version:anchor.version,content:'frozen-always-upgrade'+'虚构'.repeat(4000)},'user:fictional');await memory.mutate(actor.id,'create',{section:'DAILY',title:'fictional old recall',content:'frozen-recall-upgrade',read_policy:'RECALL',keywords:['pebble']},'user:fictional');
 const bridge=new BridgeGenerationRegistry(),privateTools=new PrivateToolRuntimeService({registry:bridge});
 const conv=await new ConversationRepository(t.db).create({agentId:actor.id});const coordinator=new CcSessionCoordinator(new TransactionManager(t.db));
 const wires:Array<ExternalGenerateRequest&{params:{cc_session:FrozenCcSessionPlan}}>=[];let session='fictional-session-1',round=0;
 const registry=new RuntimeRegistry().register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(url,init)=>{
  if(String(url).endsWith('/tool-results'))return Response.json({ok:true});const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(['new','fork'].includes(wire.params.cc_session.mode))session='fictional-session-'+round;else session=wire.params.cc_session.requestedSessionId??session;
  const frame=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;let events=frame('started',{cc_session_id:session});
  if(wire.system_prompt.includes('[后台上下文轮换权限]')){
   if(unsafe){
    const [candidate]=await memory.search(actor.id,{query:'fictional old recall'});
    const rejected=await privateTools.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'native-related-create',toolName:'memory_create',arguments:{section:'DAILY',title:'fictional skipped relation',content:'fictional only',read_policy:'MANUAL',related_to:[{id:candidate!.id,kind:'same_topic'}]}});
    expect(rejected).toMatchObject({status:'completed',result:{ok:false,status:'needs_read',formal_memory_modified:false}});
    const reread=await privateTools.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'native-related-reread',toolName:'memory_get',arguments:{id:candidate!.id}});
    expect(reread).toMatchObject({status:'completed',result:{id:candidate!.id}});
   }
   const result=await privateTools.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'native-review-write',toolName:'memory_create',arguments:{section:'DAILY',title:'fictional native fork memory',content:'fictional only',read_policy:'MANUAL'}});expect(result.status).toBe('completed');
   const pins=await memory.anchors(actor.id),source=await memory.get(actor.id,pins[0]!.id),other=await memory.get(actor.id,pins[1]!.id);
   const linked=await privateTools.call({generationId:wire.generation_id,agentId:actor.id,externalToolCallId:'native-review-relation',toolName:'memory_link',arguments:{operation_key:'fictional-native-link',reason:'仅建立虚构关系，不改固定资料',from_id:source.id,from_version:source.version,to_id:other.id,to_version:other.version,kind:'same_topic'}});expect(linked.status).toBe('completed');expect(await memory.relations(actor.id)).toEqual([]);

  }
  if(round===1)events+=frame('tool.call',{external_tool_call_id:'virtual-get',tool_name:'memory_get',arguments:{id:anchor.id}});
  events+=frame('message.started',{external_message_id:'answer-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'answer-'+round,delta:'fictional reply '+round})+frame('message.completed',{external_message_id:'answer-'+round,content:'fictional reply '+round,role:'assistant',seq:1})+frame('done',{external_message_ids:['answer-'+round],usage:{}});
  return new Response(events,{headers:{'content-type':'text/event-stream'}});
 }}));
 const app=buildApp({db:t.db,logger:false,bridgeRegistry:bridge,secretStore:new InMemorySecretStore(Buffer.alloc(32,7).toString('base64')),config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),runtimeRegistry:registry});
 const call=async(method:'GET'|'POST',path:string,payload?:unknown)=>{const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(400);return r.json();};
 try{
  const generate=async(text:string)=>{const msg=(await call('POST',`/conversations/${conv.id}/messages`,{content:text})).message;const created=(await call('POST',`/conversations/${conv.id}/generations`,{message_ids:[msg.id]})).generation;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(created.generation_id))?.status,{timeout:10000}).toBe('completed');return created;};
  const skills=new SkillService(t.db),skill=(await skills.install(user.id,packageFiles([{path:'SKILL.md',data:Buffer.from('---\nname: auto-cc-fictional\ndescription: fictional\n---\nfictional skill core')}]),{},'fixture','127.0.0.1')).skill;
  await skills.grant(user.id,actor.id,skill.id,true,'fixture','127.0.0.1');const service=new (await import('../src/rotation/service.js')).RotationService(t.db,skills,memory);await service.save(actor.id,{conversation_id:conv.id,skill_id:skill.id,auto_enabled:true,message_interval:31});
  const messages=new MessageRepository(t.db),links=new GenerationMessageLinkRepository(t.db);
  for(let i=0;i<15;i++){
   const u=await messages.create({conversationId:conv.id,conversationSeq:await messages.nextConversationSeq(conv.id),role:'user',authorKind:'user',content:'fictional earlier question '+i});
   const a=await messages.create({conversationId:conv.id,conversationSeq:await messages.nextConversationSeq(conv.id),role:'assistant',authorKind:'ai',content:'fictional earlier answer',status:'complete'});
   const g=await new GenerationRepository(t.db).create({conversationId:conv.id,agentId:actor.id,status:'completed',runtimeSnapshot:{runtime_type:'external',model:'claude-opus-5-5',params:{},capabilities:{}},systemPromptSnapshot:'',createdAt:new Date(),finishedAt:new Date()});
   for(const [n,m]of[u,a].entries())await links.create({generationId:g.id,messageId:m.id,direction:n?'output':'input',seqInGeneration:n+1,roleSnapshot:n?'assistant':'user',contentSnapshot:m.content,isTrigger:!n});
  }
  await generate('猫'.repeat(1000));
  await vi.waitFor(async()=>expect((await t.pool.query("SELECT id FROM rotation_task_v1 WHERE mode='auto'")).rows.length).toBe(1));
  if(unsafe)await t.pool.query('UPDATE cc_session_binding SET config_hash=$1 WHERE conversation_id=$2',['fictional-changed-config',conv.id]);
  if(mode==='recovery'){await generate('fictional-later-chat-outside-frozen-range');await t.pool.query("UPDATE rotation_task_v1 SET snapshot=snapshot||'{\"recovery_frozen_replay\":true}'::jsonb WHERE mode='auto'");}
  const before=await new CcSessionBindingRepository(t.db).findByConversation(conv.id);
  const originalSkill=await skills.resource(user.id,skill.id,'SKILL.md');
  await getRotationRunner(app)!.tick();
  const task=(await t.pool.query("SELECT * FROM rotation_task_v1 WHERE mode='auto'")).rows[0];expect(task.status,JSON.stringify(task.events)).toBe('completed');
  const maintenance=wires.find(w=>w.system_prompt.includes('[后台上下文轮换权限]'))!;expect(maintenance).toBeTruthy();expect(maintenance.params.cc_session.mode).toBe(rebuild?'new':'fork');
  expect(task.snapshot.execution_mode).toBe(rebuild?'claude-rebuild':'claude-fork');expect(!!task.snapshot.fallback_reason).toBe(rebuild);
  const child=(await t.pool.query('SELECT captured_session_id,requested_session_id FROM cc_generation_run WHERE generation_id=$1',[maintenance.generation_id])).rows[0];
  expect(child.captured_session_id).not.toBe(before!.ccSessionId);if(!rebuild)expect(child.requested_session_id).toBe(before!.ccSessionId);
  expect(await new CcSessionBindingRepository(t.db).findByConversation(conv.id)).toEqual(before);
  const prompt=selectCcPromptMessages(maintenance.messages,rebuild?{mode:'new'}:{mode:'fork',sessionId:before!.ccSessionId!});
  expect(prompt.some(m=>String(m.content).includes('猫'.repeat(1000)))).toBe(rebuild);
  expect(prompt.some(m=>String(m.content).includes('fictional-later-chat-outside-frozen-range'))).toBe(false);
  expect(prompt.at(-1)?.content).toContain('无需再次询问猫猫是否开始');expect(prompt.at(-1)?.content).toContain('可以零提案正常结束');expect(prompt.at(-1)?.content).toContain('fictional skill core');
  expect(await skills.resource(user.id,skill.id,'SKILL.md')).toBe(originalSkill);
  const reviews=(await t.pool.query('SELECT status FROM memory_review_v1 WHERE task_id=$1',[task.id])).rows;expect(reviews).toHaveLength(2);expect(reviews[0].status).toBe('pending');
  await generate('next normal message in same conversation');expect(wires.at(-1)!.params.cc_session.mode).toBe('new');
  await generate('stable epoch');expect(wires.at(-1)!.params.cc_session.mode).toBe('resume');
 }finally{await app.close();await t.pool.end();await rm(dir,{recursive:true,force:true});}
});
