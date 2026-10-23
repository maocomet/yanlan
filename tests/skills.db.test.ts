import pg from 'pg';
import{readFile}from'node:fs/promises';
import{createDb}from'../src/db/db.js';
import {githubFixture} from './helpers/skill-github.js';
import {beforeAll,afterAll,beforeEach,afterEach,it,expect} from 'vitest';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {skillDocument,skillZip} from './helpers/skill-zip.js';
import {SkillService,SKILL_TOOLS} from '../src/skills/service.js';
import {packageFiles} from '../src/skills/package.js';
import {buildApp} from '../src/server/app.js';
import {loadConfig} from '../src/config/load.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {RuntimeRegistry} from '../src/runtime/registry.js';
import {OpenRouterRuntime} from '../src/runtime/openrouter/runtime.js';
import {BridgeGenerationRegistry} from '../src/mcp-bridge/generation-registry.js';
import {PrivateToolRuntimeService} from '../src/mcp-bridge/service.js';
import {UserAccountRepository,DeviceSessionRepository,ActorRepository,GenerationRepository,ToolCallRepository} from '../src/repository/index.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import type {RuntimeSnapshot} from '../src/chat/types.js';
import {ToolRegistry} from '../src/tools/registry.js';
import {UnifiedToolExecutor} from '../src/tools/executor.js';
import {ulid} from '../src/types/ulid.js';
import {assertWireBudget} from '../src/context/wire-budget.js';
let t:TestDb,dir:string,app:ReturnType<typeof buildApp>,s:SkillService,cookie:string,uid:string,aid:string,bid:string,cid:string;
let wires:Array<{messages:Array<{role:string;content:unknown}>;tools?:unknown[]}>,mode:'plain'|'skill',hold:Promise<void>|undefined,release:()=>void;
let bridge:BridgeGenerationRegistry;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);dir=await mkdtemp('/tmp/yanlan-skills-fixture-');});afterAll(async()=>{await t.pool.end();await rm(dir,{recursive:true,force:true});});
beforeEach(async()=>{
 await t.truncateAll();s=new SkillService(t.db);wires=[];mode='plain';hold=undefined;release=()=>{};bridge=new BridgeGenerationRegistry();
 const user=await new UserAccountRepository(t.db).create({username:'fictional-skill-owner',passwordHash:'unused-fixture'});uid=user.id;
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',snapshot=>new OpenRouterRuntime({params:(snapshot as RuntimeSnapshot)?.params,apiKey:'fictional-key',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body));wires.push(wire);if(hold){const pending=hold;hold=undefined;await pending;}
  const message=(delta:unknown,finish:string)=>new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  const latest=wire.messages.findLastIndex((m:{role:string})=>m.role==='user'),results=wire.messages.slice(latest+1).filter((m:{role:string})=>m.role==='tool');
  let name='',args:unknown={};
  if(mode==='skill'){
   if(!results.length)name='skill_list';
   else if(results.length===1){const list=JSON.parse(results[0].content);name='skill_read';args={skill_id:list.skills.find((v:{description:string})=>v.description.includes('小说')).id};}
   else if(results.length===2){const doc=JSON.parse(results[1].content);name='skill_read_resource';args={skill_id:doc.skill_id,path:'references/outline.md'};}
  }
  if(name)return message({tool_calls:[{index:0,id:'fixture-skill-'+results.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
  return message({content:'fictional answer based on available documents'},'stop');
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',AUTH_TOKEN:'fictional-bootstrap',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry,bridgeRegistry:bridge});
 aid=(await call('POST','/agents',{name:'小克（虚构）',slug:'fictional-skill'})).agent.id;
 bid=(await new ActorRepository(t.db).create({name:'未授权虚构伙伴',slug:'fictional-no-skill'})).id;
 const provider=(await call('POST','/provider-connections',{provider:'openai-compatible',name:'fictional',base_url:'https://fixture.example/v1',api_key:'fictional-key'})).provider_connection;
 await call('POST',`/provider-connections/${provider.id}/models/manual`,{model:'fictional-skill-model',supports_tools:true});
 await call('PUT',`/agents/${aid}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider.id,model:'fictional-skill-model',params:{context_window_tokens:65536,context_window_mode:'manual'},capabilities:{tools:true}});
 await call('POST',`/agents/${aid}/configuration/complete`,{});
 cid=(await call('POST','/conversations',{agent_id:aid})).conversation.id;
});afterEach(async()=>{release();await app.close();});
async function call(method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});if(r.statusCode>=400)throw Error(`${method} ${path} ${r.statusCode}: ${r.body}`);return r.statusCode===204?{}:r.json();}
async function install(body='小说虚构正文-v1'){
 const pkg=packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument('fictional-novel',body))},{path:'references/outline.md',data:Buffer.from('只包含虚构角色的参考大纲-v1')},{path:'scripts/do-not-run.sh',data:Buffer.from('exit 99')}]);
 return (await s.install(uid,pkg,{type:'upload'},'fixture-request','127.0.0.1')).skill;
}
async function start(text='小克，用一下那个小说写作 Skill'){
 const m=(await call('POST',`/conversations/${cid}/messages`,{content:text})).message;
 return(await call('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id as string;
}
async function finish(gid:string){await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status,{timeout:15000,interval:40}).toBe('completed');}
async function grant(id:string){await call('PUT',`/agents/${aid}/skills/${id}`,{enabled:true});}
it('library CRUD, real local upload, same-hash dedupe, name conflict, independent grants and immutable reimport',async()=>{
 const boundary='fictional-skill-boundary',bytes=skillZip([{path:'fictional-novel/SKILL.md',text:skillDocument()}]);
 const r=await app.inject({method:'POST',url:'/api/v1/skills/import/upload',headers:{cookie,'content-type':`multipart/form-data; boundary=${boundary}`},payload:Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="skill.zip"\r\nContent-Type: application/zip\r\n\r\n`),bytes,Buffer.from(`\r\n--${boundary}--\r\n`)])});
 expect(r.statusCode,r.body).toBe(201);const skill=r.json().skill;expect((await call('GET',`/agents/${aid}/skills`)).skills[0].granted).toBe(false);
 await grant(skill.id);expect(await s.catalog(bid)).toEqual([]);expect(await s.catalog(aid)).toHaveLength(1);
 const duplicate=await s.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument())}]),{type:'upload'},'fixture','127.0.0.1');expect(duplicate.duplicate).toBe(true);expect(duplicate.skill.id).toBe(skill.id);
 await expect(s.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument('fictional-novel','different'))}]),{type:'upload'},'fixture','127.0.0.1')).rejects.toMatchObject({code:'conflict'});
 await call('PATCH','/skills/'+skill.id,{enabled:false});expect(await s.catalog(aid)).toEqual([]);expect((await call('GET',`/agents/${aid}/skills`)).skills[0].granted).toBe(true);
 await call('PATCH','/skills/'+skill.id,{enabled:true});expect(await s.catalog(aid)).toHaveLength(1);
 await call('DELETE','/skills/'+skill.id);expect(await s.catalog(aid)).toEqual([]);expect((await call('GET','/skills')).skills).toEqual([]);
 const next=await install('new immutable version');expect(next.id).not.toBe(skill.id);expect(next.version).not.toBe(skill.version);expect((await call('GET',`/agents/${aid}/skills`)).skills[0].granted).toBe(false);
 expect((await t.pool.query('SELECT count(*)::int n FROM skill_file_v1 WHERE skill_id=$1',[skill.id])).rows[0].n).toBe(1);
});
it('device authentication and primary owner required, private resources cannot escape their Skill or execute scripts',async()=>{
 const skill=await install();
 expect((await app.inject({url:'/api/v1/skills'})).statusCode).toBe(401);
 expect((await app.inject({url:'/api/v1/skills',headers:{authorization:'Bearer fictional-bootstrap'}})).statusCode).toBe(401);
 await expect(s.authorize('fictional-foreign-user')).rejects.toMatchObject({code:'forbidden'});await expect(s.get('fictional-foreign-user',skill.id)).rejects.toMatchObject({code:'not_found'});
 for(const path of ['../server','/etc/passwd','scripts/do-not-run.sh','other/SKILL.md'])expect((await app.inject({url:`/api/v1/skills/${skill.id}/resource?path=${encodeURIComponent(path)}`,headers:{cookie}})).statusCode).toBeGreaterThanOrEqual(400);
 const response=await app.inject({url:`/api/v1/skills/${skill.id}/resource?path=SKILL.md`,headers:{cookie}});expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toContain('no-store');expect(response.body).not.toContain(dir);
});
it('concurrent duplicate installation has one identity and malformed uploads do not leave partial rows',async()=>{
 const pkg=packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument())}]);
 const result=await Promise.all([s.install(uid,pkg,{type:'upload'},'fixture','127.0.0.1'),s.install(uid,pkg,{type:'upload'},'fixture','127.0.0.1')]);expect(result.map(v=>v.duplicate).sort()).toEqual([false,true]);expect(result[0].skill.id).toBe(result[1].skill.id);
 const r=await app.inject({method:'POST',url:'/api/v1/skills/import/github',headers:{cookie},payload:{url:'http://127.0.0.1/private'}});expect(r.statusCode).toBe(400);expect((await call('GET','/skills')).skills).toHaveLength(1);
});
it('ordinary API discovers a requested Skill naturally through real read-only tools, then replays exact results across five rounds',async()=>{
 const skill=await install();await grant(skill.id);mode='skill';const first=await start();await finish(first);
 const rows=(await t.pool.query('SELECT tool_name,status,arguments,result FROM tool_call WHERE generation_id=$1 ORDER BY call_seq',[first])).rows;
 expect(rows.map(r=>r.tool_name)).toEqual(['skill_list','skill_read','skill_read_resource']);expect(rows.every(r=>r.status==='completed')).toBe(true);expect(rows[1].result.version).toBe(skill.version);expect(rows[1].result.text).toContain('小说虚构正文-v1');expect(rows[2].result.text).toContain('虚构角色');
 expect(JSON.stringify(wires[0])).not.toContain('小说虚构正文-v1');expect(JSON.stringify(wires[0]!.tools)).not.toContain('skill_catalog');
 mode='plain';for(let round=2;round<=5;round++){const gid=await start('继续第 '+round+' 轮，不重新执行旧工具');await finish(gid);}
 expect(JSON.stringify(wires.at(-1)!.messages)).toContain('小说虚构正文-v1');expect(JSON.stringify(wires.at(-1)!.messages)).toContain('参考大纲-v1');expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE tool_name='skill_read'")).rows[0].n).toBe(1);
 expect(()=>assertWireBudget(wires.at(-1)!.messages,1)).toThrow('context_budget_exceeded');expect((await t.pool.query('SELECT result FROM tool_call WHERE generation_id=$1 AND tool_name=$2',[first,'skill_read'])).rows[0].result.text).toContain('小说虚构正文-v1');
});
it('active Generation retains frozen permissions and bytes after deletion, next Generation excludes the Skill',async()=>{
 const skill=await install();await grant(skill.id);mode='skill';hold=new Promise(r=>{release=r;});const gid=await start();await expect.poll(()=>wires.length).toBe(1);
 await call('DELETE','/skills/'+skill.id);expect(await s.catalog(aid)).toEqual([]);release();await finish(gid);
 expect((await t.pool.query("SELECT result FROM tool_call WHERE generation_id=$1 AND tool_name='skill_read'",[gid])).rows[0].result.version).toBe(skill.version);
 mode='plain';const next=await start('新一轮');await finish(next);const saved=await new GenerationRepository(t.db).findById(next);expect((saved!.runtimeSnapshot as RuntimeSnapshot).tools?.some(t=>t.name.startsWith('skill_'))).toBe(false);
});
it('the existing Claude MCP Bridge executes the same handlers, saves causal events, enforces identity and deduplicates calls',async()=>{
 const skill=await install();await grant(skill.id);hold=new Promise(r=>{release=r;});const gid=await start();await expect.poll(()=>bridge.get(gid)!==undefined).toBe(true);
 const service=new PrivateToolRuntimeService({registry:bridge});expect(service.list(gid,aid).filter(d=>d.name.startsWith('skill_')).map(d=>d.name)).toEqual(SKILL_TOOLS.map(d=>d.name));expect(JSON.stringify(service.list(gid,aid))).not.toContain('skill_catalog');
 const args={generationId:gid,agentId:aid,externalToolCallId:'fixture-native-call',toolName:'skill_read',arguments:{skill_id:skill.id}};
 const result=await service.call(args);expect(result.status).toBe('completed');expect(JSON.stringify(result.result)).toContain('小说虚构正文-v1');expect(await service.call(args)).toEqual(result);
 expect(()=>service.call({...args,agentId:bid,externalToolCallId:'forged-agent'})).toThrow();
 expect((await service.call({...args,externalToolCallId:'forged-skill',arguments:{skill_id:'unassigned'}})).status).toBe('failed');
 expect((await t.pool.query("SELECT count(*)::int n FROM tool_call WHERE generation_id=$1 AND idempotency_key='fixture-native-call'",[gid])).rows[0].n).toBe(1);
 release();await finish(gid);expect(()=>service.list(gid,aid)).toThrow();const next=await start('恢复后的普通一轮');await finish(next);expect(JSON.stringify(wires.at(-1)!.messages)).toContain('小说虚构正文-v1');
});
it('a forged active tool call cannot read another partner grant or spoof a generation, and corrupted packages fail closed',async()=>{
 const skill=await install();await grant(skill.id);const g=await new GenerationRepository(t.db).create({conversationId:cid,agentId:bid,status:'running',runtimeSnapshot:{tools:SKILL_TOOLS},systemPromptSnapshot:''});
 const toolId=ulid();await new ToolCallRepository(t.db).create({id:toolId,generationId:g.id,callSeq:1,toolName:'skill_read',toolKind:'builtin',status:'running'});
 const registry=new ToolRegistry();s.register(registry);const executor=new UnifiedToolExecutor({registry});
 expect((await executor.execute({toolCallId:toolId,toolName:'skill_read',arguments:{skill_id:skill.id}},{agentId:bid})).status).toBe('failed');
 expect((await executor.execute({toolCallId:toolId,toolName:'skill_read',arguments:{skill_id:skill.id}},{agentId:aid})).status).toBe('failed');
 await t.pool.query("UPDATE skill_file_v1 SET bytes=convert_to('corrupt fixture','UTF8') WHERE skill_id=$1 AND path='SKILL.md'",[skill.id]);
 await expect(s.resource(uid,skill.id,'SKILL.md')).rejects.toMatchObject({code:'conflict'});
});

it('authenticated GitHub import endpoint installs a real complete package through the bounded official-source fetch interface',async()=>{
 const fixture=githubFixture(),other=buildApp({db:t.db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent'}),skillFetch:fixture.fetcher});
 try{
  const r=await other.inject({method:'POST',url:'/api/v1/skills/import/github',headers:{cookie},payload:{url:'https://github.com/fixture/repo/blob/feature/story/novel/SKILL.md'}});
  expect(r.statusCode,r.body).toBe(201);expect(r.json().skill.manifest).toHaveLength(2);
  expect(await s.catalog(aid)).toEqual([]);expect((await s.get(uid,r.json().skill.id)).source).toMatchObject({type:'github',commit:'a'.repeat(40)});
 }finally{await other.close();}
});

it('abort/retry retains frozen Skill versions; permission changes reject stale retry without mutating the parent',async()=>{
 const skill=await install();await grant(skill.id);hold=new Promise(r=>{release=r;});const gid=await start();await expect.poll(()=>wires.length).toBe(1);
 await call('POST',`/generations/${gid}/abort`,{});release();await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status).toBe('aborted');
 mode='skill';const retry=(await call('POST',`/generations/${gid}/retry`,{})).generation.generation_id;await finish(retry);
 const frozen=(await new GenerationRepository(t.db).findById(retry))!.runtimeSnapshot;await call('PUT',`/agents/${aid}/skills/${skill.id}`,{enabled:false});
 const refused=await app.inject({method:'POST',url:`/api/v1/generations/${retry}/retry`,headers:{cookie},payload:{}});expect(refused.statusCode,refused.body).toBe(409);expect(refused.json().error.code).toBe('version_conflict');
 expect((await new GenerationRepository(t.db).findById(retry))!.runtimeSnapshot).toEqual(frozen);
 mode='plain';const next=await start('新消息采用最新 Skill 权限');await finish(next);expect((await new GenerationRepository(t.db).findById(next))!.runtimeSnapshot).not.toEqual(frozen);
});

it('migration-admin-owned Skill tables support the restricted application role only after their explicit minimal grants',async()=>{
 const role='fictional_skill_'+ulid().toLowerCase(),ident=pg.escapeIdentifier(role);
 let pool:pg.Pool|undefined;
 try{
  await t.pool.query(`CREATE ROLE ${ident} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
  await t.pool.query(`GRANT USAGE ON SCHEMA public TO ${ident}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${ident}; REVOKE ALL ON TABLE skill_package_v1,skill_file_v1,agent_skill_v1 FROM ${ident}`);
  pool=new pg.Pool({connectionString:resolveTestDatabaseUrl()!,options:'-c role='+role});
  expect((await pool.query('SELECT current_user,session_user')).rows[0].current_user).toBe(role);
  const appSkills=new SkillService(createDb(pool));
  await expect(pool.query('SELECT id FROM skill_package_v1')).rejects.toMatchObject({code:'42501'});
  await expect(appSkills.list(uid)).rejects.toThrow();
  const grants=(await readFile('ops/v03/skill-table-permissions.sql','utf8')).replaceAll('"yanlan-v03"',ident);
  await t.pool.query(grants);await t.pool.query(grants);
  await appSkills.authorize(uid);
  const installed=await appSkills.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument())}]),{type:'upload'},'fixture','127.0.0.1');
  expect(await appSkills.list(uid)).toHaveLength(1);
  expect(await appSkills.resource(uid,installed.skill.id,'SKILL.md')).toContain('fictional-novel');
  await appSkills.grant(uid,aid,installed.skill.id,true,'fixture','127.0.0.1');expect(await appSkills.catalog(aid)).toHaveLength(1);
  await appSkills.configure(uid,installed.skill.id,false,'fixture','127.0.0.1');expect(await appSkills.catalog(aid)).toEqual([]);
  await appSkills.configure(uid,installed.skill.id,'delete','fixture','127.0.0.1');expect(await appSkills.list(uid)).toEqual([]);
  const privileges=(await pool.query("SELECT has_table_privilege(current_user,'skill_package_v1','DELETE') AS package_delete,has_table_privilege(current_user,'skill_file_v1','UPDATE') AS file_update,has_table_privilege(current_user,'skill_file_v1','TRUNCATE') AS file_truncate")).rows[0];
  expect(privileges).toEqual({package_delete:false,file_update:false,file_truncate:false});
 }finally{await pool?.end();await t.pool.query(`DROP OWNED BY ${ident}; DROP ROLE ${ident}`);}
});
it('Skill pages default to 6000 Unicode codepoints, permit 12000, preserve exact offsets and shrink safely to remaining budget',async()=>{
 const content=skillDocument('fictional-pages','猫😀'.repeat(10000));
 const skill=(await s.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from(content)}]),{type:'upload'},'fixture','127.0.0.1')).skill;await grant(skill.id);
 hold=new Promise(r=>{release=r;});const gid=await start('fictional pagination');await expect.poll(()=>bridge.get(gid)!==undefined).toBe(true);
 const service=new PrivateToolRuntimeService({registry:bridge});let n=0;
 const read=async(args:Record<string,unknown>)=>service.call({generationId:gid,agentId:aid,externalToolCallId:'fictional-page-'+n++,toolName:'skill_read',arguments:{skill_id:skill.id,...args}});
 const first=await read({});expect(first.status).toBe('completed');const one=first.result as {text:string;next_offset:number;version:string;resources:string[]};expect(Array.from(one.text)).toHaveLength(6000);expect(one.text).toBe(Array.from(content).slice(0,6000).join(''));expect(one.next_offset).toBe(6000);expect(one.resources).toEqual([]);
 // Use a fresh ample budget for the explicit maximum page; earlier tool observations are charged too.
 await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{context_policy,budget,inputTokens}','200000') WHERE id=$1",[gid]);
 const second=await read({offset:6000,limit:12000});expect(second.status).toBe('completed');const two=second.result as {text:string;version:string};expect(Array.from(two.text)).toHaveLength(12000);expect(two.text).toBe(Array.from(content).slice(6000,18000).join(''));expect(two.version).toBe(one.version);
 expect((await read({limit:12001})).status).toBe('failed');
 await t.pool.query("UPDATE generation SET runtime_snapshot=jsonb_set(runtime_snapshot,'{context_policy,budget,inputTokens}','400') WHERE id=$1",[gid]);
 expect((await read({offset:18000})).status).toBe('failed');release();await finish(gid);
});
