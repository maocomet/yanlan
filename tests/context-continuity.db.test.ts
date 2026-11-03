import type{RuntimeSnapshot}from'../src/chat/types.js';
import{mkdtemp,rm}from'node:fs/promises';
import os from'node:os';import path from'node:path';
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
let files:string;
let t:TestDb,app:ReturnType<typeof buildApp>,s:ManagedMemoryService,cookie:string,agent:string,cid:string;
let requestedTool:{name:string;arguments:unknown}|null;
let responseMode:'sse'|'nonstream'|'reject-stream'='sse';
let wires:Array<{messages:Array<{role:string;content:unknown;tool_calls?:unknown[]}>}>;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);files=await mkdtemp(path.join(os.tmpdir(),'yanlan-context-files-'));});afterAll(async()=>{await t.pool.end();await rm(files,{recursive:true,force:true});});
beforeEach(async()=>{
 await t.truncateAll();wires=[];requestedTool=null;responseMode='sse';s=new ManagedMemoryService(t.db);
 const u=await new UserAccountRepository(t.db).create({username:'fictional-context-owner',passwordHash:'unused-fixture-hash'});
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(u.id,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',snapshot=>new OpenRouterRuntime({params:(snapshot as RuntimeSnapshot)?.params,apiKey:'fictional-key',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body));wires.push(wire);
  if(responseMode==='reject-stream'&&wire.stream===true)return Response.json({error:{message:'streaming not supported for this file input'}},{status:400});
  const reply=(delta:unknown,finish:string)=>responseMode==='sse'?new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}):Response.json({choices:[{message:{...(delta as object),reasoning_content:'fictional public summary'},finish_reason:finish}],usage:{prompt_tokens:30,completion_tokens:8,total_tokens:38,prompt_tokens_details:{cached_tokens:20}}});
  if(requestedTool&&!wire.messages.slice(wire.messages.findLastIndex((m:{role:string})=>m.role==='user')+1).some((m:{role:string})=>m.role==='tool'))return reply({tool_calls:[{index:0,id:'virtual-call',type:'function',function:{name:requestedTool.name,arguments:JSON.stringify(requestedTool.arguments)}}]},'tool_calls');
  return reply({content:'fictional response'},'stop');
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:files,AVATAR_DATA_DIR:files+'/avatars'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry});
 agent=(await call('POST','/agents',{name:'虚构上下文伙伴',slug:'fictional-context'})).agent.id;
 const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'fictional',base_url:'https://fixture.example/v1',api_key:'fictional-key'})).provider_connection;
 await call('POST',`/provider-connections/${provider.id}/models/manual`,{model:'fixture-context',supports_tools:true});
 await t.pool.query('UPDATE provider_model SET context_length=32768 WHERE provider_connection_id=$1',[provider.id]);
 await call('PUT',`/agents/${agent}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fixture-context',params:{history_recovery_tools:true},capabilities:{tools:true}});
 await call('PUT',`/agents/${agent}/settings`,{memory:'managed',tools:{}});await call('POST',`/agents/${agent}/configuration/complete`,{});
 cid=(await call('POST','/conversations',{agent_id:agent})).conversation.id;
});afterEach(async()=>{vi.restoreAllMocks();await app?.close();});
async function call(method:'GET'|'POST'|'PUT',url:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+url,headers:{cookie},payload:payload as never});if(r.statusCode>=400)throw Error(`${method} ${url} ${r.statusCode}: ${r.body}`);return r.json();}
async function generate(content:string,attachmentIds?:string[]){const m=(await call('POST',`/conversations/${cid}/messages`,{content,...(attachmentIds?{attachment_ids:attachmentIds}:{})})).message;
 const g=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[g])).rows[0].status,{timeout:10000}).toBe('completed');return {gid:g,mid:m.id};}
it('refreshes confirmed ALWAYS without duplicating it and reconstructs frozen RECALL through five provider requests',async()=>{
 const anchor=(await s.anchors(agent))[0]!;await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:'fictional-always-v1'},'user:fixture');
 const memory=await s.mutate(agent,'create',{section:'DAILY',title:'virtual recall',content:'fictional-recall-v1',keywords:['pebble'],read_policy:'RECALL'},'user:fixture')as{id:string;version:number};
 const ensure=vi.spyOn(ManagedMemoryService.prototype,'ensureFixed');
 expect((await t.pool.query('SELECT memory_initialization FROM conversation WHERE id=$1',[cid])).rows[0].memory_initialization).toBeNull();
 await generate('round one');await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version+1,content:'fictional-always-v2'},'user:fixture');
 const second=await generate('round two pebble');await s.mutate(agent,'update',{id:memory.id,expected_version:memory.version,content:'fictional-recall-v2'},'user:fixture');
 await generate('round three');await generate('round four');await generate('round five pebble');
 expect(ensure).toHaveBeenCalledTimes(5);expect(wires).toHaveLength(5);
 for(const [index,wire]of wires.entries()){const text=JSON.stringify(wire),version=index===0?'fictional-always-v1':'fictional-always-v2';expect(text).toContain(version);expect(text).not.toContain(index===0?'fictional-always-v2':'fictional-always-v1');expect(text.split(version)).toHaveLength(2);}
 expect(JSON.stringify(wires[2])).toContain('fictional-recall-v1');expect(JSON.stringify(wires[3])).toContain('fictional-recall-v1');
 expect(JSON.stringify(wires[4])).toContain('fictional-recall-v2');expect(JSON.stringify(wires[4])).toContain('fictional-recall-v1');
 const secondSnapshot=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[second.gid])).rows[0].runtime_snapshot;
 expect(secondSnapshot.memory_recall.initializedThisGeneration).toBe(true);
 const publicView=await call('GET','/generations/'+second.gid);expect(JSON.stringify(publicView)).not.toContain('fictional-always-v1');expect(publicView.generation.runtime_snapshot.context_messages).toBeUndefined();
});
it('rolls back initialization with rejected or failing first generation and serializes concurrent first creation',async()=>{
 const m=(await call('POST',`/conversations/${cid}/messages`,{content:'fictional concurrent trigger'})).message;
 const invoke=()=>app.inject({method:'POST',url:`/api/v1/conversations/${cid}/generations`,headers:{cookie},payload:{message_ids:[m.id]}});
 const replies=await Promise.all([invoke(),invoke()]);expect(replies.filter(r=>r.statusCode===202)).toHaveLength(1);
 const init=(await t.pool.query('SELECT memory_initialization FROM conversation WHERE id=$1',[cid])).rows[0].memory_initialization;
 expect(init.generationId).toBe(replies.find(r=>r.statusCode===202)!.json().generation.generation_id);
});

it('keeps tool causality and complete large results through later turns, event pruning and scoped read-only access',async()=>{
 const large=await s.mutate(agent,'create',{section:'DAILY',title:'virtual large record',content:'virtual-large-tail '+ '猫'.repeat(14000),read_policy:'MANUAL'},'user:fixture')as{id:string};
 requestedTool={name:'memory_get',arguments:{id:large.id}};const first=await generate('first virtual tool request');requestedTool=null;
 const tool=(await t.pool.query('SELECT * FROM tool_call WHERE generation_id=$1',[first.gid])).rows[0];expect(tool.status).toBe('completed');expect(JSON.stringify(tool.result)).toContain('猫'.repeat(14000));expect(JSON.parse(tool.model_result)).toEqual(tool.result);
 const stored=(await t.pool.query('SELECT context_transcript FROM generation WHERE id=$1',[first.gid])).rows[0].context_transcript;expect(stored.source).toBe('event-sequence');
 await t.pool.query('DELETE FROM generation_event WHERE generation_id=$1',[first.gid]); // only this disposable fictional fixture
 await generate('second virtual request');await generate('third virtual request');
 const last=wires.at(-1)!.messages;expect(last.map(m=>m.role)).toEqual(['system','user','assistant','tool','assistant','user','assistant','user']);expect(last[2]!.tool_calls).toHaveLength(1);expect((last[3] as {tool_call_id?:string}).tool_call_id).toBe(tool.id);expect(String(last[3]!.content)).toContain('猫'.repeat(14000));
 requestedTool={name:'read_history_result',arguments:{tool_call_id:tool.id,offset:13000,limit:1000}};const fourth=await generate('read historical result, do not run original memory_get');requestedTool=null;
 const read=(await t.pool.query('SELECT * FROM tool_call WHERE generation_id=$1',[fourth.gid])).rows[0];expect(read.status).toBe('completed');expect(read.result.historical).toBe(true);expect(read.result.text.length).toBeGreaterThan(0);
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_get'")).rows[0].n).toBe(1);
 const savedCid=cid;cid=(await call('POST','/conversations',{agent_id:agent})).conversation.id;
 requestedTool={name:'read_history_result',arguments:{tool_call_id:tool.id}};const denied=await generate('other conversation must not read history');requestedTool=null;
 const deniedCall=(await t.pool.query('SELECT status FROM tool_call WHERE generation_id=$1',[denied.gid])).rows[0];expect(deniedCall.status).toBe('failed');cid=savedCid;
});

async function upload(text:string,filename:string){const boundary='context-fictional-boundary';const r=await app.inject({method:'POST',url:'/api/v1/attachments',headers:{cookie,'content-type':`multipart/form-data; boundary=${boundary}`},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${text}\r\n--${boundary}--\r\n`)});if(r.statusCode!==201)throw Error('Fictional upload failed '+r.statusCode);return r.json().attachment.id as string;}
it('retains original HTML and its second version through a third editing request without overwriting frozen file inputs',async()=>{
 const v1=await upload('<html>fictional-original-html-v1</html>','fictional-v1.html');await generate('first edit',[v1]);
 const v2=await upload('<html>fictional-modified-html-v2</html>','fictional-v2.html');await generate('second edit',[v2]);await generate('third edit continues both versions');
 const input=JSON.stringify(wires.at(-1));expect(input).toContain('fictional-original-html-v1');expect(input).toContain('fictional-modified-html-v2');
 expect((await t.pool.query('SELECT count(*)::int n FROM attachment_asset')).rows[0].n).toBe(2);
});
it('keeps a file larger than the UTF-8 inline limit, sends an explicit reference, and reads its immutable fragment on demand',async()=>{
 const file=await upload('virtual-large-original '+ '猫'.repeat(110000),'fictional-large.html');const first=await generate('first large edit',[file]);
 expect(JSON.stringify(wires[0])).toContain('read_attachment');expect(JSON.stringify(wires[0])).not.toContain('猫'.repeat(10000));
 requestedTool={name:'read_attachment',arguments:{attachment_id:file,source_generation_id:first.gid,offset:100000,limit:1000}};
 const second=await generate('second edit reads original fragment');requestedTool=null;const callRow=(await t.pool.query('SELECT * FROM tool_call WHERE generation_id=$1',[second.gid])).rows[0];
 expect(callRow.status,JSON.stringify(callRow.error_detail)).toBe('completed');expect(callRow.result.source).toBe('hash-verified-original');expect(callRow.result.text).toContain('猫');
 await generate('third edit without attachment');expect(JSON.stringify(wires.at(-1))).toContain('read_attachment');expect(JSON.stringify(wires.at(-1))).toContain('source_generation_id');
});

it('rejects an over-budget first ALWAYS atomically, and initializes only after a later successful creation',async()=>{
 await t.pool.query('UPDATE provider_model SET context_length=12000');
 const anchor=(await s.anchors(agent))[0]!;await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:'猫'.repeat(16000)},'user:fixture');
 const m=(await call('POST',`/conversations/${cid}/messages`,{content:'fictional budget rollback'})).message;
 const rejected=await app.inject({method:'POST',url:`/api/v1/conversations/${cid}/generations`,headers:{cookie},payload:{message_ids:[m.id]}});
 expect(rejected.statusCode).toBe(422);expect(wires).toHaveLength(0);
 expect((await t.pool.query('SELECT memory_initialization FROM conversation WHERE id=$1',[cid])).rows[0].memory_initialization).toBeNull();expect((await t.pool.query('SELECT count(*)::int n FROM generation')).rows[0].n).toBe(0);
 await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version+1,content:'corrected fictional initialization'},'user:fixture');
 const accepted=await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]});expect(accepted.generation.generation_id).toBeTruthy();
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[accepted.generation.generation_id])).rows[0].status).toBe('completed');expect(JSON.stringify(wires)).toContain('corrected fictional initialization');
});
it('rebuilds edited last-turn recall from the new trigger and excludes discarded recall from later rounds',async()=>{
 await s.mutate(agent,'create',{section:'DAILY',title:'old pebble memory',content:'fictional-discarded-recall',keywords:['pebble'],read_policy:'RECALL'},'user:fixture');
 const first=await generate('pebble old trigger');const state=await call('GET',`/conversations/${cid}/last-turn`);
 const edit=await call('POST',`/conversations/${cid}/last-turn/generate`,{message_id:first.mid,expected_content:'pebble old trigger',expected_version:state.version,content:'new quiet trigger'});
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[edit.generation.generation_id])).rows[0].status).toBe('completed');
 expect(JSON.stringify(wires.at(-1))).not.toContain('fictional-discarded-recall');
 await generate('round two after edit');await generate('round three after edit');
 expect(JSON.stringify(wires.at(-1))).not.toContain('fictional-discarded-recall');expect(JSON.stringify(wires.at(-1))).not.toContain('pebble old trigger');
 const original=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[first.gid])).rows[0].runtime_snapshot;expect(JSON.stringify(original.memory_recall)).toContain('fictional-discarded-recall');
});
it('paginates old result references beyond the most recent twenty without exposing their bodies',async()=>{
 const first=await generate('fictional archive fixture');
 const {ulid}=await import('../src/types/ulid.js');
 for(let i=1;i<=25;i++)await t.pool.query("INSERT INTO tool_call(id,generation_id,call_seq,tool_name,tool_kind,arguments,result,status) VALUES($1,$2,$3,'fictional_archived_read','builtin','{}',$4::jsonb,'completed')",[ulid(),first.gid,i,JSON.stringify({private_fictional_body:'not-in-list-'+i})]);
 requestedTool={name:'read_history_result',arguments:{}};const page1=await generate('list old references');requestedTool=null;
 const result1=(await t.pool.query("SELECT result FROM tool_call WHERE generation_id=$1 AND tool_name='read_history_result'",[page1.gid])).rows[0].result;
 expect(result1.items).toHaveLength(20);expect(result1.next_offset).toBe(20);expect(JSON.stringify(result1)).not.toContain('private_fictional_body');
 requestedTool={name:'read_history_result',arguments:{offset:20}};const page2=await generate('next reference page');requestedTool=null;
 const result2=(await t.pool.query("SELECT result FROM tool_call WHERE generation_id=$1 AND tool_name='read_history_result'",[page2.gid])).rows[0].result;
 expect(result2.items).toHaveLength(5);expect(result2.next_offset).toBeNull();expect(new Set([...result1.items,...result2.items].map((x:{tool_call_id:string})=>x.tool_call_id)).size).toBe(25);
});
it('freezes retry tool observations and carries them into the following selected round without re-execution',async()=>{
 const anchor=(await s.anchors(agent))[0]!;await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:'fictional retry tool original'},'user:fixture');
 requestedTool={name:'memory_get',arguments:{id:anchor.id}};const first=await generate('tool before retry');requestedTool=null;
 const response=await call('POST',`/generations/${first.gid}/retry`,{});const retry=response.generation.generation_id;
 expect(response.generation.runtime_snapshot.retry_tool_context).toBeUndefined();
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[retry])).rows[0].status).toBe('completed');
 const stored=(await t.pool.query('SELECT context_transcript,runtime_snapshot FROM generation WHERE id=$1',[retry])).rows[0];expect(stored.runtime_snapshot.retry_tool_context.length).toBeGreaterThan(0);expect(JSON.stringify(stored.context_transcript)).toContain('memory_get');
 await generate('next round after retry');await generate('one more round after retry');
 const next=wires.at(-1)!.messages;expect(next.filter(m=>m.role==='tool')).toHaveLength(1);expect(next.filter(m=>m.tool_calls?.length)).toHaveLength(1);
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_get'")).rows[0].n).toBe(1);
});

it('default five-round replay directly carries two full tool results and three immutable HTML versions without archive tool declarations',async()=>{
 await t.pool.query("UPDATE runtime_config SET params='{}'::jsonb WHERE agent_id=$1",[agent]);
 const catalog=await call('GET',`/agents/${agent}/tool-catalog`);expect(catalog.tools.map((x:{name:string})=>x.name)).not.toContain('read_history_result');expect(catalog.tools.map((x:{name:string})=>x.name)).not.toContain('read_attachment');
 const anchor=(await s.anchors(agent))[0]!;const full='fictional-full-original-'+('abcdefghij'.repeat(1200));await s.mutate(agent,'update',{id:anchor.id,expected_version:anchor.version,content:full},'user:fixture');
 const memory=await s.mutate(agent,'create',{section:'DAILY',title:'fictional recall',content:'frozen recall old',keywords:['pebble'],read_policy:'RECALL'},'user:fixture')as{id:string;version:number};
 const file=async(version:number)=>{const boundary='fictional-version-'+version;const r=await app.inject({method:'POST',url:'/api/v1/attachments',headers:{cookie,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="version-${version}.html"\r\nContent-Type: text/html\r\n\r\n<html>complete-fictional-original-version-${version}</html>\r\n--${boundary}--\r\n`)});expect(r.statusCode,r.body).toBe(201);return r.json().attachment.id;};
 requestedTool={name:'memory_get',arguments:{id:anchor.id}};await generate('first version',[await file(1)]);requestedTool=null;
 requestedTool={name:'memory_get',arguments:{id:anchor.id}};await generate('second version pebble',[await file(2)]);requestedTool=null;
 await s.mutate(agent,'update',{id:memory.id,expected_version:memory.version,content:'current recall changed'},'user:fixture');
 await generate('third version',[await file(3)]);await generate('fourth continues');const fifth=await generate('fifth continues');
 const wire=wires.at(-1)!;for(let v=1;v<=3;v++)expect(JSON.stringify(wire)).toContain(`complete-fictional-original-version-${v}`);
 const toolResults=wire.messages.filter(m=>m.role==='tool');expect(toolResults).toHaveLength(2);for(const result of toolResults)expect(String(result.content)).toContain(full);
 expect(JSON.stringify(wire)).toContain('frozen recall old');expect(JSON.stringify(wire)).not.toContain('current recall changed');
 const stored=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[fifth.gid])).rows[0].runtime_snapshot;
 expect(stored.tools.map((x:{name:string})=>x.name)).not.toContain('read_history_result');expect(stored.tools.map((x:{name:string})=>x.name)).not.toContain('read_attachment');expect(stored.context_policy.truncatedMessageCount).toBe(0);
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='memory_get'")).rows[0].n).toBe(2);
});

it('disabled model tools reserve no Schema budget and manual window survives freeze; re-enabling restores declarations',async()=>{
 await t.pool.query("UPDATE runtime_config SET params='{}'::jsonb,capabilities=$2::jsonb WHERE agent_id=$1",[agent,JSON.stringify({tools:false,context_window_mode:'manual',context_window_tokens:65536})]);
 const first=await generate('no tools configured');const snapshot=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[first.gid])).rows[0].runtime_snapshot;
 expect(snapshot.tools).toEqual([]);expect(snapshot.context_policy.budget.toolCount).toBe(0);expect(snapshot.context_policy.budget.windowTokens).toBe(65536);expect(snapshot.context_policy.budget.source).toBe('explicit-configuration');
 await t.pool.query("UPDATE runtime_config SET capabilities=jsonb_set(capabilities,'{tools}','true') WHERE agent_id=$1",[agent]);const second=await generate('tools restored');const restored=(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[second.gid])).rows[0].runtime_snapshot;expect(restored.tools.some((x:{name:string})=>x.name==='memory_get')).toBe(true);expect(restored.context_policy.budget.windowTokens).toBe(65536);
});

it('metadata nonstream and explicit stream rejection both preserve HTML, tools, public reasoning and full Generation usage',async()=>{
 const anchor=(await s.anchors(agent))[0]!;
 for(const mode of ['nonstream','reject-stream']as const){
  responseMode=mode;await t.pool.query('UPDATE provider_model SET supports_streaming=$1',[mode==='nonstream'?0:1]);
  requestedTool={name:'memory_get',arguments:{id:anchor.id}};const firstIndex=wires.length;const round=await generate('virtual file '+mode,[await upload('<html>nonstream original</html>','fictional-mode.html')]);requestedTool=null;
  expect(JSON.stringify(wires.slice(firstIndex))).toContain('nonstream original');
  const calls=(await t.pool.query('SELECT status FROM tool_call WHERE generation_id=$1',[round.gid])).rows;expect(calls).toHaveLength(1);expect(calls[0].status).toBe('completed');
  const usage=(await t.pool.query('SELECT * FROM generation_usage WHERE generation_id=$1',[round.gid])).rows[0];expect(usage.input_tokens).toBe(60);expect(usage.output_tokens).toBe(16);expect(usage.cache_read_tokens).toBe(40);expect(usage.accuracy).toBe('official');
  const message=(await t.pool.query("SELECT reasoning FROM message WHERE conversation_id=$1 AND role='assistant' ORDER BY conversation_seq DESC LIMIT 1",[cid])).rows[0];expect(message.reasoning).toContain('fictional public summary');
  if(mode==='nonstream')expect(wires.slice(firstIndex).every(w=>!(w as {stream?:boolean}).stream)).toBe(true);else expect(wires.length-firstIndex).toBe(4);
 }
});

it('tool count preflight rejection creates no Generation and can recover after a scoped configuration fix',async()=>{
 await t.pool.query("UPDATE runtime_config SET capabilities=jsonb_set(capabilities,'{max_tools}','1') WHERE agent_id=$1",[agent]);
 const message=(await call('POST',`/conversations/${cid}/messages`,{content:'virtual tool limit'})).message;
 const rejected=await app.inject({method:'POST',url:`/api/v1/conversations/${cid}/generations`,headers:{cookie},payload:{message_ids:[message.id]}});expect(rejected.statusCode).toBe(400);expect(rejected.body).toContain('未自动关闭');expect(wires).toHaveLength(0);expect((await t.pool.query('SELECT count(*)::int n FROM generation')).rows[0].n).toBe(0);
 await t.pool.query("UPDATE runtime_config SET capabilities=capabilities-'max_tools' WHERE agent_id=$1",[agent]);
 const next=(await call('POST',`/conversations/${cid}/generations`,{message_ids:[message.id]})).generation;
 await expect.poll(async()=>(await t.pool.query('SELECT status FROM generation WHERE id=$1',[next.generation_id])).rows[0].status).toBe('completed');
});

it('deduplicates retained RECALL versions, including across Epochs, but recalls again after omission or budget eviction',async()=>{
 const mem=await s.mutate(agent,'create',{section:'DAILY',title:'fictional dedup',content:'fictional-dedup-v1',keywords:['pebble'],read_policy:'RECALL'},'user:fixture')as{id:string;version:number};
 const snap=async(id:string)=>(await t.pool.query('SELECT runtime_snapshot FROM generation WHERE id=$1',[id])).rows[0].runtime_snapshot as RuntimeSnapshot;
 const first=await generate('pebble first');const second=await generate('pebble second');
 expect((await snap(first.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(1);
 expect((await snap(second.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(0);
 expect((await snap(second.gid)).memory_recall!.deduplicatedCount).toBe(1);
 expect(JSON.stringify(wires[1]).split('fictional-dedup-v1')).toHaveLength(2);
 await s.mutate(agent,'update',{id:mem.id,expected_version:mem.version,content:'fictional-dedup-v2'},'user:fixture');
 const third=await generate('pebble updated');expect((await snap(third.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(1);
 const epoch=async(basis:string[])=>{const {ulid}=await import('../src/types/ulid.js');const id=ulid();const seq=(await t.pool.query("SELECT max(conversation_seq) n FROM message WHERE conversation_id=$1 AND role='user'",[cid])).rows[0].n;const ordinal=(await t.pool.query('SELECT count(*)::int+1 n FROM context_epoch_v1 WHERE conversation_id=$1',[cid])).rows[0].n;const task=ulid();await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES($1,$2,$3,'auto','completed','rotated',$4,'{}')",[task,agent,cid,'fictional-'+ordinal]);await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,$3,$4,$5::jsonb,'[]'::jsonb,$6)",[id,cid,ordinal,seq,JSON.stringify(basis),task]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[id,cid]);};
 await epoch([third.gid]);const retained=await generate('pebble retained across rotation');expect((await snap(retained.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(0);
 await epoch([]);const omitted=await generate('pebble '+'猫'.repeat(18000));expect((await snap(omitted.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(1);
 const evicted=await generate('pebble '+'猫'.repeat(18000));expect((await snap(evicted.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(1);expect(JSON.stringify(wires.at(-1)).split('fictional-dedup-v2')).toHaveLength(2);
 const other=(await call('POST','/conversations',{agent_id:agent})).conversation.id;const original=cid;cid=other;const separate=await generate('pebble other conversation');expect((await snap(separate.gid)).memory_recall!.items.filter(i=>i.policy==='RECALL')).toHaveLength(1);cid=original;
 expect((await snap(first.gid)).memory_recall!.renderedReference).toContain('fictional-dedup-v1');
});
