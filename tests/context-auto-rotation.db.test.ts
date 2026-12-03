import {beforeAll,beforeEach,afterEach,afterAll,it,expect,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {buildApp,getRotationRunner} from '../src/server/app.js';
import {loadConfig} from '../src/config/load.js';
import {RuntimeRegistry} from '../src/runtime/registry.js';
import {OpenRouterRuntime} from '../src/runtime/openrouter/runtime.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ProviderConnectionRepository,RuntimeConfigRepository,ConversationRepository,GenerationRepository,MessageRepository,GenerationMessageLinkRepository} from '../src/repository/index.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {SkillService} from '../src/skills/service.js';
import {packageFiles} from '../src/skills/package.js';
import {RotationService} from '../src/rotation/service.js';
import {MemoryReviewService} from '../src/rotation/review.js';
import {measureContext,observeCompleted,rotationThreshold,scanAuto} from '../src/rotation/auto-trigger.js';
import {currentEpoch} from '../src/rotation/epoch.js';
import {resolveContextBudget} from '../src/context/budget.js';
import {MIN_PNG} from './helpers/image-fixtures.js';
import type {RuntimeSnapshot} from '../src/chat/types.js';
let t:TestDb,app:ReturnType<typeof buildApp>,dir:string,agent:string,cid:string,otherCid:string,uid:string,cookie:string,skills:SkillService,memory:ManagedMemoryService,service:RotationService,review:MemoryReviewService,skillId:string;
let plans:Array<()=>Promise<{name:string;args:Record<string,unknown>}>>,maintenanceCalls:number,stopReason:string,empty:boolean,normalWrite:boolean;
const wires:Record<string,unknown>[]=[];
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);dir=await mkdtemp('/tmp/yanlan-auto-rotation-');});
afterAll(async()=>{await t.pool.end();await rm(dir,{recursive:true,force:true});});
afterEach(async()=>{await app?.close();});
beforeEach(async()=>{
 await t.truncateAll();plans=[];maintenanceCalls=0;stopReason='stop';empty=false;normalWrite=false;wires.length=0;
 const user=await new UserAccountRepository(t.db).create({username:'fictional-auto-owner',passwordHash:'unused'});uid=user.id;
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid,{})).token;
 agent=(await new ActorRepository(t.db).create({slug:'fictional-auto',name:'虚构伙伴'})).id;
 await new AgentProfileRepository(t.db).upsert({agentId:agent,systemPrompt:'我是虚构伙伴，和猫猫一起生活。',userManaged:{configuration_state:'ready'}});
 const secret=new InMemorySecretStore(Buffer.alloc(32,9).toString('base64'));
 const provider=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'fixture',baseUrl:'https://fixture.example/v1',apiKeyCiphertext:Buffer.from(await secret.encrypt('fictional-only')),keyRef:'fictional'});
 await new RuntimeConfigRepository(t.db).create({agentId:agent,runtimeType:'openai-compatible',providerConnectionId:provider.id,model:'fictional',params:{},capabilities:{tools:true,context_window_mode:'manual',context_window_tokens:200000}});
 memory=new ManagedMemoryService(t.db);await memory.saveSettings(agent,{memory:'managed',tools:{}});skills=new SkillService(t.db);
 const installed=await skills.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from('---\nname: fictional-auto\ndescription: 虚构回顾参考\n---\n记忆是给未来自己的参考，不是角色扮演剧本。')}]),{type:'upload'},'fixture','127.0.0.1');skillId=installed.skill.id;await skills.grant(uid,agent,skillId,true,'fixture','127.0.0.1');
 cid=(await new ConversationRepository(t.db).create({agentId:agent,title:'虚构蓝莓灯塔'})).id;otherCid=(await new ConversationRepository(t.db).create({agentId:agent,title:'虚构其他聊天'})).id;
 service=new RotationService(t.db,skills,memory);review=new MemoryReviewService(t.db);await service.save(agent,{conversation_id:cid,skill_id:skillId,auto_enabled:true});
 const registry=new RuntimeRegistry().register('openai-compatible',snap=>new OpenRouterRuntime({params:(snap as RuntimeSnapshot).params,apiKey:'fictional',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body));wires.push(wire);const internal=String(wire.messages[0].content).includes('[后台上下文轮换权限]');
  let delta:unknown={content:'虚构正常回复'},finish='stop';
  if(!internal&&normalWrite&&!wire.messages.some((m:{role:string})=>m.role==='tool')){delta={tool_calls:[{index:0,id:'normal-native-write',type:'function',function:{name:'memory_create',arguments:JSON.stringify({section:'DAILY',title:'虚构日常直接写入',content:'正常聊天原逻辑',read_policy:'MANUAL'})}}]};finish='tool_calls';}
  if(internal){maintenanceCalls++;if(plans.length){const p=await plans.shift()!();delta={tool_calls:[{index:0,id:'auto-call-'+maintenanceCalls,type:'function',function:{name:p.name,arguments:JSON.stringify(p.args)}}]};finish='tool_calls';}else{delta=empty?{}:{content:'这次阶段性回顾完成。'};finish=stopReason;}}
  return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 }}));
 app=buildApp({db:t.db,logger:false,secretStore:secret,runtimeRegistry:registry,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});
});
async function call(method:'GET'|'POST'|'PUT',path:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload});expect(r.statusCode,r.body).toBeLessThan(400);return r.json();}
async function chat(content='虚构日常',conversation=cid,attachmentIds?:string[]){const m=(await call('POST','/conversations/'+conversation+'/messages',{content,...(attachmentIds?{attachment_ids:attachmentIds}:{})})).message;const g=(await call('POST','/conversations/'+conversation+'/generations',{message_ids:[m.id]})).generation.generation_id;await vi.waitFor(async()=>expect((await new GenerationRepository(t.db).findById(g))?.status).toBe('completed'),{timeout:10000});return g;}
async function task(){return(await t.pool.query("SELECT * FROM rotation_task_v1 WHERE mode='auto' ORDER BY created_at DESC LIMIT 1")).rows[0];}
async function seedRound(size:number,conversation=cid){
 const messages=new MessageRepository(t.db),user=await messages.create({conversationId:conversation,conversationSeq:await messages.nextConversationSeq(conversation),authorKind:'user',role:'user',content:'猫'.repeat(size)}),ai=await messages.create({conversationId:conversation,conversationSeq:await messages.nextConversationSeq(conversation),authorKind:'ai',authorId:agent,role:'assistant',content:'好',status:'complete'});
 const budget=resolveContextBudget({params:{},capabilities:{context_window_mode:'manual',context_window_tokens:200000},tools:[]});
 const gen=await new GenerationRepository(t.db).create({conversationId:conversation,agentId:agent,status:'completed',runtimeSnapshot:{runtime_type:'openai-compatible',model:'fictional',params:{},capabilities:{tools:true},context_policy:{budget,truncatedMessageCount:0}},systemPromptSnapshot:'',createdAt:new Date(),finishedAt:new Date()});
 const links=new GenerationMessageLinkRepository(t.db);for(const [i,m]of[user,ai].entries())await links.create({generationId:gen.id,messageId:m.id,direction:i?'output':'input',seqInGeneration:i+1,roleSnapshot:i?'assistant':'user',contentSnapshot:m.content,isTrigger:!i});return gen.id;
}
async function triggerRound(size=1000){
 await service.save(agent,{message_interval:31});
 for(let i=0;i<15;i++)await seedRound(1);
 return seedRound(size);
}
it('counts 99/100 new messages, ignores token-only 100k and deduplicates callbacks/restart',async()=>{
 const long=await seedRound(101000);await observeCompleted(service,long);expect(await task()).toBeUndefined();
 for(let i=0;i<48;i++)await seedRound(1);
 const gen=await seedRound(1),ai=(await t.pool.query("SELECT message_id FROM generation_message_link WHERE generation_id=$1 AND direction='output'",[gen])).rows[0].message_id;
 await t.pool.query('UPDATE message SET hidden=true WHERE id=$1',[ai]);
 expect(await measureContext(service,cid)).toMatchObject({message_count:99,message_interval:130,new_message_count:99,new_message_interval:100});await observeCompleted(service,gen);expect(await task()).toBeUndefined();
 await t.pool.query('UPDATE message SET hidden=false WHERE id=$1',[ai]);
 expect(await measureContext(service,cid)).toMatchObject({message_count:100,new_message_count:100,trigger_reason:'message_count'});
 await Promise.all([observeCompleted(service,gen),observeCompleted(service,gen)]);await scanAuto(service);
 expect((await t.pool.query("SELECT count(*)::int n FROM rotation_task_v1 WHERE mode='auto'")).rows[0].n).toBe(1);
 expect(rotationThreshold({inputTokens:20000})).toBe(16000);expect(rotationThreshold({inputTokens:200000})).toBe(160000);
});
it('normal completion including zero proposals publishes an epoch without skill-read or finish/propose tools',async()=>{
 empty=true;const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();
 const run=await task();expect(run.status).toBe('completed');expect(run.proposal_saved).toBe(true);expect(run.rotation_saved).toBe(true);expect(await currentEpoch(t.db,cid)).toBeTruthy();
 expect((await t.pool.query('SELECT count(*)::int n FROM memory_review_v1')).rows[0].n).toBe(0);
 const wire=wires.find(w=>String((w.messages as {content:string}[])[0].content).includes('[后台上下文轮换权限]'))!;
 const toolDefinitions=wire.tools as {function:{name:string;parameters:{properties:Record<string,unknown>}}}[];
 const names=toolDefinitions.map(t=>t.function.name);expect(names).toContain('memory_create');expect(names).not.toContain('maintenance_finish');expect(names).not.toContain('maintenance_propose');expect(JSON.stringify(wire)).toContain('无需重复读取以证明阅读');expect(maintenanceCalls).toBe(1);
 expect(Object.keys(toolDefinitions.find(t=>t.function.name==='memory_append')!.function.parameters.properties).sort()).toEqual(['content','id']);
 expect((wire.messages as {content:string}[])[0]!.content).toContain('即使 Skill 或历史示例包含 expected_version 或 operation_key，也无需填写这两个旧字段');
});
it('actual normal completion hook queues only its bound conversation and ordinary chat native writes remain direct',async()=>{
 plans=[async()=>({name:'memory_create',args:{section:'DAILY',title:'虚构普通记忆',content:'虚构内容',read_policy:'MANUAL'}})];
 await chat('虚构其他聊天',otherCid);expect(await task()).toBeUndefined();await service.save(agent,{message_interval:31});for(let i=0;i<15;i++)await seedRound(1);await chat('触发第32条消息');
 await vi.waitFor(async()=>expect(await task()).toBeTruthy());await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
 const pending=await review.list(agent);expect(pending.proposals).toHaveLength(1);expect((await memory.search(agent,{query:'虚构普通记忆'}))).toHaveLength(0);
 await review.decide(agent,String(pending.proposals[0]!.id),{expected_version:1},uid,true);expect((await memory.search(agent,{query:'虚构普通记忆'}))).toHaveLength(1);
});
it('converts multiple native writes and CAS/opinion/social changes to independent reviews without formal mutation',async()=>{
 const ordinary=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构待改',content:'原文',read_policy:'MANUAL'},'user:fixture'));
 const supplement=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构待补充',content:'原文',read_policy:'MANUAL'},'user:fixture'));
 const deleted=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构待删',content:'原文',read_policy:'MANUAL'},'user:fixture'));
 const opinion=record(await memory.mutate(agent,'create',{section:'AI_OPINIONS',title:'虚构观点',content:'旧观点',read_policy:'MANUAL'},'user:fixture'));
 plans=[async()=>({name:'memory_append',args:{id:supplement.id,expected_version:supplement.version,content:'虚构补充'}}),async()=>({name:'memory_update',args:{id:ordinary.id,expected_version:ordinary.version,content:'新正文'}}),async()=>({name:'memory_delete',args:{id:deleted.id,expected_version:deleted.version}}),async()=>({name:'memory_change_opinion',args:{id:opinion.id,expected_version:opinion.version,new_content:'新观点',reason:'虚构的新证据',change_kind:'change'}}),async()=>({name:'social_person_create',args:{owner:'ASSISTANT',name:'虚构蓝莓',first_impression:'虚构人物'}}),async()=>{const p=(await t.pool.query("SELECT id FROM memory_review_v1 WHERE task_id=$1 AND payload->>'entity'='person'",[(await task()).id])).rows[0];return{name:'social_event_create',args:{person_id:p.id,title:'虚构事件',content:'只用于隔离测试'}};}];
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
 const pending=(await review.list(agent)).proposals;expect(pending).toHaveLength(6);expect((await memory.get(agent,String(ordinary.id))).content).toBe('原文');expect((await memory.get(agent,String(deleted.id))).content).toBe('原文');
 const person=pending.find(p=>record(p.payload).entity==='person')!,event=pending.find(p=>record(p.payload).entity==='event')!;
 await expect(review.decide(agent,String(event.id),{expected_version:1},uid,true)).rejects.toMatchObject({code:'version_conflict'});
 await review.decide(agent,String(person.id),{expected_version:1},uid,true);await review.decide(agent,String(event.id),{expected_version:1},uid,true);
 for(const p of pending.filter(p=>p.id!==person.id&&p.id!==event.id))await review.decide(agent,String(p.id),{expected_version:1},uid,true);
 expect((await memory.get(agent,String(ordinary.id))).content).toBe('新正文');expect((await memory.get(agent,String(opinion.id))).content).toBe('新观点');
});
it.each(['length','tool_calls','network_error'])('abnormal final reason %s fails without publishing drafts, epoch, or same-epoch paid retry',async reason=>{
 stopReason=reason;const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('failed');expect(await currentEpoch(t.db,cid)).toBeUndefined();const calls=maintenanceCalls;await chat('失败后的正常新消息仍可继续');await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect(maintenanceCalls).toBe(calls);
});
it.each(['memory_delete','unresolved_no_match'])('fixed-card %s and unresolved native write errors fail safely; rejects stale binding save',async kind=>{
 const anchor=(await memory.anchors(agent))[0]!;
 plans=kind==='memory_delete'
  ?[async()=>({name:'memory_delete',args:{id:anchor.id,expected_version:anchor.version}})]
  :[async()=>({name:'memory_get',args:{id:anchor.id}}),async()=>({name:'memory_update',args:{id:anchor.id,edits:[{old_text:'missing-fictional-anchor-string',new_text:'x'}]}})];
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('failed');expect(await currentEpoch(t.db,cid)).toBeUndefined();expect(await memory.get(agent,anchor.id)).toBeTruthy();
 const revision=(await service.config(agent)).binding_revision;await service.save(agent,{conversation_id:otherCid});await expect(service.save(agent,{conversation_id:cid,expected_binding_revision:revision})).rejects.toMatchObject({code:'version_conflict'});
 const r=await app.inject({method:'POST',url:'/api/v1/agents/'+agent+'/rotation/run',headers:{cookie},payload:{confirm_cost:true}});expect(r.statusCode).toBe(200);expect(r.json()).toMatchObject({ok:false,no_new_chat:true});
});
it('fixed-card memory_append stages modify proposal in auto rotation without mutating live card until approved',async()=>{
 const anchor=(await memory.anchors(agent))[0]!;const originalContent=anchor.content;
 plans=[async()=>({name:'memory_get',args:{id:anchor.id}}),async()=>({name:'memory_append',args:{id:anchor.id,content:'虚构固定卡追加一行'}})];
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();
 expect((await task()).status).toBe('completed');expect((await memory.get(agent,anchor.id)).content).toBe(originalContent);
 const pending=(await review.list(agent)).proposals;expect(pending).toHaveLength(1);expect(pending[0]!.kind).toBe('modify');
 await review.decide(agent,String(pending[0]!.id),{expected_version:1},uid,true);
 expect((await memory.get(agent,anchor.id)).content).toContain('虚构固定卡追加一行');
});
it.each(['all-read','partial-read','explicit-skip','retry'] as const)('checks every related card before completing an interrupted memory_create (%s)', async disposition=>{
 const first=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构关联来源甲',content:'虚构来源',read_policy:'MANUAL'},'user:fixture'));
 const second=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构关联来源乙',content:'虚构来源',read_policy:'MANUAL'},'user:fixture'));
 const args={
  section:'DAILY',title:'虚构关联新记忆',content:'虚构内容',read_policy:'MANUAL',
  related_to:[{id:first.id,kind:'same_topic'},{id:second.id,kind:'same_topic'}],
 };
 plans=[
  async()=>({name:'memory_create',args:{section:'DAILY',title:'虚构独立建议',content:'虚构内容',read_policy:'MANUAL'}}),
  async()=>({name:'memory_create',args}),
  async()=>({name:'memory_get',args:{id:first.id}}),
 ];
 if(disposition==='all-read'||disposition==='retry'){
  plans.push(async()=>({name:'memory_get',args:{id:second.id}}));
 }
 if(disposition==='explicit-skip'){
  plans.push(async()=>({name:'memory_update',args:{id:second.id,no_change:true}}));
 }
 if(disposition==='retry')plans.push(async()=>({name:'memory_create',args}));

 await observeCompleted(service,await triggerRound());
 await getRotationRunner(app)!.tick();

 const run=await task();
 const completed=disposition!=='partial-read';
 expect(run).toMatchObject({status:completed?'completed':'failed',rotation_saved:completed});
 expect(Boolean(await currentEpoch(t.db,cid))).toBe(completed);
 const calls=(await t.pool.query('SELECT c.result FROM rotation_part_v1 p JOIN tool_call c ON c.generation_id=p.generation_id WHERE p.task_id=$1 ORDER BY c.call_seq',[run.id])).rows;
 expect(calls[1]?.result).toMatchObject({ok:false,status:'needs_read',formal_memory_modified:false});
 expect(await memory.search(agent,{query:args.title})).toEqual([]);
 const reviews=(await t.pool.query('SELECT status FROM memory_review_v1 WHERE task_id=$1 ORDER BY id',[run.id])).rows;
 expect(reviews).toEqual(disposition==='retry'?[{status:'pending'},{status:'pending'}]:[{status:completed?'pending':'draft'}]);
});
it.each(['reread','unrelated-read','retry'] as const)('handles a stale explicit append version without writing live memory (%s)', async disposition=>{
 const [anchor,unrelated]=await memory.anchors(agent);
 const current=record(await memory.mutate(agent,'update',{id:anchor!.id,expected_version:anchor!.version,content:'虚构的当前版本'},'user:fixture'));
 const args={id:anchor!.id,expected_version:anchor!.version,content:'虚构追加建议'};
 plans=[
  async()=>({name:'memory_append',args}),
  async()=>({name:'memory_get',args:{id:disposition==='unrelated-read'?unrelated!.id:anchor!.id}}),
 ];
 if(disposition==='retry')plans.push(async()=>({name:'memory_append',args:{id:anchor!.id,content:args.content}}));

 await observeCompleted(service,await triggerRound());
 await getRotationRunner(app)!.tick();

 const run=await task();
 const completed=disposition!=='unrelated-read';
 expect(run).toMatchObject({status:completed?'completed':'failed',rotation_saved:completed});
 expect(Boolean(await currentEpoch(t.db,cid))).toBe(completed);
 const calls=(await t.pool.query('SELECT c.status,c.result FROM rotation_part_v1 p JOIN tool_call c ON c.generation_id=p.generation_id WHERE p.task_id=$1 ORDER BY c.call_seq',[run.id])).rows;
 expect(calls[0]).toMatchObject({status:'completed',result:{ok:false,status:'conflict',formal_memory_modified:false,memory:{id:anchor!.id}}});
 expect(await memory.get(agent,anchor!.id)).toMatchObject({version:current.version,content:current.content});
 const reviews=(await t.pool.query('SELECT status,target_version FROM memory_review_v1 WHERE task_id=$1',[run.id])).rows;
 expect(reviews).toEqual(disposition==='retry'?[{status:'pending',target_version:current.version}]:[]);
});
it('ordinary chat native writing stays direct with no review entry',async()=>{
 normalWrite=true;await service.save(agent,{auto_enabled:false});await chat('请记住虚构内容');expect(await memory.search(agent,{query:'虚构日常直接写入'})).toHaveLength(1);expect((await review.list(agent)).proposals).toHaveLength(0);
});
it('replays frozen HTML, image bytes and native tool causality into maintenance without re-executing old tools',async()=>{
 await t.pool.query("UPDATE runtime_config SET capabilities=jsonb_set(capabilities,'{image}','true') WHERE agent_id=$1",[agent]);
 const upload=async(name:string,bytes:Buffer)=>{const boundary='fictional-auto-upload';const r=await app.inject({method:'POST',url:'/api/v1/attachments',headers:{cookie,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),bytes,Buffer.from(`\r\n--${boundary}--\r\n`)] )});expect(r.statusCode,r.body).toBe(201);return r.json().attachment.id as string;};
 const html=await upload('fictional.html',Buffer.from('<html>fictional-original-maintenance-file</html>')),png=await upload('fictional.png',MIN_PNG);
 await service.save(agent,{message_interval:31});for(let i=0;i<15;i++)await seedRound(1);
 normalWrite=true;await chat('虚构附件轮换',cid,[html,png]);normalWrite=false;
 const originalCalls=(await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_create'")).rows[0].n;
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
 const wire=wires.find(w=>String((w.messages as {content:string}[])[0].content).includes('[后台上下文轮换权限]'))!;expect(JSON.stringify(wire)).toContain('fictional-original-maintenance-file');expect(JSON.stringify(wire)).toContain('data:image/png;base64,');
 const messages=wire.messages as {role:string;tool_calls?:unknown[];content:unknown}[];const tool=messages.findIndex(m=>m.role==='tool');expect(tool).toBeGreaterThan(0);expect(messages[tool-1]!.tool_calls).toHaveLength(1);expect(JSON.stringify(messages[tool])).toContain('正常聊天原逻辑');
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_create'")).rows[0].n).toBe(originalCalls);expect((await t.pool.query('SELECT count(*)::int n FROM attachment_asset')).rows[0].n).toBe(2);
});
it('clear preserves fixed slot and append epoch; USER_OPINIONS approval still needs explicit user confirmation',async()=>{
 const anchor=(await memory.anchors(agent))[0]!;await t.pool.query("INSERT INTO memory_append_v03(id,memory_id,content) VALUES('fixture-legacy-append',$1,'旧的虚构追加')",[anchor.id]);const fixed=await memory.get(agent,anchor.id);
 const opinion=record(await memory.mutate(agent,'create',{section:'USER_OPINIONS',title:'虚构用户观点',content:'原观点',read_policy:'MANUAL'},'user:fixture'));
 plans=[async()=>({name:'memory_clear',args:{id:fixed.id,expected_version:fixed.version}}),async()=>({name:'memory_change_opinion',args:{id:opinion.id,expected_version:opinion.version,new_content:'待本人确认的新观点',reason:'仅虚构验收',change_kind:'change'}})];const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
 const pending=(await review.list(agent)).proposals;expect(pending).toHaveLength(2);const clear=pending.find(p=>record(p.payload).clear_current)!,change=pending.find(p=>!record(p.payload).clear_current)!;
 expect((await memory.get(agent,anchor.id)).appends).toHaveLength(1);await review.decide(agent,String(clear.id),{expected_version:1},uid,true);const now=await memory.get(agent,anchor.id);expect(now.appends).toHaveLength(0);expect(now.append_epoch).toBeGreaterThan(fixed.append_epoch);expect((await memory.history(agent,anchor.id)).items[0]!.operation).toBe('clear');
 await expect(review.decide(agent,String(change.id),{expected_version:1},uid,true)).rejects.toMatchObject({code:'validation_error'});await review.decide(agent,String(change.id),{expected_version:1,confirm_user_opinion:true},uid,true);expect((await memory.get(agent,String(opinion.id))).content).toBe('待本人确认的新观点');
});
it('normal chat added during review remains beyond the frozen boundary and cannot be marked already reviewed',async()=>{
 const original=await triggerRound();await observeCompleted(service,original);
 let newer:string|undefined;plans=[async()=>{newer=await chat('冻结后新产生的虚构正常聊天');return{name:'memory_create',args:{section:'DAILY',title:'冻结边界虚构提案',content:'只针对冻结输入',read_policy:'MANUAL'}};}];
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');const epoch=await currentEpoch(t.db,cid);const latest=(await t.pool.query('SELECT max(m.conversation_seq)::int AS n FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=$1 AND l.is_trigger',[newer])).rows[0].n;
 expect(epoch!.boundary_user_seq).toBeLessThan(latest);expect(epoch!.basis_generation_ids).not.toContain(newer);
});
it('completed tasks remain idempotent on subsequent scans',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();const completed=await task(),count=maintenanceCalls;await getRotationRunner(app)!.tick();await scanAuto(service);expect(maintenanceCalls).toBe(count);expect((await task()).id).toBe(completed.id);
});
it('recovers a persisted completed generation checkpoint after restart without another model call',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);
 const interrupted=vi.spyOn(RotationService.prototype,'complete').mockRejectedValueOnce(new Error('fictional crash before commit'));
 try{await getRotationRunner(app)!.tick();}finally{interrupted.mockRestore();}
 const before=await task();expect(before.status).toBe('failed');expect(await currentEpoch(t.db,cid)).toBeUndefined();const calls=maintenanceCalls;
 // Recreate the durable lease-expired state a process death leaves at this exact checkpoint.
 await t.pool.query("UPDATE rotation_task_v1 SET status='running',lease_until=now()-interval '1 minute',error_code=NULL WHERE id=$1",[before.id]);
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');expect(await currentEpoch(t.db,cid)).toBeTruthy();expect(maintenanceCalls).toBe(calls);
});
it('refuses to publish drafts or replace an epoch that changed after the input was frozen',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);
 plans=[async()=>{const id=(await import('../src/types/ulid.js')).ulid();await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,1,'[]','[]',$3)",[id,cid,(await task()).id]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[id,cid]);return{name:'memory_create',args:{section:'DAILY',title:'虚构旧周期建议',content:'不应发布',read_policy:'MANUAL'}};}];
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('failed');expect((await task()).error_code).toBe('version_conflict');expect((await review.list(agent)).proposals).toHaveLength(0);expect((await t.pool.query('SELECT count(*)::int n FROM context_epoch_v1')).rows[0].n).toBe(1);
});
it('does not mark an edited frozen turn as reviewed or publish proposals based on its obsolete version',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);const mid=(await t.pool.query('SELECT message_id FROM generation_message_link WHERE generation_id=$1 AND is_trigger',[gen])).rows[0].message_id;
 plans=[async()=>{const response=await app.inject({method:'PATCH',url:'/api/v1/conversations/'+cid+'/messages/'+mid,headers:{cookie},payload:{content:'虚构编辑后的新版本'}});expect(response.statusCode).toBe(200);return{name:'memory_create',args:{section:'DAILY',title:'冻结旧版本建议',content:'不得发布为当前审核',read_policy:'MANUAL'}};}];
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('failed');expect((await task()).error_code).toBe('version_conflict');expect(await currentEpoch(t.db,cid)).toBeUndefined();expect((await review.list(agent)).proposals).toHaveLength(0);expect((await t.pool.query('SELECT count(*)::int n FROM message_revision')).rows[0].n).toBe(1);
});
it('small windows trigger using real maintenance headroom before the normal input boundary',async()=>{
 await t.pool.query('UPDATE runtime_config SET capabilities=$1 WHERE agent_id=$2',[{tools:true,context_window_mode:'manual',context_window_tokens:32768},agent]);await chat('虚构的小窗口聊天');
 const settings=await call('GET','/agents/'+agent+'/rotation');expect(settings.observation.threshold).toBeLessThan(100000);expect(settings.observation.threshold).toBeGreaterThan(0);await chat('猫'.repeat(settings.observation.threshold));
 await vi.waitFor(async()=>expect(await task()).toBeTruthy());await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
});
it('native social update/delete preserve the formal graph until each review is approved',async()=>{
 const person=record(await memory.social(agent,'person_create',{owner:'ASSISTANT',name:'虚构人物甲',first_impression:'原印象'},'user:fixture'));
 const other=record(await memory.social(agent,'person_create',{owner:'USER',name:'虚构人物乙',first_impression:'原印象'},'user:fixture'));
 const event=record(await memory.social(agent,'event_create',{person_id:person.id,title:'旧事件标题',content:'原事件'},'user:fixture'));
 const deleted=record(await memory.social(agent,'event_create',{person_id:other.id,title:'待删事件',content:'原事件'},'user:fixture'));
 plans=[async()=>({name:'social_person_update',args:{id:person.id,expected_version:person.version,first_impression:'新印象'}}),async()=>({name:'social_event_update',args:{id:event.id,expected_version:event.version,title:'新事件标题'}}),async()=>({name:'social_event_delete',args:{id:deleted.id,expected_version:deleted.version}}),async()=>({name:'social_person_delete',args:{id:other.id,expected_version:other.version}})];
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');const pending=(await review.list(agent)).proposals;expect(pending).toHaveLength(4);
 const before=(await t.pool.query('SELECT data FROM social_person_v03 WHERE id=$1',[person.id])).rows[0];expect(before.data.first_impression).toBe('原印象');for(const p of pending)await review.decide(agent,String(p.id),{expected_version:1},uid,true);
 expect((await t.pool.query('SELECT data FROM social_person_v03 WHERE id=$1',[person.id])).rows[0].data.first_impression).toBe('新印象');expect((await t.pool.query('SELECT title FROM social_event_v03 WHERE id=$1',[event.id])).rows[0].title).toBe('新事件标题');expect((await t.pool.query('SELECT deleted_at FROM social_person_v03 WHERE id=$1',[other.id])).rows[0].deleted_at).toBeTruthy();
});
it('memory version conflicts and cross-agent target IDs cannot become writable review proposals',async()=>{
 const foreign=(await new ActorRepository(t.db).create({slug:'fictional-foreign',name:'虚构隔离伙伴'})).id;await memory.saveSettings(foreign,{memory:'managed',tools:{}});const target=record(await memory.mutate(foreign,'create',{section:'DAILY',title:'另一个伙伴的虚构记忆',content:'不应改动',read_policy:'MANUAL'},'user:fixture'));
 plans=[async()=>({name:'memory_update',args:{id:target.id,expected_version:target.version,content:'越权尝试'}})];const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('failed');expect((await review.list(agent)).proposals).toHaveLength(0);expect((await memory.get(foreign,String(target.id))).content).toBe('不应改动');
});
function record(x:unknown){return x as Record<string,unknown>;}

it('uses latest Claude request occupancy, never aggregate billing, and invalidates old-epoch samples',async()=>{
 const id=await seedRound(1000);await t.pool.query("UPDATE generation SET runtime_snapshot=runtime_snapshot||$2::jsonb WHERE id=$1",[id,JSON.stringify({runtime_type:'external',native_context_usage:{source:'claude-message-usage',input_tokens:20000,output_tokens:500}})]);
 await t.pool.query("INSERT INTO generation_usage(generation_id,input_tokens,accuracy,created_at) VALUES($1,999999,'official',now())",[id]);expect(await measureContext(service,cid)).toMatchObject({tokens:20500,source:'claude-message-usage',message_count:2});await observeCompleted(service,id);expect(await task()).toBeUndefined();
 const threshold=(await measureContext(service,cid))!.threshold;await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{native_context_usage,input_tokens}',to_jsonb($2::int)) WHERE id=$1",[id,threshold-501]);await observeCompleted(service,id);expect(await task()).toBeUndefined();
 await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{native_context_usage,input_tokens}',to_jsonb($2::int)) WHERE id=$1",[id,threshold-500]);await observeCompleted(service,id);const queued=await task();expect(queued).toBeTruthy();expect(queued.snapshot.observation.tokens).toBe(threshold);expect(queued.snapshot.observation.trigger_reason).toBe('context_window');
 const eid=(await import('../src/types/ulid.js')).ulid();await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,1,'[]','[]',$3)",[eid,cid,queued.id]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[eid,cid]);expect((await measureContext(service,cid))?.source).toBe('server-estimate');
});
it('includes frozen tool declaration overhead but labels old aggregate usage only as a non-trigger reference',async()=>{
 // 1000-char user round + frozen [YYYY-MM-DD HH:mm]\n prefix (+5 tokens) + 1-char reply + 4000 toolReserve = 5006
 const id=await seedRound(1000);await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot||'{\"runtime_type\":\"external\"}'::jsonb,'{context_policy,budget,toolReserve}','4000') WHERE id=$1",[id]);await t.pool.query("INSERT INTO generation_usage(generation_id,input_tokens,accuracy,created_at) VALUES($1,999999,'official',now())",[id]);expect(await measureContext(service,cid)).toMatchObject({tokens:5006,source:'server-estimate',upstream_input_reference:999999});await observeCompleted(service,id);expect(await task()).toBeUndefined();
});

it('persists real Worker IPC request counters through the production adapter; unsupported retry stays rejected and compaction clears occupancy',async()=>{
 const{CcWorkerServer,FakeCcRuntimeAdapter}=await import('../src/cc-worker/index.js');const{ExternalRuntimeConfigRepository}=await import('../src/repository/index.js');const{ExternalRuntimeSecretService}=await import('../src/external-runtime/external-runtime-secret.js');
 let runs=0;const adapter={run:(request:Parameters<InstanceType<typeof FakeCcRuntimeAdapter>['run']>[0])=>{const first=runs++===0;return new FakeCcRuntimeAdapter([
  {type:'event',value:{type:'system',subtype:'init',session_id:'fictional-measure-session'}},
  {type:'event',value:{type:'assistant',message:{content:[],usage:{input_tokens:600,cache_read_input_tokens:first?21000:80000,cache_creation_input_tokens:625,output_tokens:565}}}},
  ...(!first?[{type:'event' as const,value:{type:'system',subtype:'compact_boundary'}}]:[]),
  {type:'event',value:{type:'result',result:'fictional only',usage:{input_tokens:88888,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:565}}},
  {type:'exit',code:0}
 ]).run(request);}};
 const worker=new CcWorkerServer({adapter,serviceToken:'fictional-worker-only',version:'fixture',dependencyReady:async()=>true});const socket=dir+'/context-worker.sock';await worker.listen(socket);
 try{const secret=new InMemorySecretStore(Buffer.alloc(32,9).toString('base64'));const external=await new ExternalRuntimeSecretService(new ExternalRuntimeConfigRepository(t.db),secret).create({name:'fictional context worker',baseUrl:'http+unix://'+encodeURIComponent(socket),authToken:'fictional-worker-only'});await t.pool.query("UPDATE runtime_config SET runtime_type='external',provider_connection_id=NULL,external_runtime_config_id=$1,model='claude-sonnet-4-6',params='{\"adapter\":\"claude-code\"}' WHERE agent_id=$2",[external.id,agent]);
  await app.close();app=buildApp({db:t.db,logger:false,secretStore:secret,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});const id=await chat('fictional context measurement');
  expect((await new GenerationRepository(t.db).findById(id))?.runtimeSnapshot).toMatchObject({native_context_usage:{source:'claude-message-usage',input_tokens:22225,output_tokens:565}});expect(await measureContext(service,cid)).toMatchObject({tokens:22790,source:'claude-message-usage'});
  const refused=await app.inject({method:'POST',url:'/api/v1/generations/'+id+'/retry',headers:{cookie},payload:{}});expect(refused.statusCode).toBe(409);const next=await chat('fictional resumed session with compaction');await vi.waitFor(async()=>expect((await new GenerationRepository(t.db).findById(next))?.status).toBe('completed'),{timeout:10000});expect(((await new GenerationRepository(t.db).findById(next))?.runtimeSnapshot as RuntimeSnapshot).native_context_usage).toBeUndefined();expect((await measureContext(service,cid))?.source).toBe('server-estimate');expect(await task()).toBeUndefined();
 }finally{await worker.close();}
});

it('cancelled saved text stays visible but does not enter automatic triggers, rotation, or its epoch basis',async()=>{
 const pending=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构取消发送保留原文'})).message;
 const path='/conversations/'+cid+'/messages/'+pending.id+'/cancel-send';
 expect((await call('POST',path,{})).cancelled).toBe(true);
 expect((await call('POST',path,{})).cancelled).toBe(true);
 const raw=await new MessageRepository(t.db).findById(pending.id);expect(raw?.content).toBe('虚构取消发送保留原文');expect(raw?.deletedAt).toBeNull();expect(raw?.hidden).toBe(false);
 const reject=await app.inject({method:'POST',url:'/api/v1/conversations/'+cid+'/generations',headers:{cookie},payload:{message_ids:[pending.id]}});expect(reject.statusCode).toBe(409);
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();
 const run=await task();expect(run.status).toBe('completed');expect(run.range_snapshot.source_ids).not.toContain(pending.id);
 expect((await currentEpoch(t.db,cid))?.basis_message_ids).not.toContain(pending.id);
 expect(run.range_snapshot.rounds.flatMap((r:{messages:{content:string}[]})=>r.messages).some((m:{content:string})=>m.content==='虚构取消发送保留原文')).toBe(false);
});
it('an old unsubmitted message cannot freeze rotation after a later successful retry with a new message',async()=>{
 const abandoned=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构网络断开留下的旧消息'})).message;
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();
 const run=await task();expect(run.status).toBe('completed');expect(run.range_snapshot.source_ids).not.toContain(abandoned.id);
 expect((await new MessageRepository(t.db).findById(abandoned.id))?.deletedAt).toBeNull();expect((await currentEpoch(t.db,cid))?.basis_message_ids).not.toContain(abandoned.id);
});
it('the latest uncertain send still delays rotation, even after a long delay; explicit cancellation unblocks the same task',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);
 const m=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构仍在提交的消息'})).message;
 await t.pool.query("UPDATE message SET created_at=now()-interval '2 days' WHERE id=$1",[m.id]);
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('waiting');expect((await task()).stage).toBe('waiting_chat_submission');expect(maintenanceCalls).toBe(0);expect(await currentEpoch(t.db,cid)).toBeUndefined();
 await call('POST','/conversations/'+cid+'/messages/'+m.id+'/cancel-send',{});
 await t.pool.query("UPDATE rotation_task_v1 SET retry_at=now()-interval '1 second' WHERE id=$1",[(await task()).id]);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
});
it('cancellation cannot cross conversations or cancel an already linked generation, and requires device authentication',async()=>{
 const pending=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构权限测试'})).message;
 const path='/api/v1/conversations/'+cid+'/messages/'+pending.id+'/cancel-send';
 expect((await app.inject({method:'POST',url:path,payload:{}})).statusCode).toBe(401);
 expect((await app.inject({method:'POST',url:'/api/v1/conversations/'+otherCid+'/messages/'+pending.id+'/cancel-send',headers:{cookie},payload:{}})).statusCode).toBe(404);
 const result=await call('POST','/conversations/'+cid+'/generations',{message_ids:[pending.id]});
 const cancel=await call('POST',path.slice('/api/v1'.length),{});expect(cancel.cancelled).toBe(false);expect(cancel.generation_id).toBe(result.generation.generation_id);
 expect((await new MessageRepository(t.db).findById(pending.id))?.sourceEvent).toBeNull();
});
it('cancellation and creation serialize: either a cancelled message or the original Generation, never both',async()=>{
 const m=(await call('POST','/conversations/'+cid+'/messages',{content:'虚构取消并发生成'})).message;
 const [cancel,generate]=await Promise.all([
  app.inject({method:'POST',url:'/api/v1/conversations/'+cid+'/messages/'+m.id+'/cancel-send',headers:{cookie},payload:{}}),
  app.inject({method:'POST',url:'/api/v1/conversations/'+cid+'/generations',headers:{cookie},payload:{message_ids:[m.id]}}),
 ]);
 expect(cancel.statusCode).toBe(200);
 const links=(await t.pool.query('SELECT generation_id FROM generation_message_link WHERE message_id=$1 AND is_trigger',[m.id])).rows;
 if(cancel.json().cancelled){expect(generate.statusCode).toBe(409);expect(links).toHaveLength(0);}
 else {expect(generate.statusCode).toBe(202);expect(links).toHaveLength(1);expect(cancel.json().generation_id).toBe(links[0].generation_id);}
});

it('keeps thirty visible messages as the next-cycle baseline, then counts only actual new messages and tool calls add zero',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();
 const first=await task(),epoch=await currentEpoch(t.db,cid);expect(first.status).toBe('completed');expect(epoch?.basis_message_ids).toHaveLength(30);
 expect(await measureContext(service,cid)).toMatchObject({message_count:30,message_interval:31});
 const next=await seedRound(1);await t.pool.query("INSERT INTO tool_call(id,generation_id,call_seq,tool_name,tool_kind,arguments,result,status) VALUES('fictional-count-tool',$1,1,'fictional_tool','builtin','{}','{\"value\":\"fictional\"}','completed')",[next]);
 expect(await measureContext(service,cid)).toMatchObject({message_count:32,trigger_reason:'message_count'});
 await observeCompleted(service,next);expect((await task()).snapshot.created_epoch).toBe(epoch!.id);
 await getRotationRunner(app)!.tick();expect((await task()).rotation_saved).toBe(true);expect((await currentEpoch(t.db,cid))!.id).not.toBe(epoch!.id);
 expect(await measureContext(service,cid)).toMatchObject({message_count:30});
 const originalCount=(await t.pool.query('SELECT count(*)::int n FROM message WHERE conversation_id=$1',[cid])).rows[0].n;expect(originalCount).toBe(34);
});
it('saves a custom interval, rejects an interval no larger than retained history and preserves the setting across reads',async()=>{
 expect((await service.config(agent)).message_interval).toBe(130);
 await service.save(agent,{message_interval:300});expect((await service.settings(agent,uid)).config.message_interval).toBe(300);
 for(const value of [30,0,1.5,10001,'230'])await expect(service.save(agent,{message_interval:value})).rejects.toMatchObject({code:'validation_error'});
 expect((await service.config(agent)).message_interval).toBe(300);
});

it('counts a visible wakeup reply without a fake user message and rotates after the same user boundary',async()=>{
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();const epoch=(await currentEpoch(t.db,cid))!;
 const at=new Date(),message=await new MessageRepository(t.db).create({conversationId:cid,conversationSeq:await new MessageRepository(t.db).nextConversationSeq(cid),authorKind:'ai',role:'assistant',content:'虚构主动消息',status:'complete'});
 const budget=resolveContextBudget({params:{},capabilities:{context_window_mode:'manual',context_window_tokens:200000},tools:[]});
 const wake={runId:'fictional-count-wake',planId:'fictional-plan',version:1,name:'虚构唤醒',prompt:'虚构',source:'scheduled',scheduledAt:at.toISOString(),actualAt:at.toISOString()};
 const g=await new GenerationRepository(t.db).create({conversationId:cid,agentId:agent,status:'completed',runtimeSnapshot:{runtime_type:'openai-compatible',model:'fictional',params:{},capabilities:{},context_epoch_id:epoch.id,wakeup:wake,context_policy:{budget,truncatedMessageCount:0}},systemPromptSnapshot:'',createdAt:at,finishedAt:at});
 await new GenerationMessageLinkRepository(t.db).create({generationId:g.id,messageId:message.id,direction:'output',seqInGeneration:1,roleSnapshot:'assistant',contentSnapshot:message.content,isTrigger:false});
 expect(await measureContext(service,cid)).toMatchObject({message_count:31,trigger_reason:'message_count'});
 await observeCompleted(service,g.id);expect((await task()).snapshot.upper_user_seq).toBe(epoch.boundary_user_seq);
 await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');const next=(await currentEpoch(t.db,cid))!;expect(next.id).not.toBe(epoch.id);expect(next.basis_message_ids).toContain(message.id);expect(next.boundary_user_seq).toBe(epoch.boundary_user_seq);
 expect(await measureContext(service,cid)).toMatchObject({message_count:30});
});

it('a co-reading summary counts once and retains its associated hidden causal history across the epoch',async()=>{
 await service.save(agent,{message_interval:31});
 for(let i=0;i<15;i++)await seedRound(1);
 const parent=(await t.pool.query('SELECT id FROM generation ORDER BY created_at DESC LIMIT 1')).rows[0].id;
 const taskId='fictional-shared-reading',workId='fictional-shared-work';
 const reading=await new GenerationRepository(t.db).create({conversationId:cid,agentId:agent,status:'completed',runtimeSnapshot:{runtime_type:'openai-compatible',model:'fictional',params:{},reading:{taskId,workId,kind:'message',sharedConversation:true,eventSeq:1},context_messages:[{messageId:'reading-trigger:'+workId,role:'user',isTrigger:true,content:'虚构共读背景事件'}]},systemPromptSnapshot:'',createdAt:new Date(Date.now()-60000),finishedAt:new Date()});
 const msg=await new MessageRepository(t.db).create({conversationId:cid,conversationSeq:await new MessageRepository(t.db).nextConversationSeq(cid),authorKind:'ai',role:'assistant',content:'虚构原始阅读结果',status:'complete',hidden:true});
 await new GenerationMessageLinkRepository(t.db).create({generationId:reading.id,messageId:msg.id,direction:'output',seqInGeneration:1,roleSnapshot:'assistant',contentSnapshot:msg.content,isTrigger:false});
 const summary=await new MessageRepository(t.db).create({conversationId:cid,conversationSeq:await new MessageRepository(t.db).nextConversationSeq(cid),authorKind:'ai',role:'assistant',content:'虚构共读最终总结',status:'complete',sourceEvent:{kind:'reading_summary',task_id:taskId}});
 expect(await measureContext(service,cid)).toMatchObject({message_count:31});
 await observeCompleted(service,parent);await getRotationRunner(app)!.tick();
 expect((await task()).status).toBe('completed');
 const epoch=await currentEpoch(t.db,cid);expect(epoch?.basis_message_ids).toHaveLength(30);expect(epoch?.basis_message_ids).toContain(summary.id);expect(epoch?.basis_generation_ids).toContain(reading.id);
 expect(await measureContext(service,cid)).toMatchObject({message_count:30});
});

it('retained thirty do not count as new: ninety-nine waits and one hundred triggers',async()=>{
 empty=true;const g=await triggerRound();await observeCompleted(service,g);await getRotationRunner(app)!.tick();
 await service.save(agent,{message_interval:130});expect(await measureContext(service,cid)).toMatchObject({message_count:30,new_message_count:0,new_message_interval:100});
 for(let i=0;i<49;i++)await seedRound(1);
 const latest=await seedRound(1),ai=(await t.pool.query("SELECT message_id FROM generation_message_link WHERE generation_id=$1 AND direction='output'",[latest])).rows[0].message_id;
 await t.pool.query('UPDATE message SET hidden=true WHERE id=$1',[ai]);expect(await measureContext(service,cid)).toMatchObject({message_count:129,new_message_count:99});await observeCompleted(service,latest);
 expect((await t.pool.query("SELECT count(*)::int n FROM rotation_task_v1 WHERE status='queued'")).rows[0].n).toBe(0);
 await t.pool.query('UPDATE message SET hidden=false WHERE id=$1',[ai]);await observeCompleted(service,latest);expect((await task()).status).toBe('queued');expect(await measureContext(service,cid)).toMatchObject({message_count:130,new_message_count:100});
});

it('native split from actual API maintenance stages one atomic proposal and approval alone changes formal sources',async()=>{
 const src=record(await memory.mutate(agent,'create',{section:'DAILY',title:'虚构待拆',content:'章节一和章节二',read_policy:'MANUAL'},'user:fixture'));
 const part=(title:string)=>({title,content:title+'的虚构正文',keywords:[],read_policy:'MANUAL'});
 plans=[async()=>({name:'memory_split',args:{operation_key:'fictional-maintenance-split',reason:'虚构的两个独立主题',id:src.id,expected_version:src.version,parts:[part('一'),part('二')],retain_sources:false}})];
 const gen=await triggerRound();await observeCompleted(service,gen);await getRotationRunner(app)!.tick();expect((await task()).status).toBe('completed');
 expect((await memory.get(agent,String(src.id))).lifecycle_state).toBe('active');expect(await memory.relations(agent)).toEqual([]);
 const pending=(await review.list(agent)).proposals;expect(pending).toHaveLength(1);expect(pending[0]!.payload).toMatchObject({entity:'memory_relation',operation:'split'});
 await review.decide(agent,String(pending[0]!.id),{expected_version:1},uid,true);expect(await memory.relations(agent)).toHaveLength(2);expect((await memory.get(agent,String(src.id))).lifecycle_state).toBe('superseded');
});
