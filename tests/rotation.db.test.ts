import pg from'pg';
import{readFile}from'node:fs/promises';
import{createDb}from'../src/db/db.js';
import{ulid}from'../src/types/ulid.js';
import{beforeAll,afterAll,beforeEach,afterEach,it,expect}from'vitest';
import{randomBytes}from'node:crypto';
import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{buildApp,getRotationRunner}from'../src/server/app.js';
import{loadConfig}from'../src/config/load.js';
import{RuntimeRegistry}from'../src/runtime/registry.js';
import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';
import{InMemorySecretStore}from'../src/secret/SecretStore.js';
import{UserAccountRepository,DeviceSessionRepository,GenerationRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{SkillService}from'../src/skills/service.js';
import{packageFiles}from'../src/skills/package.js';
import{RotationService}from'../src/rotation/service.js';
import{MemoryReviewService}from'../src/rotation/review.js';
import{beijingDay,dayBounds,DEFAULT_MANUAL_PROMPT,DEFAULT_MIDNIGHT_PROMPT}from'../src/rotation/time.js';
import{currentEpoch}from'../src/rotation/epoch.js';
import{skillDocument}from'./helpers/skill-zip.js';
import type{RuntimeSnapshot}from'../src/chat/types.js';
interface WireMessage{role:string;content:string}
interface Wire{messages:WireMessage[];tools:Array<{function:{name:string}}>}
let t:TestDb,app:ReturnType<typeof buildApp>,dir:string,uid:string,cookie:string,agent:string,other:string,cid:string,otherCid:string,skillId:string;
let chatMode:'normal'|'length'|'empty'|'loop';
let maintenanceMode:'normal'|'reasoning-limit'|'reasoning-unknown'|'no-tools'|'finish-before-skill'|'headroom'|'context-exhausted';
let memory:ManagedMemoryService,skills:SkillService,rotation:RotationService,review:MemoryReviewService;
let wires:Wire[],proposals:Array<Record<string,unknown>>,failMaintenance:boolean,maintenanceCalls:number;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);dir=await mkdtemp('/tmp/yanlan-rotation-fixture-');});
afterAll(async()=>{await t.pool.end();await rm(dir,{recursive:true,force:true});});
beforeEach(async()=>{
 await t.truncateAll();wires=[];proposals=[];failMaintenance=false;maintenanceCalls=0;maintenanceMode='normal';chatMode='normal';
 const user=await new UserAccountRepository(t.db).create({username:'fictional-rotation-owner',passwordHash:'unused-fictional'});uid=user.id;
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',snapshot=>new OpenRouterRuntime({params:(snapshot as RuntimeSnapshot).params,apiKey:'fictional',baseUrl:'https://fixture.example/v1',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body));wires.push(wire);
  const response=(delta:unknown,finish='stop')=>new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  if(String(wire.messages[0].content).includes('这是内部维护任务')){
   maintenanceCalls++;if(failMaintenance)return new Response('fixture unavailable',{status:503});
   if(['reasoning-limit','reasoning-unknown','no-tools'].includes(maintenanceMode)){
    const limit=maintenanceMode==='reasoning-limit'||maintenanceMode==='reasoning-unknown';
    return new Response('data: '+JSON.stringify({choices:[{delta:limit?{reasoning_content:'fictional reasoning only'}:{content:'fictional incomplete answer'},finish_reason:maintenanceMode==='reasoning-limit'?'length':maintenanceMode==='reasoning-unknown'?null:'stop'}],usage:{prompt_tokens:100,completion_tokens:limit?2048:20,completion_tokens_details:{reasoning_tokens:limit?2039:0}}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
   }
   const task=(await t.pool.query("SELECT * FROM rotation_task_v1 WHERE status='running' ORDER BY created_at DESC LIMIT 1")).rows[0];
   const start=wire.messages.findLastIndex((m:WireMessage)=>m.role==='user'),results=wire.messages.slice(start+1).filter((m:WireMessage)=>m.role==='tool').map((m:WireMessage)=>JSON.parse(m.content));
   let name='',args:unknown={};
   if(maintenanceMode==='context-exhausted'){name='skill_read';args={skill_id:skillId,invalid_field:'虚'.repeat(150000)};}
   else if(maintenanceMode==='finish-before-skill'&&!results.length){name='maintenance_finish';args={summary:'fictional premature completion',source_ids:[],no_new_chat:false};}
   else if(!results.some((r:Record<string,unknown>)=>r.path==='SKILL.md')){name='skill_read';args={skill_id:skillId};}
   else if(maintenanceMode==='headroom'&&!results.some((r:Record<string,unknown>)=>r.path==='references/fictional.md')){name='skill_read_resource';args={skill_id:skillId,path:'references/fictional.md'};}
   else if(task.range_snapshot.source_ids.length&&wire.tools.some((x:{function:{name:string}})=>x.function.name==='maintenance_propose')&&!results.some((r:Record<string,unknown>)=>r.staged)&&proposals.length){name='maintenance_propose';args={proposals:proposals.map(p=>({...p,source_ids:[task.range_snapshot.source_ids[0]]}))};}
   else if(!results.some((r:Record<string,unknown>)=>r.saved)){name='maintenance_finish';args={summary:maintenanceMode==='headroom'?'虚'.repeat(6000):'fictional summary of this frozen range',source_ids:[],no_new_chat:task.range_snapshot.source_ids.length===0};}
   if(name)return response({tool_calls:[{index:0,id:'fictional-'+name+'-'+results.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
   return response({content:'private maintenance completed'});
  }
  if(chatMode==='length'||chatMode==='empty')return new Response('data: '+JSON.stringify({choices:[{delta:{reasoning_content:'PRIVATE_FICTIONAL_REASONING',...(chatMode==='length'?{content:'PRIVATE_FICTIONAL_PARTIAL'}:{})},finish_reason:chatMode==='length'?'length':'stop'}],usage:{prompt_tokens:100,completion_tokens:2048,completion_tokens_details:{reasoning_tokens:2039}}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  if(chatMode==='loop')return response({tool_calls:[{index:0,id:'fixture-loop-'+wires.length,type:'function',function:{name:'skill_read',arguments:JSON.stringify({skill_id:skillId})}}]},'tool_calls');
  return response({content:'fictional normal answer'});
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',AUTH_TOKEN:'fictional-bootstrap',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry});
 memory=new ManagedMemoryService(t.db);skills=new SkillService(t.db);rotation=new RotationService(t.db,skills,memory);review=new MemoryReviewService(t.db);
 agent=(await call('POST','/agents',{name:'虚构轮换伙伴',slug:'fictional-rotation'})).agent.id;
 other=(await call('POST','/agents',{name:'另一个虚构伙伴',slug:'fictional-other'})).agent.id;
 const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'fictional',base_url:'https://fixture.example/v1',api_key:'fictional-key'})).provider_connection;
 await call('POST','/provider-connections/'+provider.id+'/models/manual',{model:'fictional-model',supports_tools:true});
 for(const id of [agent,other]){
  await call('PUT','/agents/'+id+'/runtime',{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fictional-model',params:{context_window_mode:'manual',context_window_tokens:65536},capabilities:{tools:true}});
  await call('POST','/agents/'+id+'/configuration/complete',{});await memory.saveSettings(id,{memory:'managed',tools:{}});
 }
 cid=(await call('POST','/conversations',{agent_id:agent,title:'虚构绑定聊天'})).conversation.id;
 otherCid=(await call('POST','/conversations',{agent_id:other,title:'未绑定聊天'})).conversation.id;
 const installed=await skills.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument('fictional-review','整理仅用于虚构测试资料。不执行代码。'))}]),{type:'upload'},'fixture','127.0.0.1');skillId=installed.skill.id;
 await skills.grant(uid,agent,skillId,true,'fixture','127.0.0.1');
 await rotation.save(agent,{conversation_id:cid,skill_id:skillId});
});
afterEach(async()=>{await app.close();});
async function call(method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});if(r.statusCode>=400)throw Error(method+' '+path+' '+r.statusCode+' '+r.body);return r.statusCode===204?{}:r.json();}
async function generate(text:string,conversation=cid,createdAt?:string){
 const m=(await call('POST','/conversations/'+conversation+'/messages',{content:text})).message;
 if(createdAt)await t.pool.query('UPDATE message SET created_at=$1 WHERE id=$2',[createdAt,m.id]);
 const g=(await call('POST','/conversations/'+conversation+'/generations',{message_ids:[m.id]})).generation.generation_id;
 await expect.poll(async()=>(await new GenerationRepository(t.db).findById(g))?.status,{timeout:15000}).toBe('completed');return{mid:m.id,gid:g};
}
async function run(){const task=await rotation.enqueue(agent,'manual');await getRotationRunner(app)!.tick();return rotation.task(task.id);}
it('IANA Beijing day boundaries do not depend on server timezone, prompts remain independent and binding is scoped',async()=>{
 expect(beijingDay(new Date('2026-10-22T16:00:00Z'))).toBe('2026-10-23');
 expect(dayBounds('2026-10-22').start.toISOString()).toBe('2026-10-21T16:00:00.000Z');
 expect(dayBounds('2026-10-22').end.toISOString()).toBe('2026-10-22T16:00:00.000Z');
 expect(DEFAULT_MANUAL_PROMPT).toContain('不代表一天结束');expect(DEFAULT_MIDNIGHT_PROMPT).toContain('自然日');
 await expect(rotation.save(agent,{conversation_id:otherCid})).rejects.toMatchObject({code:'invalid_state'});
 const c=await rotation.save(agent,{manual_prompt:'虚构手动提示词'});expect(c.midnight_prompt).toBe(DEFAULT_MIDNIGHT_PROMPT);expect(c.enabled).toBe(false);
 expect((await app.inject({url:'/api/v1/agents/'+agent+'/rotation'})).statusCode).toBe(401);
});
it('manual actual tool loop persists a pending proposal before rotating, keeps original chat and hides maintenance resources',async()=>{
 await generate('虚构消息：今天读了虚构故事');proposals=[{kind:'create',payload:{title:'虚构阅读',content:'虚构角色读了虚构故事',section:'DAILY',read_policy:'MANUAL'}}];
 const before=(await call('GET','/conversations/'+cid+'/messages')).messages;
 const task=await run();expect(task.status).toBe('completed');expect(task.rotation_saved).toBe(true);expect(task.proposal_saved).toBe(true);
 expect((await call('GET','/conversations/'+cid+'/messages')).messages).toEqual(before);
 expect((await memory.list(agent)).some(m=>m.title==='虚构阅读')).toBe(false);
 const pending=await review.list(agent);expect(pending.pending_count).toBe(1);
 const internal=(await t.pool.query('SELECT id FROM conversation WHERE internal_task_id=$1',[task.id])).rows[0].id;
 expect((await app.inject({url:'/api/v1/conversations/'+internal,headers:{cookie}})).statusCode).toBe(404);
 const internalGen=(await t.pool.query('SELECT id FROM generation WHERE conversation_id=$1',[internal])).rows[0].id;
 expect((await app.inject({url:'/api/v1/generations/'+internalGen,headers:{cookie}})).statusCode).toBe(404);
 const listing=await call('GET','/conversations?agent_id='+agent);expect(JSON.stringify(listing)).not.toContain(internal);
 const row=pending.proposals[0];await review.decide(agent,String(row.id),{expected_version:row.version},uid,true);
 expect((await memory.list(agent)).some(m=>m.title==='虚构阅读')).toBe(true);expect((await review.list(agent)).pending_count).toBe(0);
});
it('auto disabled still permits manual, duplicate manual clicks share one task, empty manual performs no model call',async()=>{
 const [a,b]=await Promise.all([rotation.enqueue(agent,'manual'),rotation.enqueue(agent,'manual')]);expect(a.id).toBe(b.id);await getRotationRunner(app)!.tick();
 expect((await rotation.task(a.id)).status).toBe('no_new_chat');expect(maintenanceCalls).toBe(0);expect(await currentEpoch(t.db,cid)).toBeUndefined();
});
it('empty midnight still wakes the real runtime tool loop once as a task, without creating a normal session or epoch',async()=>{
 await rotation.save(agent,{enabled:true});
 const task=await rotation.enqueue(agent,'midnight','2026-10-21',new Date('2026-10-22T12:00:00Z'));await getRotationRunner(app)!.tick();
 expect((await rotation.task(task.id)).status).toBe('no_new_chat');expect(maintenanceCalls).toBeGreaterThan(0);expect(await currentEpoch(t.db,cid)).toBeUndefined();expect((await review.list(agent)).pending_count).toBe(0);
});
it('failed maintenance leaves the original epoch and normal chat writable; retries are bounded',async()=>{
 await generate('虚构消息');failMaintenance=true;const task=await run();expect(task.status).toBe('retry_wait');expect(await currentEpoch(t.db,cid)).toBeUndefined();
 await generate('失败后仍可继续正常聊天');expect((await rotation.task(task.id)).rotation_saved).toBe(false);
 await t.pool.query("UPDATE rotation_task_v1 SET attempts=3,status='queued',lease_until=NULL,retry_at=NULL WHERE id=$1",[task.id]);await getRotationRunner(app)!.tick();expect((await rotation.task(task.id)).status).toBe('failed');
});
it('confirmed ALWAYS changes appear in the next API input once, while generation snapshots remain frozen',async()=>{
 const anchor=(await memory.anchors(agent))[0]!;await memory.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:'fictional-always-one'},'user:'+uid);
 const first=await generate('first');await memory.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version+1,content:'fictional-always-two'},'user:'+uid);
 await generate('second');expect(JSON.stringify(wires.at(-1))).toContain('fictional-always-two');expect(JSON.stringify(wires.at(-1))).not.toContain('fictional-always-one');
 expect((await new GenerationRepository(t.db).findById(first.gid))!.systemPromptSnapshot).toContain('fictional-always-one');
});
it('cross-midnight A scope uses trigger time and includes its complete later answer but excludes new-day rounds',async()=>{
 const old=await generate('昨日跨午夜虚构问答',cid,'2026-10-22T15:59:00Z');await generate('今天的新问答',cid,'2026-10-22T16:01:00Z');
 await rotation.save(agent,{enabled:true});const task=await rotation.enqueue(agent,'midnight','2026-10-22',new Date('2026-10-22T16:03:00Z'));
 await getRotationRunner(app)!.tick();const result=await rotation.task(task.id);expect(result.status).toBe('completed');expect(result.range_snapshot!.source_ids).toContain(old.mid);
 expect(result.range_snapshot!.rounds[0]!.triggerCreatedAt).toBe('2026-10-22T15:59:00.000Z');expect(JSON.stringify(result.range_snapshot)).toContain('昨日跨午夜');expect(JSON.stringify(result.range_snapshot)).not.toContain('今天的新问答');
 const post=await generate('今天继续');const context=(await new GenerationRepository(t.db).findById(post.gid))!.runtimeSnapshot as RuntimeSnapshot;expect(JSON.stringify(context.context_messages)).toContain('今天的新问答');
});
it('review conflict, reject and immutable fixed-card deletion protection use actual memory CAS',async()=>{
 const target=await memory.mutate(agent,'create',{section:'DAILY',title:'原始虚构事实',content:'原文',read_policy:'MANUAL'},'user:'+uid) as {id:string;version:number};
 await generate('虚构来源');proposals=[{kind:'modify',target_id:target.id,target_version:target.version,payload:{content:'建议修改'}}];
 const task=await run();expect(task.status).toBe('completed');const p=(await review.list(agent)).proposals[0];
 await memory.mutate(agent,'update',{id:target.id,expected_version:target.version,content:'用户后来更新'},'user:'+uid);
 await expect(review.decide(agent,String(p.id),{expected_version:p.version},uid,true)).rejects.toMatchObject({code:'conflict'});
 expect((await memory.get(agent,target.id)).content).toBe('用户后来更新');await review.decide(agent,String(p.id),{expected_version:p.version},uid,false);expect((await memory.get(agent,target.id)).content).toBe('用户后来更新');
});
it('fixed thirty-message basis remains fixed as later rounds grow and a second manual rotation replaces rather than accumulates it',async()=>{
 for(let i=0;i<18;i++)await generate('fictional round '+i);
 const first=await run(),epoch=(await currentEpoch(t.db,cid))!;expect(first.status).toBe('completed');expect(epoch.basis_message_ids).toHaveLength(30);
 const basis=structuredClone(epoch.basis_message_ids);
 await generate('daytime after first epoch');await generate('daytime after first epoch two');
 expect((await currentEpoch(t.db,cid))!.basis_message_ids).toEqual(basis);
 const second=await run(),next=(await currentEpoch(t.db,cid))!;expect(second.status).toBe('completed');expect(next.ordinal).toBe(2);expect(next.basis_message_ids).toHaveLength(30);
 const post=await generate('after second epoch');const snapshot=(await new GenerationRepository(t.db).findById(post.gid))!.runtimeSnapshot as RuntimeSnapshot;
 const input=JSON.stringify(snapshot.context_messages);expect(input).not.toContain('fictional round 0"');expect(input).toContain('daytime after first epoch two');
 expect((await t.pool.query('SELECT count(*)::int AS n FROM message WHERE conversation_id=$1',[cid])).rows[0].n).toBe(42);
},60000);
it('all four review actions, long-lived pending proposals and explicit user opinion confirmation preserve formal revisions',async()=>{
 const target=await memory.mutate(agent,'create',{section:'DAILY',title:'fictional existing',content:'fictional original',read_policy:'MANUAL'},'user:'+uid)as {id:string;version:number};
 await generate('fictional source for review');proposals=[{kind:'append',target_id:target.id,target_version:target.version,payload:{content:'fictional appended'}}];await run();
 let pending=(await review.list(agent)).proposals[0]!;await t.pool.query("UPDATE memory_review_v1 SET created_at=now()-interval '10 days' WHERE id=$1",[pending.id]);
 expect((await review.list(agent)).pending_count).toBe(1);await review.decide(agent,String(pending.id),{expected_version:pending.version},uid,true);
 expect(JSON.stringify(await memory.get(agent,target.id))).toContain('fictional appended');
 const latest=await memory.get(agent,target.id);await generate('another source');proposals=[{kind:'modify',target_id:target.id,target_version:latest.version,payload:{content:'fictional changed'}}];await run();
 pending=(await review.list(agent)).proposals[0]!;const edited=await review.edit(agent,String(pending.id),{expected_version:pending.version,payload:{content:'fictional user edited'}},uid);
 await expect(review.decide(agent,String(pending.id),{expected_version:pending.version},uid,true)).rejects.toMatchObject({code:'version_conflict'});
 await review.decide(agent,String(pending.id),{expected_version:edited.version},uid,true);expect((await memory.get(agent,target.id)).content).toBe('fictional user edited');
 await generate('delete source');const changed=await memory.get(agent,target.id);proposals=[{kind:'delete',target_id:target.id,target_version:changed.version,payload:{}}];await run();pending=(await review.list(agent)).proposals[0]!;
 await review.decide(agent,String(pending.id),{expected_version:pending.version},uid,true);await expect(memory.get(agent,target.id)).rejects.toMatchObject({code:'not_found'});
 await generate('opinion source');proposals=[{kind:'create',payload:{section:'USER_OPINIONS',title:'fictional opinion',content:'fictional opinion proposal',read_policy:'MANUAL'}}];await run();pending=(await review.list(agent)).proposals[0]!;
 await expect(review.decide(agent,String(pending.id),{expected_version:pending.version},uid,true)).rejects.toMatchObject({code:'validation_error'});
 await review.decide(agent,String(pending.id),{expected_version:pending.version,confirm_user_opinion:true},uid,true);expect((await memory.list(agent)).some(m=>m.title==='fictional opinion')).toBe(true);
 const fixed=(await memory.anchors(agent))[0]!;await generate('fixed delete source');proposals=[{kind:'delete',target_id:fixed.id,target_version:fixed.version,payload:{}}];const failed=await run();expect(failed.rotation_saved).toBe(false);expect(await memory.get(agent,fixed.id)).toBeTruthy();
},60000);
it('manual before midnight and automatic same-day scan deduplicate proposals and never duplicate the epoch basis',async()=>{
 await generate('fictional 23:50',cid,'2026-10-22T15:50:00Z');proposals=[{kind:'create',payload:{section:'DAILY',title:'fictional dedupe',content:'fictional one suggestion',read_policy:'MANUAL'}}];await run();
 const first=(await currentEpoch(t.db,cid))!;await rotation.save(agent,{enabled:true});
 const auto=await rotation.enqueue(agent,'midnight','2026-10-22',new Date('2026-10-22T16:00:01Z'));
 const same=await rotation.enqueue(agent,'midnight','2026-10-22',new Date('2026-10-22T16:00:02Z'));expect(auto.id).toBe(same.id);
 await getRotationRunner(app)!.tick();expect((await rotation.task(auto.id)).status).toBe('completed');expect((await review.list(agent)).pending_count).toBe(1);expect((await currentEpoch(t.db,cid))!.id).toBe(first.id);
});
it('auto close, rebinding, memory disable and conversation deletion preserve proposals and isolate other conversations',async()=>{
 await generate('fictional retained review');proposals=[{kind:'create',payload:{section:'DAILY',title:'retained',content:'fictional retained',read_policy:'MANUAL'}}];await run();
 const next=(await call('POST','/conversations',{agent_id:agent,title:'second fictional binding'})).conversation.id;
 await rotation.save(agent,{enabled:true});const queued=await rotation.enqueue(agent,'midnight','2026-10-21',new Date('2026-10-22T12:00:00Z'));
 await rotation.save(agent,{enabled:false});expect((await rotation.task(queued.id)).status).toBe('cancelled');expect((await review.list(agent)).pending_count).toBe(1);
 await rotation.save(agent,{conversation_id:next});expect((await rotation.config(other)).conversation_id).toBeNull();expect((await rotation.config(agent)).conversation_id).toBe(next);
 await memory.saveSettings(agent,{memory:'off',tools:{}});expect((await rotation.config(agent)).enabled).toBe(false);await expect(rotation.enqueue(agent,'manual')).rejects.toMatchObject({code:'invalid_state'});
 await memory.saveSettings(agent,{memory:'managed',tools:{}});await call('DELETE','/conversations/'+next);expect((await rotation.config(agent)).conversation_id).toBeNull();expect((await review.list(agent)).pending_count).toBe(1);
 const denied=await app.inject({method:'DELETE',url:'/api/v1/agents/'+agent,headers:{cookie},payload:{confirmation:agent}});expect(denied.statusCode).toBe(409);
});
it('schedule catches up Beijing target days once, records invalid configuration and preserves the enabled choice',async()=>{
 await rotation.save(agent,{enabled:true});await t.pool.query("UPDATE rotation_config_v1 SET next_target_day='2026-10-20' WHERE agent_id=$1",[agent]);
 await rotation.schedule(new Date('2026-10-22T16:00:00Z'));expect((await rotation.config(agent)).next_target_day).toBe('2026-10-21');
 expect((await rotation.runs(agent)).runs).toHaveLength(1);
 await skills.grant(uid,agent,skillId,false,'fixture','127.0.0.1');await rotation.schedule(new Date('2026-10-22T16:00:00Z'));
 const records=(await rotation.runs(agent)).runs;expect(records).toHaveLength(2);expect(records.some(r=>r.stage==='configuration_invalid')).toBe(true);expect((await rotation.config(agent)).enabled).toBe(true);
});

it('restricted app role has actual read/write privileges on all new tables after repeatable owner grants, without DELETE or DDL privileges',async()=>{
 const role='fictional_rotation_'+ulid().toLowerCase(),ident=pg.escapeIdentifier(role);let pool:pg.Pool|undefined;
 try{
  await t.pool.query(`CREATE ROLE ${ident} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
  await t.pool.query(`GRANT USAGE ON SCHEMA public TO ${ident}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${ident}; REVOKE ALL ON TABLE context_epoch_v1,rotation_config_v1,rotation_task_v1,rotation_part_v1,memory_review_v1 FROM ${ident}`);
  pool=new pg.Pool({connectionString:resolveTestDatabaseUrl()!,options:'-c role='+role});
  expect((await pool.query('SELECT current_user')).rows[0].current_user).toBe(role);
  await expect(pool.query('SELECT * FROM rotation_config_v1')).rejects.toMatchObject({code:'42501'});
  const grants=(await readFile('ops/v03/rotation-table-permissions.sql','utf8')).replaceAll('"yanlan-v03"',ident);await t.pool.query(grants);await t.pool.query(grants);
  const db=createDb(pool),service=new RotationService(db,new SkillService(db),new ManagedMemoryService(db));
  await service.save(agent,{manual_prompt:'fictional restricted role prompt'});const task=await service.enqueue(agent,'manual');
  await pool.query("UPDATE rotation_task_v1 SET status='running' WHERE id=$1",[task.id]);const range=await service.freeze(task);expect(range!.source_ids).toHaveLength(0);
  await service.complete(await service.task(task.id));expect((await service.runs(agent)).runs[0]!.status).toBe('no_new_chat');
  for(const table of ['context_epoch_v1','rotation_config_v1','rotation_task_v1','rotation_part_v1','memory_review_v1']){
   const rights=(await pool.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS r,has_table_privilege(current_user,$1,'INSERT') AS i,has_table_privilege(current_user,$1,'UPDATE') AS u,has_table_privilege(current_user,$1,'DELETE') AS d,has_table_privilege(current_user,$1,'TRUNCATE') AS t",[table])).rows[0];expect(rights).toEqual({r:true,i:true,u:true,d:false,t:false});
  }
 }finally{await pool?.end();await t.pool.query(`DROP OWNED BY ${ident}; DROP ROLE ${ident}`);}
});
it('reviewed social people and events enter the existing ocean store only after approval and retain CAS/history protections',async()=>{
 await generate('fictional social source');proposals=[{kind:'create',payload:{entity:'person',owner:'ASSISTANT',name:'虚构湖泊人物',content:'虚构第一印象'}}];await run();
 expect((await memory.social(agent,'person_search',{query:'虚构湖泊人物'})as unknown[])).toHaveLength(0);
 let proposal=(await review.list(agent)).proposals[0]!;const decided=await review.decide(agent,String(proposal.id),{expected_version:proposal.version},uid,true);const person=String(decided.applied_memory_id);
 expect((await memory.social(agent,'person_get',{id:person})as {data:{name:string}}).data.name).toBe('虚构湖泊人物');
 await generate('fictional event source');proposals=[{kind:'create',payload:{entity:'event',person_id:person,title:'虚构社交事件',content:'虚构的共同经历'}}];await run();proposal=(await review.list(agent)).proposals[0]!;
 const event=String((await review.decide(agent,String(proposal.id),{expected_version:proposal.version},uid,true)).applied_memory_id);
 const old=(await t.pool.query('SELECT * FROM social_event_v03 WHERE id=$1',[event])).rows[0];await generate('fictional social append');proposals=[{kind:'append',target_id:event,target_version:old.version,payload:{entity:'event',content:'虚构补充经历'}}];await run();proposal=(await review.list(agent)).proposals[0]!;
 await review.decide(agent,String(proposal.id),{expected_version:proposal.version},uid,true);expect((await t.pool.query('SELECT content FROM social_event_v03 WHERE id=$1',[event])).rows[0].content).toContain('虚构补充经历');
 expect((await t.pool.query("SELECT count(*)::int n FROM memory_mutation_v03 WHERE memory_id=$1 AND action='social_event_update'",[event])).rows[0].n).toBe(1);
 const current=(await t.pool.query('SELECT version FROM social_person_v03 WHERE id=$1',[person])).rows[0];await generate('fictional changed person');proposals=[{kind:'modify',target_id:person,target_version:current.version,payload:{entity:'person',content:'新的虚构印象'}}];await run();proposal=(await review.list(agent)).proposals[0]!;
 await memory.social(agent,'person_update',{id:person,expected_version:current.version,first_impression:'用户后来亲自修改'},'user:'+uid);
 await expect(review.decide(agent,String(proposal.id),{expected_version:proposal.version},uid,true)).rejects.toMatchObject({code:'version_conflict'});expect((await review.list(agent)).pending_count).toBe(1);
},60000);
it('cross-midnight waits only for the previous-day active round while allowing later active chat and bounded safe switch',async()=>{
 const m=(await call('POST','/conversations/'+cid+'/messages',{content:'fictional unfinished previous day'})).message;
 await t.pool.query("UPDATE message SET created_at='2026-10-22T15:59:00Z' WHERE id=$1",[m.id]);
 // Real durable Generation and causal input link, paused before dispatch in this isolated fixture.
 const repo=new GenerationRepository(t.db),g=await repo.create({conversationId:cid,agentId:agent,status:'running',runtimeSnapshot:{runtime_type:'openai-compatible',model:'fictional-model'},systemPromptSnapshot:''});
 await t.pool.query("INSERT INTO generation_message_link(id,generation_id,message_id,direction,seq_in_generation,role_snapshot,content_snapshot,is_trigger) VALUES($4,$1,$2,'input',1,'user',$3,true)",[g.id,m.id,m.content,ulid()]);
 await rotation.save(agent,{enabled:true});const task=await rotation.enqueue(agent,'midnight','2026-10-22',new Date('2026-10-22T16:00:00Z'));
 await getRotationRunner(app)!.tick();expect((await rotation.task(task.id)).status).toBe('waiting');expect((await rotation.task(task.id)).range_snapshot).toBeNull();expect(maintenanceCalls).toBe(0);
 await repo.casTerminal(g.id,'aborted',new Date());
 const today=(await call('POST','/conversations/'+cid+'/messages',{content:'fictional active today, excluded from yesterday'})).message;
 await t.pool.query("UPDATE message SET created_at='2026-10-22T16:01:00Z' WHERE id=$1",[today.id]);
 const live=await repo.create({conversationId:cid,agentId:agent,status:'running',runtimeSnapshot:{runtime_type:'openai-compatible'},systemPromptSnapshot:''});
 await t.pool.query("INSERT INTO generation_message_link(id,generation_id,message_id,direction,seq_in_generation,role_snapshot,content_snapshot,is_trigger) VALUES($1,$2,$3,'input',1,'user',$4,true)",[ulid(),live.id,today.id,today.content]);
 await t.pool.query("UPDATE rotation_task_v1 SET retry_at=NULL WHERE id=$1",[task.id]);
 await getRotationRunner(app)!.tick();expect((await rotation.task(task.id)).status).toBe('completed');expect(JSON.stringify((await rotation.task(task.id)).range_snapshot)).toContain('fictional unfinished previous day');expect(JSON.stringify((await rotation.task(task.id)).range_snapshot)).not.toContain('fictional active today');expect((await repo.findById(live.id))!.status).toBe('running');await repo.casTerminal(live.id,'aborted',new Date());
});
it('expired lease recovery reuses the frozen range, failed writes never publish drafts and stale owners cannot rotate',async()=>{
 await generate('fictional restart checkpoint');const task=await rotation.enqueue(agent,'manual');
 await t.pool.query("UPDATE rotation_task_v1 SET status='running',lease_token='fictional-old-lease',lease_until=now()-interval '1 minute' WHERE id=$1",[task.id]);
 const old=await rotation.task(task.id),range=await rotation.freeze(old);expect(range!.source_ids).toHaveLength(2);
 await t.pool.query("UPDATE rotation_task_v1 SET lease_token='fictional-new-lease' WHERE id=$1",[task.id]);
 await expect(rotation.complete({...old,range_snapshot:range})).rejects.toMatchObject({code:'invalid_state'});expect(await currentEpoch(t.db,cid)).toBeUndefined();
 await getRotationRunner(app)!.tick();const recovered=await rotation.task(task.id);expect(recovered.status).toBe('completed');expect(recovered.range_snapshot!.version).toBe(range!.version);expect(recovered.lease_token).not.toBe(old.lease_token);
 expect(rotation.dto(recovered)).not.toHaveProperty('lease_token');expect(rotation.dto(recovered)).not.toHaveProperty('range_snapshot');
});
it('same new schema can enter read-only fallback and upgrade again without losing pending proposals or epochs',async()=>{
 await generate('fictional rollback source');proposals=[{kind:'create',payload:{section:'DAILY',title:'rollback kept',content:'fictional pending after upgrade',read_policy:'MANUAL'}}];const task=await run();
 const before=await review.list(agent),epoch=(await currentEpoch(t.db,cid))!;
 const readonly=buildApp({db:t.db,logger:false,config:{...loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'}),readOnlyMode:true},secretStore:new InMemorySecretStore(randomBytes(32).toString('base64'))});
 try{
  const headers={cookie};expect((await readonly.inject({method:'POST',url:'/api/v1/agents/'+agent+'/rotation/run',headers,payload:{confirm_cost:true}})).statusCode).toBe(503);
  const listed=await readonly.inject({url:'/api/v1/agents/'+agent+'/memory-review',headers});expect(listed.statusCode).toBe(200);expect(listed.json().proposals[0].id).toBe(before.proposals[0]!.id);
  expect((await readonly.inject({method:'POST',url:'/api/v1/agents/'+agent+'/memory-review/'+before.proposals[0]!.id+'/approve',headers,payload:{expected_version:1}})).statusCode).toBe(503);
 }finally{await readonly.close();}
 expect((await currentEpoch(t.db,cid))!.id).toBe(epoch.id);expect((await rotation.task(task.id)).status).toBe('completed');await generate('fictional resumed after readonly');expect((await review.list(agent)).pending_count).toBe(1);
});
it('long history is split into full causal chunks and synthesized without discarding earlier source generations',async()=>{
 const turns=[];for(let i=0;i<6;i++)turns.push(await generate('fictional long source '+i+'猫'.repeat(12000)));
 const task=await run();expect(task.status).toBe('completed');const parts=(await t.pool.query('SELECT * FROM rotation_part_v1 WHERE task_id=$1 ORDER BY ordinal',[task.id])).rows;
 expect(parts.filter(p=>p.phase==='chunk').length).toBeGreaterThan(1);expect(parts.at(-1).phase).toBe('final');expect(parts.every(p=>p.status==='completed')).toBe(true);
 const frozen=JSON.stringify(parts.filter(p=>p.phase==='chunk').map(p=>p.input_snapshot));for(const turn of turns)expect(frozen).toContain(turn.mid);
 expect(task.range_snapshot!.source_ids).toHaveLength(12);expect(task.attempts).toBe(1);expect(parts.every(p=>p.result&&Array.isArray(p.result.source_ids))).toBe(true);
},60000);
it('database running-task uniqueness prevents manual and midnight workers from owning the same conversation concurrently',async()=>{
 await rotation.save(agent,{enabled:true});const manual=await rotation.enqueue(agent,'manual'),midnight=await rotation.enqueue(agent,'midnight','2026-10-21',new Date('2026-10-22T12:00:00Z'));
 const results=await Promise.allSettled([manual,midnight].map(task=>t.pool.query("UPDATE rotation_task_v1 SET status='running' WHERE id=$1",[task.id])));
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);const failed=results.find(r=>r.status==='rejected')as PromiseRejectedResult;expect(failed.reason.code).toBe('23505');
 expect((await t.pool.query("SELECT count(*)::int n FROM rotation_task_v1 WHERE conversation_id=$1 AND status='running'",[cid])).rows[0].n).toBe(1);
});
it('release creation gate prevents a new model request racing the idle check until the protected transaction ends',async()=>{
 const msg=(await call('POST','/conversations/'+cid+'/messages',{content:'fictional release gate'})).message;
 const gate=await t.pool.connect();let pending:Promise<unknown>|undefined;
 try{
  await gate.query('BEGIN');await gate.query("SET LOCAL lock_timeout='3s'; LOCK TABLE generation,cc_session_binding,cc_generation_run,rotation_task_v1 IN ACCESS EXCLUSIVE MODE");
  expect((await gate.query("SELECT count(*)::int n FROM generation WHERE status IN ('pending','running','streaming')")).rows[0].n).toBe(0);
  pending=call('POST','/conversations/'+cid+'/generations',{message_ids:[msg.id]});await new Promise(r=>setTimeout(r,100));expect(wires).toHaveLength(0);
  await gate.query('ROLLBACK');const created=await pending as {generation:{generation_id:string}};await expect.poll(async()=>(await new GenerationRepository(t.db).findById(created.generation.generation_id))?.status).toBe('completed');expect(wires).toHaveLength(1);
 }finally{await gate.query('ROLLBACK');gate.release();if(pending)await pending;}
});

it.each(['reasoning-limit','reasoning-unknown','no-tools']as const)('persists real wire diagnostics and terminal part without repeating deterministic %s or touching formal data',async mode=>{
 await generate('fictional source for maintenance budget');maintenanceMode=mode;
 const task=await run();expect(task.status).toBe('failed');expect(task.attempts).toBe(1);expect(task.proposal_saved).toBe(false);expect(task.rotation_saved).toBe(false);
 expect(task.error_code).toBe(mode==='no-tools'?'maintenance_finish_missing':'maintenance_output_exhausted');
 const rows=(await t.pool.query('SELECT * FROM rotation_part_v1 WHERE task_id=$1',[task.id])).rows;expect(rows).toHaveLength(1);expect(rows[0].status).toBe('failed');expect(rows[0].result).toBeNull();
 const failures=(task.events as Array<Record<string,unknown>>).filter(e=>e.stage==='attempt_failed');expect(failures).toHaveLength(1);expect(failures[0]).toMatchObject({failure_stage:'validating_completion',retry_scheduled:false,diagnostics:{output_limit:2048,body_characters:mode==='no-tools'?27:0,tool_call_count:0,output_tokens:mode==='no-tools'?20:2048,reasoning_tokens:mode==='no-tools'?0:2039}});
 expect((failures[0]!.diagnostics as {rounds:Array<{finish_reason:string|null}>}).rounds[0]?.finish_reason).toBe(mode==='reasoning-limit'?'length':mode==='reasoning-unknown'?null:'stop');
 const count=maintenanceCalls;await getRotationRunner(app)!.tick();expect(maintenanceCalls).toBe(count);expect(await currentEpoch(t.db,cid)).toBeUndefined();
 expect(Number((await t.pool.query('SELECT count(*) FROM memory_review_v1 WHERE task_id=$1',[task.id])).rows[0].count)).toBe(0);
 expect(Number((await t.pool.query('SELECT count(*) FROM memory_mutation_v03 WHERE agent_id=$1',[agent])).rows[0].count)).toBe(0);
 const dto=rotation.dto(task);expect(dto.error_message).toContain(mode==='no-tools'?'完成工具':'输出额度不足');expect(JSON.stringify(failures)).not.toContain('fictional reasoning only');
});
it('successful tool loop persists every finish reason and keeps failure/rotation guards intact',async()=>{
 await generate('fictional complete tool loop');const task=await run();expect(task.status).toBe('completed');
 const gen=(await t.pool.query('SELECT generation_id FROM rotation_part_v1 WHERE task_id=$1',[task.id])).rows[0].generation_id;
 const event=(await t.pool.query("SELECT payload FROM generation_event WHERE generation_id=$1 AND event_type='generation.completed'",[gen])).rows[0].payload;
 expect(event.maintenance_diagnostics.output_limit).toBe(2048);expect(event.maintenance_diagnostics.rounds.map((r:{finish_reason:string})=>r.finish_reason)).toEqual(['tool_calls','tool_calls']);
 const tools=(await t.pool.query('SELECT tool_name,status FROM tool_call WHERE generation_id=$1 ORDER BY call_seq',[gen])).rows;expect(tools).toEqual([{tool_name:'skill_read',status:'completed'},{tool_name:'maintenance_finish',status:'completed'}]);
});

it('official GLM maintenance uses the bounded policy on the wire while normal chat does not force its local reserve into the request',async()=>{
 const connection=(await t.pool.query('SELECT provider_connection_id FROM runtime_config WHERE agent_id=$1',[agent])).rows[0].provider_connection_id;
 await t.pool.query("UPDATE provider_connection SET base_url='https://open.bigmodel.cn/api/paas/v4' WHERE id=$1",[connection]);
 await t.pool.query("UPDATE runtime_config SET model='glm-5.3-flashx' WHERE agent_id=$1",[agent]);
 await generate('fictional GLM source');expect(wires.at(-1)).not.toHaveProperty('max_tokens');expect(wires.at(-1)).not.toHaveProperty('reasoning_effort');
 const task=await run();expect(task.status).toBe('completed');
 const maint=wires.filter(w=>w.messages[0]!.content.includes('这是内部维护任务'));expect(maint.length).toBeGreaterThan(0);for(const w of maint)expect(w).toMatchObject({max_tokens:16384,reasoning_effort:'low'});
 const snap=(await t.pool.query("SELECT runtime_snapshot FROM generation WHERE runtime_snapshot->>'maintenance_task_id'=$1",[task.id])).rows[0].runtime_snapshot;
 const b=snap.context_policy.budget;expect(b.inputTokens+b.outputReserve+b.safetyReserve+b.toolReserve+b.noticeReserve).toBe(b.windowTokens);expect(b.maintenance.verifiedOutputLimit).toBe(131072);
});

it('rejects premature finish before persisting it, lets the same real tool loop read Skill and recover without another Generation',async()=>{
 await generate('fictional Skill guard source');maintenanceMode='finish-before-skill';
 const task=await run();expect(task.status).toBe('completed');expect(task.attempts).toBe(1);expect(task.rotation_saved).toBe(true);
 const generations=(await t.pool.query("SELECT id FROM generation WHERE runtime_snapshot->>'maintenance_task_id'=$1",[task.id])).rows;expect(generations).toHaveLength(1);
 const calls=(await t.pool.query('SELECT tool_name,status,error_code,error_detail,result FROM tool_call WHERE generation_id=$1 ORDER BY call_seq',[generations[0].id])).rows;
 expect(calls.map(c=>[c.tool_name,c.status])).toEqual([['maintenance_finish','failed'],['skill_read','completed'],['maintenance_finish','completed']]);
 expect(calls[0].result).toBeNull();expect(calls[0].error_code).toBe('tool_error');expect(calls[0].error_detail.message).toContain('请先调用 skill_read');expect(calls[2].result.saved).toBe(true);
 const part=(await t.pool.query('SELECT status,result FROM rotation_part_v1 WHERE task_id=$1',[task.id])).rows[0];expect(part.status).toBe('completed');expect(part.result.summary).toBe('fictional summary of this frozen range');
 expect(Number((await t.pool.query('SELECT count(*) FROM memory_mutation_v03 WHERE agent_id=$1',[agent])).rows[0].count)).toBe(0);
});

it('fits a 2169-character Skill and reference in a real 32K maintenance loop without a redundant post-finish request',async()=>{
 await generate('虚'.repeat(4500));const beforeMemory=await memory.list(agent);
 const prefix=skillDocument('fictional-headroom','');const document=prefix+'虚'.repeat(2169-Array.from(prefix).length);expect(Array.from(document)).toHaveLength(2169);
 const installed=await skills.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(document)},{path:'references/fictional.md',data:Buffer.from('虚'.repeat(460))}]),{type:'upload'},'fixture','127.0.0.1');skillId=installed.skill.id;
 await skills.grant(uid,agent,skillId,true,'fixture','127.0.0.1');await rotation.save(agent,{skill_id:skillId});
 await t.pool.query("UPDATE runtime_config SET params=jsonb_build_object('max_tokens',16384),capabilities=capabilities||'{\"context_window_mode\":\"manual\",\"context_window_tokens\":32768}'::jsonb WHERE agent_id=$1",[agent]);
 maintenanceMode='headroom';const task=await run();expect(task.status).toBe('completed');expect(task.rotation_saved).toBe(true);expect(task.attempts).toBe(1);expect(maintenanceCalls).toBe(3);
 const calls=(await t.pool.query("SELECT t.tool_name,t.result FROM tool_call t JOIN generation g ON g.id=t.generation_id WHERE g.runtime_snapshot->>'maintenance_task_id'=$1 ORDER BY t.call_seq,t.id",[task.id])).rows;
 expect(calls.map(c=>c.tool_name)).toEqual(['skill_read','skill_read_resource','maintenance_finish']);expect(calls[0].result.text).toBe(document);expect(calls[0].result.next_offset).toBeNull();expect(calls[1].result.text).toBe('虚'.repeat(460));
 expect(await memory.list(agent)).toEqual(beforeMemory);
});
it('keeps the real context budget error and does not repeat a deterministic failed paid configuration',async()=>{
 await generate('fictional source');maintenanceMode='context-exhausted';const before=await memory.list(agent),task=await run();
 expect(task.status).toBe('failed');expect(task.error_code).toBe('context_budget_exceeded');expect(task.attempts).toBe(1);expect(task.rotation_saved).toBe(false);expect(task.proposal_saved).toBe(false);expect(maintenanceCalls).toBe(1);
 expect((task.events as Array<Record<string,unknown>>).filter(e=>e.stage==='attempt_failed')).toMatchObject([{retry_scheduled:false,error_code:'context_budget_exceeded'}]);
 expect((await t.pool.query('SELECT status FROM rotation_part_v1 WHERE task_id=$1',[task.id])).rows.map(r=>r.status)).toEqual(['failed']);
 await getRotationRunner(app)!.tick();expect(maintenanceCalls).toBe(1);expect(await memory.list(agent)).toEqual(before);
 expect(rotation.dto(task).error_message).toContain('预算');
});

it('legacy custom titles resolve identically in chat and rotation without rewriting original titles, even for same-name conversations',async()=>{
 await t.pool.query("UPDATE conversation SET title='新的一页' WHERE id=$1",[cid]);
 await t.pool.query("INSERT INTO user_preferences(user_id,data,version,updated_at) VALUES($1,$2::jsonb,1,now()) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data",[uid,JSON.stringify({diary_v1:{conversations:{[cid]:{title:'蓝莓灯塔'}}}})]);
 const untitled=(await call('POST','/conversations',{agent_id:agent})).conversation.id;expect((await call('GET','/conversations?agent_id='+agent)).conversations.find((c:{id:string})=>c.id===untitled).title).toBeNull();
 const b=(await call('POST','/conversations',{agent_id:agent,title:'蓝莓灯塔'})).conversation.id;
 for(let i=0;i<2;i++){const chat=await call('GET','/conversations?agent_id='+agent),r=await call('GET','/agents/'+agent+'/rotation');expect(chat.conversations.find((c:{id:string})=>c.id===cid).title).toBe('蓝莓灯塔');expect(r.conversations.find((c:{id:string})=>c.id===cid).title).toBe('蓝莓灯塔');expect(r.saved_binding).toMatchObject({id:cid,title:'蓝莓灯塔',short_id:cid.slice(-6)});expect(r.conversations.filter((c:{title:string})=>c.title==='蓝莓灯塔')).toHaveLength(2);}
 expect((await t.pool.query('SELECT title FROM conversation WHERE id=$1',[cid])).rows[0].title).toBe('新的一页');
 await rotation.save(agent,{conversation_id:b});expect((await rotation.settings(agent)).saved_binding?.id).toBe(b);
});
it('A successful epoch never becomes B boundary; B new rounds alone rotate B and an existing B epoch remains independent on rebinding',async()=>{
 const a=await generate('fictional A source');const ta=await run(),epochA=await currentEpoch(t.db,cid);expect(ta.rotation_saved).toBe(true);
 const b=(await call('POST','/conversations',{agent_id:agent,title:'蓝莓灯塔'})).conversation.id;
 const first=await generate('fictional B first',b),second=await generate('fictional B second',b);
 const config=await rotation.save(agent,{conversation_id:b});const task=await rotation.enqueue(agent,'manual',undefined,new Date(),{conversationId:b,revision:config.binding_revision});expect(task.conversation_id).toBe(b);expect(task.snapshot.previous_boundary).toBe(0);
 await getRotationRunner(app)!.tick();const done=await rotation.task(task.id);expect(done.status).toBe('completed');expect(done.rotation_saved).toBe(true);expect(done.range_snapshot!.source_ids).toContain(first.mid);expect(done.range_snapshot!.source_ids).toContain(second.mid);expect(done.range_snapshot!.source_ids).not.toContain(a.mid);expect((await currentEpoch(t.db,cid))?.id).toBe(epochA?.id);
 const epochB=await currentEpoch(t.db,b);await rotation.save(agent,{conversation_id:cid});await rotation.save(agent,{conversation_id:b});const third=await generate('fictional B third',b);const next=await run();expect(next.conversation_id).toBe(b);expect(next.snapshot.previous_boundary).toBe(epochB?.boundary_user_seq);expect(next.range_snapshot!.source_ids).toContain(third.mid);expect(next.range_snapshot!.source_ids).not.toContain(first.mid);expect((await currentEpoch(t.db,cid))?.id).toBe(epochA?.id);expect((await currentEpoch(t.db,b))?.ordinal).toBe(2);
});
it('stale conversation ID or binding revision is atomically rejected before enqueue; binding changes preserve and cancel queued old work',async()=>{
 await generate('fictional A');const old=await rotation.config(agent),task=await rotation.enqueue(agent,'manual');
 const b=(await call('POST','/conversations',{agent_id:agent,title:'new binding'})).conversation.id;await rotation.save(agent,{conversation_id:b});expect((await rotation.task(task.id)).status).toBe('cancelled');
 const r=await app.inject({method:'POST',url:'/api/v1/agents/'+agent+'/rotation/run',headers:{cookie},payload:{confirm_cost:true,expected_conversation_id:cid,expected_binding_revision:old.binding_revision}});expect(r.statusCode).toBe(409);expect(maintenanceCalls).toBe(0);expect((await rotation.config(agent)).conversation_id).toBe(b);
 const queued=await rotation.enqueue(agent,'manual');await t.pool.query("UPDATE rotation_task_v1 SET status='running' WHERE id=$1",[queued.id]);await expect(rotation.save(agent,{conversation_id:cid})).rejects.toMatchObject({code:'invalid_state'});expect((await rotation.config(agent)).conversation_id).toBe(b);
});
it('newly bound B with stored user input but no Generation fails explicitly instead of falsely succeeding as no-new-chat',async()=>{
 await generate('fictional A');await run();const epochA=await currentEpoch(t.db,cid);
 const b=(await call('POST','/conversations',{agent_id:agent,title:'B pending source'})).conversation.id;await call('POST','/conversations/'+b+'/messages',{content:'fictional B ungenerated input'});await rotation.save(agent,{conversation_id:b});const task=await run();expect(task.conversation_id).toBe(b);expect(task.status).toBe('failed');expect(task.error_code).toBe('invalid_state');expect(task.rotation_saved).toBe(false);expect(await currentEpoch(t.db,b)).toBeUndefined();expect((await currentEpoch(t.db,cid))?.id).toBe(epochA?.id);
});
it.each(['length','empty','loop']as const)('normal API %s retains diagnostics/usage/tool results in actual PostgreSQL and private diagnostics after refresh',async mode=>{
 chatMode=mode;const m=(await call('POST','/conversations/'+cid+'/messages',{content:'PRIVATE_FICTIONAL_TRIGGER'})).message;
 const gid=(await call('POST','/conversations/'+cid+'/generations',{message_ids:[m.id]})).generation.generation_id;
 await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status,{timeout:15000}).toBe('failed');
 const expected=mode==='length'?'model_output_exhausted':mode==='empty'?'empty_response':'tool_round_limit';expect((await new GenerationRepository(t.db).findById(gid))?.errorCode).toBe(expected);
 const evt=(await t.pool.query("SELECT payload FROM generation_event WHERE generation_id=$1 AND event_type='generation.error'",[gid])).rows[0].payload;expect(evt.completion_diagnostics).toMatchObject({finish_reason:mode==='length'?'length':mode==='empty'?'stop':'tool_calls'});
 if(mode!=='loop'){const u=(await t.pool.query('SELECT output_tokens,reasoning_tokens FROM generation_usage WHERE generation_id=$1',[gid])).rows[0];expect(Number(u.output_tokens)).toBe(2048);expect(Number(u.reasoning_tokens)).toBe(2039);const parts=(await call('GET','/conversations/'+cid+'/messages')).messages;expect(JSON.stringify(parts)).toContain('PRIVATE_FICTIONAL_REASONING');if(mode==='length')expect(JSON.stringify(parts)).toContain('PRIVATE_FICTIONAL_PARTIAL');}
 else{const tools=(await t.pool.query('SELECT status FROM tool_call WHERE generation_id=$1',[gid])).rows;expect(tools).toHaveLength(11);expect(tools.every(t=>t.status==='completed')).toBe(true);expect(evt.completion_diagnostics.response_rounds).toBe(12);}
 const diagnostic=await call('GET','/diagnostics/errors');expect(diagnostic.events.some((e:{generationId:string;code:string;completion?:unknown})=>e.generationId===gid&&e.code===expected&&!!e.completion)).toBe(true);expect(JSON.stringify(diagnostic)).not.toContain('PRIVATE_FICTIONAL');
 chatMode='normal';await generate('new conversation unaffected',(await call('POST','/conversations',{agent_id:agent,title:'fictional recovery'})).conversation.id);
});
