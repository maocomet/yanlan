import{SkillService}from'../src/skills/service.js';
import{packageFiles}from'../src/skills/package.js';
import{RotationService}from'../src/rotation/service.js';
import{getRotationRunner}from'../src/server/app.js';
import{InMemorySecretStore}from'../src/secret/SecretStore.js';
import type{ExternalGenerateRequest}from'../src/external/protocol.js';
import type{FrozenCcSessionPlan}from'../src/cc-worker/session-coordinator.js';
import type{RuntimeSnapshot}from'../src/chat/types.js';
import{it,expect}from'vitest';import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{ExternalRuntimeChatRuntime}from'../src/runtime/external-adapter-runtime.js';
import{UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,ExternalRuntimeConfigRepository,RuntimeConfigRepository,CcSessionBindingRepository,GenerationRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';import{ManagedMemoryService}from'../src/managed-memory/service.js';import{CcSessionCoordinator}from'../src/cc-worker/session-coordinator.js';import{TransactionManager}from'../src/db/db.js';import{selectCcPromptMessages,serializeCcContext}from'../src/cc-worker/server.js';
it('isolates actual maintenance tool execution, forces new on epoch alone, resumes stable epochs, rotates on ALWAYS changes and safely forks',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();const dir=await mkdtemp('/tmp/yanlan-cc-upgrade-');
 const user=await new UserAccountRepository(t.db).create({username:'fictional-cc-upgrade',passwordHash:'unused'});const cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const actor=await new ActorRepository(t.db).create({slug:'fictional-cc-upgrade',name:'虚构升级伙伴'});await new AgentProfileRepository(t.db).upsert({agentId:actor.id,systemPrompt:'fictional stable persona',userManaged:{configuration_state:'ready'}});
 const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'virtual-worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional-only'});
 await new RuntimeConfigRepository(t.db).create({agentId:actor.id,runtimeType:'external',externalRuntimeConfigId:external.id,model:'claude-sonnet-4-6',params:{adapter:'claude-code'},capabilities:{tools:true}});
 const memory=new ManagedMemoryService(t.db);await memory.saveSettings(actor.id,{memory:'managed',tools:{}});const anchor=(await memory.anchors(actor.id))[0]!;await memory.mutate(actor.id,'update',{id:anchor.id,expected_version:anchor.version,content:'frozen-always-upgrade'+'虚构'.repeat(4000)},'user:fictional');await memory.mutate(actor.id,'create',{section:'DAILY',title:'fictional old recall',content:'frozen-recall-upgrade',read_policy:'RECALL',keywords:['pebble']},'user:fictional');
 const conv=await new ConversationRepository(t.db).create({agentId:actor.id});const coordinator=new CcSessionCoordinator(new TransactionManager(t.db));
 const wires:Array<ExternalGenerateRequest&{params:{cc_session:FrozenCcSessionPlan}}>=[];let session='fictional-session-1',round=0;
 const registry=new RuntimeRegistry().register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(url,init)=>{
  if(String(url).endsWith('/tool-results'))return Response.json({ok:true});const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(['new','fork'].includes(wire.params.cc_session.mode))session='fictional-session-'+round;else session=wire.params.cc_session.requestedSessionId??session;
  const frame=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;let events=frame('started',{cc_session_id:session});
  if(wire.system_prompt.includes('这是内部维护任务')){
   const task=(await t.pool.query("SELECT * FROM rotation_task_v1 WHERE status='running' ORDER BY created_at DESC LIMIT 1")).rows[0];
   const skill=(task.snapshot.skill as {id:string}).id;
   events+=frame('tool.call',{external_tool_call_id:'maintenance-skill',tool_name:'skill_read',arguments:{skill_id:skill}});
   events+=frame('tool.call',{external_tool_call_id:'maintenance-finish',tool_name:'maintenance_finish',arguments:{summary:'fictional maintenance summary',source_ids:[],no_new_chat:false}});
  }
  if(round===1)events+=frame('tool.call',{external_tool_call_id:'virtual-get',tool_name:'memory_get',arguments:{id:anchor.id}});
  events+=frame('message.started',{external_message_id:'answer-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'answer-'+round,delta:'fictional reply '+round})+frame('message.completed',{external_message_id:'answer-'+round,content:'fictional reply '+round,role:'assistant',seq:1})+frame('done',{external_message_ids:['answer-'+round],usage:{}});
  return new Response(events,{headers:{'content-type':'text/event-stream'}});
 }}));
 const app=buildApp({db:t.db,logger:false,secretStore:new InMemorySecretStore(Buffer.alloc(32,7).toString('base64')),config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),runtimeRegistry:registry});
 const call=async(method:'GET'|'POST',path:string,payload?:unknown)=>{const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(400);return r.json();};
 try{
  const boundary='virtual-upgrade-file';const uploaded=await app.inject({method:'POST',url:'/api/v1/attachments',headers:{cookie,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="virtual.html"\r\nContent-Type: text/html\r\n\r\n<html>frozen-html-upgrade</html>\r\n--${boundary}--\r\n`)});expect(uploaded.statusCode,uploaded.body).toBe(201);
  const generate=async(text:string,attachmentIds?:string[])=>{const msg=(await call('POST',`/conversations/${conv.id}/messages`,{content:text,...(attachmentIds?{attachment_ids:attachmentIds}:{})})).message;const created=(await call('POST',`/conversations/${conv.id}/generations`,{message_ids:[msg.id]})).generation;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(created.generation_id))?.status,{timeout:10000}).toBe('completed');return created;};
  const initial=await generate('first fictional message',[uploaded.json().attachment.id]);expect(initial.runtime_snapshot.context_policy.budget.windowTokens).toBe(200000);expect(initial.runtime_snapshot.context_policy.budget.source).toBe('claude-model-reference');await generate('second pebble message');expect(wires[1]!.params.cc_session.mode).toBe('resume');
  const old=(await new CcSessionBindingRepository(t.db).findByConversation(conv.id))!;await t.pool.query('UPDATE cc_session_binding SET config_hash=$1 WHERE conversation_id=$2',['fictional-legacy-schema-hash',conv.id]);
  const next=await generate('third message after schema upgrade');expect(next.runtime_snapshot.cc.previousBinding).toBeUndefined();expect(wires[2]!.params.cc_session.mode).toBe('new');
  const payload=serializeCcContext(selectCcPromptMessages(wires[2]!.messages,{mode:'new'}))+wires[2]!.system_prompt;
  for(const fragment of ['first fictional message','second pebble message','frozen-always-upgrade','frozen-recall-upgrade','frozen-html-upgrade','memory_get','fictional reply 1'])expect(payload).toContain(fragment);
  const stored=(await new GenerationRepository(t.db).findById(next.generation_id))!.runtimeSnapshot as RuntimeSnapshot;expect(stored.cc!.previousBinding!.ccSessionId).toBe(old.ccSessionId);expect(stored.cc!.previousBinding!.configHash).toBe('fictional-legacy-schema-hash');
  expect((await new CcSessionBindingRepository(t.db).findByConversation(conv.id))!.ccSessionId).not.toBe(old.ccSessionId);expect((await t.pool.query('SELECT count(*)::int n FROM message WHERE conversation_id=$1',[conv.id])).rows[0].n).toBe(6);
  const skills=new SkillService(t.db),skill=(await skills.install(user.id,packageFiles([{path:'SKILL.md',data:Buffer.from('---\nname: fictional-cc-review\ndescription: 虚构整理\n---\n仅用于隔离测试。')}]),{type:'upload'},'fixture','127.0.0.1')).skill;
  await skills.grant(user.id,actor.id,skill.id,true,'fixture','127.0.0.1');
  // First normal turn absorbs the expected Skill declaration change. Epoch then changes with identical config.
  await generate('fourth before rotation');const beforeEpoch=(await new CcSessionBindingRepository(t.db).findByConversation(conv.id))!;
  const rotation=new RotationService(t.db,skills,memory);await rotation.save(actor.id,{conversation_id:conv.id,skill_id:skill.id});
  const task=await rotation.enqueue(actor.id,'manual');await getRotationRunner(app)!.tick();const finished=await rotation.task(task.id);expect(finished.status).toBe('completed');expect(finished.rotation_saved).toBe(true);
  const maintenance=wires.filter(w=>w.system_prompt.includes('这是内部维护任务'));expect(maintenance).toHaveLength(1);expect(maintenance[0]!.params.cc_session.mode).toBe('new');expect((maintenance[0]!.params as Record<string,unknown>).generation_timeout_ms).toBe(600000);expect(maintenance[0]!.conversation_id).not.toBe(conv.id);
  expect((await new CcSessionBindingRepository(t.db).findByConversation(conv.id))!.ccSessionId).toBe(beforeEpoch.ccSessionId);
  const after=await generate('fifth after explicit epoch');const newWire=wires.at(-1)!;expect(newWire.params.cc_session.mode).toBe('new');
  const privateSnapshot=(await new GenerationRepository(t.db).findById(after.generation_id))!.runtimeSnapshot as RuntimeSnapshot;
  expect(privateSnapshot.cc!.rebuildReason).toBe('context_epoch_changed');expect(privateSnapshot.cc!.previousBinding!.ccSessionId).toBe(beforeEpoch.ccSessionId);expect(privateSnapshot.context_epoch_id).toBe(finished.epoch_id);
  expect(JSON.stringify(newWire.messages)).toContain('fourth before rotation');expect(JSON.stringify(newWire.messages)).not.toContain('fictional maintenance summary');
  await generate('sixth stable epoch');expect(wires.at(-1)!.params.cc_session.mode).toBe('resume');
  const current=await memory.get(actor.id,anchor.id);await memory.mutate(actor.id,'update',{id:anchor.id,expected_version:current.version,content:'latest-confirmed-always'},'user:fictional');
  await generate('seventh after ALWAYS');expect(wires.at(-1)!.params.cc_session.mode).toBe('new');expect(wires.at(-1)!.system_prompt).toContain('latest-confirmed-always');expect(JSON.stringify(wires.at(-1)!.messages)).toContain('sixth stable epoch');
  await generate('eighth unchanged ALWAYS');expect(wires.at(-1)!.params.cc_session.mode).toBe('resume');
  const fork=(await call('POST','/conversations',{agent_id:actor.id,forked_from_conversation_id:conv.id})).conversation;
  const message=(await call('POST','/conversations/'+fork.id+'/messages',{content:'fictional fork message'})).message;
  const forkGen=(await call('POST','/conversations/'+fork.id+'/generations',{message_ids:[message.id]})).generation.generation_id;
  await expect.poll(async()=>(await new GenerationRepository(t.db).findById(forkGen))?.status,{timeout:10000}).toBe('completed');expect(wires.at(-1)!.params.cc_session.mode).toBe('fork');
  const retry=await app.inject({method:'POST',url:'/api/v1/generations/'+initial.generation_id+'/retry',headers:{cookie},payload:{}});expect(retry.statusCode).toBe(409);

 }finally{await app.close();await t.pool.end();await rm(dir,{recursive:true,force:true});}
},60000);
