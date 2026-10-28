import{InMemorySecretStore}from'../src/secret/SecretStore.js';
import type{ExternalGenerateRequest}from'../src/external/protocol.js';
import type{FrozenCcSessionPlan}from'../src/cc-worker/session-coordinator.js';
import type{RuntimeSnapshot}from'../src/chat/types.js';
import{it,expect}from'vitest';import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{ExternalRuntimeChatRuntime}from'../src/runtime/external-adapter-runtime.js';
import{UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,ExternalRuntimeConfigRepository,RuntimeConfigRepository,GenerationRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';import{ManagedMemoryService}from'../src/managed-memory/service.js';import{CcSessionCoordinator}from'../src/cc-worker/session-coordinator.js';import{TransactionManager}from'../src/db/db.js';import{selectCcPromptMessages}from'../src/cc-worker/server.js';
it('deduplicates Claude resume/rebuild and retained Epoch memory, restores references after compaction or Epoch omission',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();const dir=await mkdtemp('/tmp/yanlan-cc-upgrade-');
 const user=await new UserAccountRepository(t.db).create({username:'fictional-cc-upgrade',passwordHash:'unused'});const cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 const actor=await new ActorRepository(t.db).create({slug:'fictional-cc-upgrade',name:'虚构升级伙伴'});await new AgentProfileRepository(t.db).upsert({agentId:actor.id,systemPrompt:'fictional stable persona',userManaged:{configuration_state:'ready'}});
 const external=await new ExternalRuntimeConfigRepository(t.db).create({name:'virtual-worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional-only'});
 await new RuntimeConfigRepository(t.db).create({agentId:actor.id,runtimeType:'external',externalRuntimeConfigId:external.id,model:'claude-sonnet-4-6',params:{adapter:'claude-code'},capabilities:{tools:true}});
 const memory=new ManagedMemoryService(t.db);await memory.saveSettings(actor.id,{memory:'managed',tools:{}});const anchor=(await memory.anchors(actor.id))[0]!;await memory.mutate(actor.id,'update',{id:anchor.id,expected_version:anchor.version,content:'frozen-always-upgrade'+'虚构'.repeat(4000)},'user:fictional');await memory.mutate(actor.id,'create',{section:'DAILY',title:'fictional old recall',content:'frozen-recall-upgrade',read_policy:'RECALL',keywords:['pebble']},'user:fictional');
 const conv=await new ConversationRepository(t.db).create({agentId:actor.id});const coordinator=new CcSessionCoordinator(new TransactionManager(t.db));
 const wires:Array<ExternalGenerateRequest&{params:{cc_session:FrozenCcSessionPlan}}>=[];let session='fictional-session-1',round=0;
 const registry=new RuntimeRegistry().register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(url,init)=>{
  if(String(url).endsWith('/tool-results'))return Response.json({ok:true});const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(wire.params.cc_session.mode==='new')session='fictional-session-'+round;
  const frame=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;let events=frame('started',{cc_session_id:session});
  if(round===1)events+=frame('tool.call',{external_tool_call_id:'virtual-get',tool_name:'memory_get',arguments:{id:anchor.id}});
  events+=frame('message.started',{external_message_id:'answer-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'answer-'+round,delta:'fictional reply '+round})+frame('message.completed',{external_message_id:'answer-'+round,content:'fictional reply '+round,role:'assistant',seq:1})+frame('done',{external_message_ids:['answer-'+round],usage:{}});
  return new Response(events,{headers:{'content-type':'text/event-stream'}});
 }}));
 const app=buildApp({db:t.db,logger:false,secretStore:new InMemorySecretStore(Buffer.alloc(32,7).toString('base64')),config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),runtimeRegistry:registry});
 const call=async(method:'GET'|'POST',path:string,payload?:unknown)=>{const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(400);return r.json();};
 try{
  const boundary='virtual-upgrade-file';const uploaded=await app.inject({method:'POST',url:'/api/v1/attachments',headers:{cookie,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="virtual.html"\r\nContent-Type: text/html\r\n\r\n<html>frozen-html-upgrade</html>\r\n--${boundary}--\r\n`)});expect(uploaded.statusCode,uploaded.body).toBe(201);
  const generate=async(text:string,attachmentIds?:string[])=>{const msg=(await call('POST',`/conversations/${conv.id}/messages`,{content:text,...(attachmentIds?{attachment_ids:attachmentIds}:{})})).message;const created=(await call('POST',`/conversations/${conv.id}/generations`,{message_ids:[msg.id]})).generation;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(created.generation_id))?.status,{timeout:10000}).toBe('completed');return created;};
  const recall=await memory.mutate(actor.id,'create',{section:'DAILY',title:'fictional-dedup-memory',content:'fictional-cc-dedup-payload',read_policy:'RECALL',keywords:['dedupKey']},'user:fictional') as {id:string};
  const snap=async(gid:string)=>(await new GenerationRepository(t.db).findById(gid))!.runtimeSnapshot as RuntimeSnapshot;
  const first=await generate('dedupKey first');
  const second=await generate('dedupKey second');
  expect(wires[1]!.params.cc_session.mode).toBe('resume');expect((await snap(second.generation_id)).memory_recall!.deduplicatedCount).toBe(1);
  expect(JSON.stringify(selectCcPromptMessages(wires[1]!.messages,{mode:'resume',sessionId:'fixture'}))).not.toContain('fictional-cc-dedup-payload');
  await t.pool.query(`UPDATE generation SET runtime_snapshot=runtime_snapshot||'{"native_context_visibility":"compacted-unverified"}'::jsonb WHERE id=$1`,[second.generation_id]);
  const recovered=await generate('dedupKey after compact');expect((await snap(recovered.generation_id)).memory_recall!.items.some(i=>i.id===recall.id)).toBe(true);
  const stable=await generate('dedupKey after restored reference');expect((await snap(stable.generation_id)).memory_recall!.deduplicatedCount).toBe(1);
  await t.pool.query('UPDATE cc_session_binding SET config_hash=$1 WHERE conversation_id=$2',['fixture-force-config-rebuild',conv.id]);
  const rebuilt=await generate('dedupKey new session with replay');expect(wires.at(-1)!.params.cc_session.mode).toBe('new');expect((await snap(rebuilt.generation_id)).memory_recall!.deduplicatedCount).toBe(1);
  expect(JSON.stringify(selectCcPromptMessages(wires.at(-1)!.messages,{mode:'new'}))).toContain('fictional-cc-dedup-payload');
  const epoch=async(basis:string[])=>{const {ulid}=await import('../src/types/ulid.js');const id=ulid();const seq=(await t.pool.query("SELECT max(conversation_seq) n FROM message WHERE conversation_id=$1 AND role='user'",[conv.id])).rows[0].n;const ordinal=(await t.pool.query('SELECT count(*)::int+1 n FROM context_epoch_v1 WHERE conversation_id=$1',[conv.id])).rows[0].n;const task=ulid();await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES($1,$2,$3,'auto','completed','rotated',$4,'{}')",[task,actor.id,conv.id,'fictional-'+ordinal]);await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,$3,$4,$5::jsonb,'[]'::jsonb,$6)",[id,conv.id,ordinal,seq,JSON.stringify(basis),task]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[id,conv.id]);};
  await epoch([recovered.generation_id]);const retained=await generate('dedupKey retained across epoch');expect(wires.at(-1)!.params.cc_session.mode).toBe('new');expect((await snap(retained.generation_id)).memory_recall!.deduplicatedCount).toBe(1);
  await epoch([]);const omitted=await generate('dedupKey omitted across epoch');expect(wires.at(-1)!.params.cc_session.mode).toBe('new');expect((await snap(omitted.generation_id)).memory_recall!.items.some(i=>i.id===recall.id)).toBe(true);
  expect((await snap(first.generation_id)).memory_recall!.renderedReference).toContain('fictional-cc-dedup-payload');
 }finally{await app.close();await t.pool.end();await rm(dir,{recursive:true,force:true});}
},60000);
