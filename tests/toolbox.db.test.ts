import { MEMORY_TODO_TOOLS } from '../src/memory-checkup/tools.js';
import {beforeAll,beforeEach,afterAll,afterEach,it,expect,vi} from 'vitest';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {buildApp} from '../src/server/app.js';
import {loadConfig} from '../src/config/load.js';
import {InMemorySecretStore} from '../src/secret/SecretStore.js';
import {RuntimeRegistry} from '../src/runtime/registry.js';
import {OpenRouterRuntime} from '../src/runtime/openrouter/runtime.js';
import {UserAccountRepository,DeviceSessionRepository,ActorRepository,GenerationRepository,ToolCallRepository,ConversationRepository,MCPServerRepository,AgentMCPLinkRepository} from '../src/repository/index.js';
import {DeviceSessionService} from '../src/auth/device-session.js';
import {ToolboxService} from '../src/toolbox/service.js';
import {ManagedMemoryService,MEMORY_DECLARATIONS} from '../src/managed-memory/service.js';
import {toolboxPlan,toolVersion,SEARCH,TOOL} from '../src/toolbox/core.js';
import {ulid} from '../src/types/ulid.js';
import type {RuntimeSnapshot} from '../src/chat/types.js';
import type {ToolExecutor,RuntimeToolDeclaration} from '../src/runtime/types.js';
let t:TestDb,dir:string,app:ReturnType<typeof buildApp>,cookie:string,uid:string,aid:string,bid:string,cid:string,provider:string;
let wires:Array<{messages:Array<{role:string;content:unknown}>;tools?:unknown[]}>,useTools:boolean,searchStatus:string,searches:string[];
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);dir=await mkdtemp('/tmp/yanlan-toolbox-test-');});
afterAll(async()=>{await t.pool.end();await rm(dir,{recursive:true,force:true});});
beforeEach(async()=>{
 await t.truncateAll();wires=[];searches=[];useTools=true;searchStatus='found';
 uid=(await new UserAccountRepository(t.db).create({username:'fictional-toolbox-owner',passwordHash:'unused'})).id;
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',snap=>new OpenRouterRuntime({params:(snap as RuntimeSnapshot).params,apiKey:'fictional',baseUrl:'https://fixture.example/v1',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body));wires.push(wire);
  const latest=wire.messages.findLastIndex((m:{role:string})=>m.role==='user'),results=wire.messages.slice(latest+1).filter((m:{role:string})=>m.role==='tool');let name='',args:unknown={};
  if(useTools){if(!results.length){name=SEARCH.name;args={query:'find fictional memory'};}
   else if(results.length===1){const item=JSON.parse(results[0].content).candidates?.[0];if(item){name=TOOL.name;args={action:'describe',tool_id:item.tool_id,version:item.version};}}
   else if(results.length===2){const tool=JSON.parse(results[1].content);name=TOOL.name;args={action:'execute',tool_id:tool.tool_id,version:tool.version,arguments:{query:'fictional'}};}}
  const delta=name?{tool_calls:[{index:0,id:'fixture-tool-'+results.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]}:{content:'fictional answer'};
  return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:name?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',AUTH_TOKEN:'fictional-bootstrap',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry,toolboxSearchRunner:async(_selection,prompt)=>{searches.push(prompt);return JSON.stringify({status:searchStatus,tool_ids:searchStatus==='found'?['memory_search']:[]});}});
 aid=(await api('POST','/agents',{name:'虚构工具箱伙伴',slug:'fictional-toolbox'})).agent.id;bid=(await new ActorRepository(t.db).create({name:'虚构未授权伙伴',slug:'fictional-toolbox-other'})).id;
 provider=(await api('POST','/provider-connections',{provider:'openai-compatible',name:'fictional provider',base_url:'https://fixture.example/v1',api_key:'fictional-secret-never-return'})).provider_connection.id;
 await api('POST',`/provider-connections/${provider}/models/manual`,{model:'fictional-model',supports_tools:true});
 await api('PUT',`/agents/${aid}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider,model:'fictional-model',params:{context_window_tokens:65536,context_window_mode:'manual'},capabilities:{tools:true}});
 await api('POST',`/agents/${aid}/configuration/complete`,{});cid=(await api('POST','/conversations',{agent_id:aid})).conversation.id;
 await api('PUT',`/agents/${aid}/settings`,{memory:'managed',tools:{}});
 const cfg=await api('GET','/function-models');await api('PUT','/function-models',{version:cfg.version,selection:{connection_id:provider,model:'fictional-model'}});
 await api('PUT',`/agents/${aid}/toolbox`,{tools:{memory_search:true}});
});
afterEach(async()=>{await app.close();});
async function api(method:'GET'|'POST'|'PUT',path:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(300);return r.json();}
async function start(text='FICTIONAL_PRIVATE_CHAT_NOT_FOR_SEARCH'){
 const m=(await api('POST',`/conversations/${cid}/messages`,{content:text})).message;
 const gid=(await api('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;
 await expect.poll(async()=>(await new GenerationRepository(t.db).findById(gid))?.status,{timeout:15000}).toBe('completed');return gid as string;
}
it('ordinary API search→canonical describe→real runtime execution, full audit and reduced causal replay on next turn',async()=>{
 const gid=await start();const calls=await new ToolCallRepository(t.db).listByGeneration(gid);
 expect(calls.map(c=>c.toolName)).toEqual([SEARCH.name,TOOL.name,TOOL.name,'memory_search']);expect(calls.every(c=>c.status==='completed')).toBe(true);expect(calls[3]!.parentCallId).toBe(calls[2]!.id);
 expect(JSON.stringify(wires[2]!.messages)).toContain('Candidates are temporary');expect(JSON.stringify(wires[3]!.messages)).toContain('schema_loaded');
 expect(searches).toHaveLength(1);expect(searches[0]).not.toContain('FICTIONAL_PRIVATE_CHAT_NOT_FOR_SEARCH');expect(searches[0]).not.toContain('fictional-secret');expect(searches[0]).not.toContain('parameters');
 expect(JSON.stringify(wires[0]!.tools)).not.toContain('toolbox_catalog');expect(JSON.stringify(wires[0]!.tools)).not.toContain('wakeup_decide');expect((wires[0]!.tools as {function:{name:string}}[]).some(x=>x.function.name==='memory_search')).toBe(false);
 const described=calls[1]!.result as {parameters:unknown};expect(described.parameters).toEqual(MEMORY_DECLARATIONS.find(d=>d.name==='memory_search')!.parameters);
 useTools=false;await start('next fictional turn');const history=JSON.stringify(wires.at(-1)!.messages);
 expect(history).toContain('schema_loaded');expect(history).toContain('Candidates are temporary');expect(history).not.toContain('匹配标题、当前正文');
 expect((await new ToolCallRepository(t.db).listByGeneration(gid)).filter(x=>x.toolName==='memory_search')).toHaveLength(1);
 const publicGen=await app.inject({url:'/api/v1/generations/'+gid,headers:{cookie}});expect(publicGen.statusCode).toBe(200);expect(publicGen.body).not.toContain('toolbox_catalog');
});
it('no match is explicit and never executes a substitute tool',async()=>{
 searchStatus='not_found';const gid=await start();const calls=await new ToolCallRepository(t.db).listByGeneration(gid);expect(calls).toHaveLength(1);expect(calls[0]!.result).toMatchObject({status:'not_found',candidates:[]});
});
it('settings are authenticated, CAS protected, no credentials; modes survive old-client updates and remain per-partner',async()=>{
 expect((await app.inject({url:'/api/v1/function-models'})).statusCode).toBe(401);
 const cfg=await api('GET','/function-models');expect(JSON.stringify(cfg)).not.toContain('fictional-secret');
 expect((await app.inject({method:'PUT',url:'/api/v1/function-models',headers:{cookie},payload:{selection:null,version:0}})).statusCode).toBe(409);
 const scoped=new ToolboxService(t.db,{resolveTools:async()=>[],runSearch:async()=>''});await expect(scoped.view('fictional-foreign-user')).rejects.toMatchObject({code:'not_found'});
 await api('PUT',`/agents/${aid}/settings`,{memory:'managed',tools:{memory_search:false}});
 expect((await new ManagedMemoryService(t.db).settings(aid)).toolbox?.memory_search).toBe(true);expect((await new ManagedMemoryService(t.db).settings(bid)).toolbox).toBeUndefined();
 const r=await app.inject({method:'PUT',url:`/api/v1/agents/${bid}/toolbox`,headers:{cookie},payload:{tools:{memory_search:true}}});expect(r.statusCode).toBe(400);
 expect((await app.inject({method:'PUT',url:`/api/v1/agents/${aid}/toolbox`,headers:{cookie},payload:{tools:{wakeup_decide:true}}})).statusCode).toBe(400);
});
async function direct(){
 const tool:RuntimeToolDeclaration={name:'fixture_write',description:'fictional write',parameters:{type:'object',properties:{n:{type:'integer'}},required:['n'],additionalProperties:false}};
 let allowed=[tool];const runner=vi.fn(async()=>JSON.stringify({status:'found',tool_ids:['fixture_write']}));
 const service=new ToolboxService(t.db,{resolveTools:async()=>allowed,runSearch:runner});
 const c=await new ConversationRepository(t.db).create({agentId:aid});const gen=await new GenerationRepository(t.db).create({agentId:aid,conversationId:c.id,status:'running',systemPromptSnapshot:'fictional persona',runtimeSnapshot:{runtime_type:'openai-compatible',tools:toolboxPlan([tool],{fixture_write:true})}});
 const repo=new ToolCallRepository(t.db),delegate:ToolExecutor={execute:vi.fn(async()=>({status:'completed',result:{fictional:'persisted-original'}}))};
 async function run(name:string,args:unknown,ctxAid=aid){const row=await repo.create({id:ulid(),generationId:gen.id,callSeq:await repo.nextCallSeq(gen.id),toolName:name,toolKind:'builtin',arguments:args,status:'running'});const result=await service.execute({toolCallId:row.id,toolName:name,arguments:args},{agentId:ctxAid},delegate);await repo.finalizeIfRunning(row.id,result.status,{result:result.result,errorDetail:result.error});return result;}
 return {tool,service,repo,gen,delegate,runner,run,revoke:()=>{allowed=[];},change:()=>{allowed=[{...tool,description:'changed'}];}};
}
it('exact schema, optional description, active Generation, partner scope, current grants and versions are enforced before a side effect',async()=>{
 const h=await direct(),args={tool_id:h.tool.name,version:toolVersion(h.tool)};
 const invalid=await h.run(TOOL.name,{...args,action:'execute',arguments:{n:'wrong'}});expect(invalid.status).toBe('failed');expect(invalid.result).toMatchObject({status:'validation_failed',parameters:h.tool.parameters});expect(h.delegate.execute).not.toHaveBeenCalled();
 expect((await h.run(TOOL.name,{...args,action:'describe'},bid)).status).toBe('failed');
 expect((await h.run(TOOL.name,{...args,action:'describe'})).status).toBe('completed');
 expect((await h.run(TOOL.name,{...args,action:'execute',arguments:{n:'1'}})).status).toBe('failed');expect(h.delegate.execute).not.toHaveBeenCalled();
 const result=await h.run(TOOL.name,{...args,action:'execute',arguments:{n:1}});expect(result).toMatchObject({status:'completed',result:{result:{fictional:'persisted-original'}}});expect(h.delegate.execute).toHaveBeenCalledTimes(1);
 h.change();expect((await h.run(TOOL.name,{...args,action:'execute',arguments:{n:2}})).status).toBe('failed');expect(h.delegate.execute).toHaveBeenCalledTimes(1);
 h.revoke();expect((await h.run(SEARCH.name,{query:'fictional'})).result).toMatchObject({status:'not_found'});expect(h.runner).not.toHaveBeenCalled();
});
it('malformed/foreign search choices fail closed, never silently substitute candidates',async()=>{
 const h=await direct();h.runner.mockResolvedValueOnce('{"status":"found","tool_ids":["not_authorized"]}');expect((await h.run(SEARCH.name,{query:'fictional'})).status).toBe('failed');
 h.runner.mockResolvedValueOnce('not json');expect((await h.run(SEARCH.name,{query:'fictional'})).status).toBe('failed');expect(h.delegate.execute).not.toHaveBeenCalled();
});
it('binds each assistant catalog and frozen toolbox to its own MCP account', async () => {
 const accounts = [];
 for (const agent of [aid, bid]) {
  const server = await new MCPServerRepository(t.db).create({ name: agent, url: 'https://fixture.example/mcp', cachedTools: [{ name: 'list_labels' }] });
  accounts.push(server.id);
  await new AgentMCPLinkRepository(t.db).create({ agentId: agent, mcpServerId: server.id });
 }
 for (const [index, agent] of [aid, bid].entries()) {
  const catalog = await api('GET', '/agents/' + agent + '/tool-catalog');
  expect(catalog.tools.filter((tool: {name:string;effective:boolean}) => tool.name === 'list_labels' && tool.effective))
    .toMatchObject([{ server_id: accounts[index] }]);
 }
 useTools = false;
 const generation = await new GenerationRepository(t.db).findById(await start());
 const snapshot = generation!.runtimeSnapshot as RuntimeSnapshot;
 expect(snapshot.tools?.find(tool => tool.name === SEARCH.name)?.toolbox_catalog?.filter(tool => tool.name === 'list_labels'))
   .toMatchObject([{ mcp_server_id: accounts[0] }]);
});
it('mobile shared UI saves accordion model choice, yellow tool mode, disabled grants, and restores after re-entry',async()=>{
 const prior=await api('GET','/function-models');await api('PUT','/function-models',{selection:null,version:prior.version});
 const mobileServer=await new MCPServerRepository(t.db).create({name:'fictional Github',url:'https://fixture.example/mobile-mcp',cachedTools:[{name:'fixture_code_read',inputSchema:{type:'object'}},{name:'fixture_code_list',inputSchema:{type:'object'}}]});await new AgentMCPLinkRepository(t.db).create({agentId:aid,mcpServerId:mobileServer.id});
 const {chromium}=await import('@playwright/test');
 // Actual shared diary resources against the authenticated isolated Fastify backend.
 const {makeConnectedServer}=await import('../ui/diary/serve.mjs');
 await app.listen({port:0,host:'127.0.0.1'});const port=(app.server.address() as {port:number}).port;
 const server=makeConnectedServer({backendPort:port});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const browser=await chromium.launch({headless:true});
 try{
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});p.setDefaultTimeout(15000);
  const errors:string[]=[];p.on('pageerror',e=>errors.push(e.message));
  await p.context().addCookies([{name:'yanlan_session',value:cookie.split('=')[1]!,url:base,httpOnly:true,sameSite:'Strict'}]);
  await p.goto(base);await p.locator('#yl-splash').waitFor({state:'detached'});
  async function nav(id:string){
   if(!await p.locator('.home-carousel').count())await p.locator('#app [data-action="home"]').first().tap();
   await p.locator('.home-carousel').waitFor();
   await p.locator('.home-carousel').evaluate((el,id)=>{const b=el.querySelector(`[data-shortcut=${id}]`);el.scrollTo({left:([...el.children].indexOf(b!)*el.clientWidth)/3,behavior:'instant'});},id);
   await p.waitForFunction(id=>document.querySelector(`[data-shortcut=${id}]`)?.getAttribute('aria-current')==='true',id);await p.waitForTimeout(250);await p.locator(`[data-shortcut=${id}]`).tap();
  }
  await p.locator('#app .topbar, #app .home-carousel').first().waitFor();await nav('settings');
  await expect.poll(()=>p.url()).toContain('#settings');
  await p.locator('[data-action="function-models"]').tap();await p.locator('[data-function-models] summary').first().tap();
  await p.locator('[data-function-models] .paper-choice summary').first().tap();await p.getByRole('radio',{name:'fictional provider',exact:true}).tap();
  await p.locator('[data-function-models] .paper-choice summary').nth(1).tap();await p.getByRole('radio',{name:'fictional-model',exact:true}).tap();
  await expect.poll(async()=>(await api('GET','/function-models')).selection?.model).toBe('fictional-model');
  expect(await p.locator('[data-function-models] details.paper-fold').filter({has:p.getByText('工具搜索模型',{exact:true})}).first().locator('[data-save-state], .fineprint').count()).toBe(0);expect(await p.locator('[data-function-models] details.paper-fold').filter({has:p.getByText('语音转文字模型',{exact:true})}).first().textContent()).toContain('语音识别尚未接线');expect(await p.getByRole('button',{name:'保存',exact:true}).count()).toBe(0);
  await p.route('**/api/v1/function-models',async route=>{if(route.request().method()==='PUT')return route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:{code:'database_error',user_message:'fictional save failure'}})});return route.fallback();});
  await p.locator('[data-function-models] .paper-choice summary').nth(1).tap();await p.getByRole('radiogroup',{name:'模型',exact:true}).getByRole('radio',{name:'未选择',exact:true}).tap();
  await expect.poll(()=>p.locator('[data-function-models] .paper-choice summary').nth(1).innerText()).toContain('fictional-model');
  expect((await api('GET','/function-models')).selection?.model).toBe('fictional-model');await p.unroute('**/api/v1/function-models');
  await nav('partners');
  await p.locator(`[data-action="partner"][data-id="${aid}"]`).first().tap();await p.locator('[data-action="local-tools"]').tap();
  expect(await p.locator('[data-action="local-tool-card"][data-id="memory_search"]').count()).toBe(0);
  await p.locator('[data-action="local-tool-card"][data-id="memory"]').tap();
  expect(await p.locator('dialog[data-kind="tool-card"] .sheet-head').isVisible()).toBe(false);expect(await p.locator('dialog [data-toolbox]').count()).toBe(MEMORY_DECLARATIONS.length+MEMORY_TODO_TOOLS.length);
  const yellow=p.locator('[data-toolbox="memory_search"]');await yellow.waitFor();expect(await yellow.isChecked()).toBe(true);
  await yellow.tap();await expect.poll(async()=>(await new ManagedMemoryService(t.db).settings(aid)).toolbox?.memory_search).toBe(false);
  await yellow.tap();await expect.poll(async()=>(await new ManagedMemoryService(t.db).settings(aid)).toolbox?.memory_search).toBe(true);
  const enabled=p.locator('input[name="memory_search"]');await enabled.tap();await expect.poll(()=>yellow.isDisabled()).toBe(true);expect(await yellow.isChecked()).toBe(true);
  await enabled.tap();await expect.poll(()=>yellow.isDisabled()).toBe(false);
  await p.setViewportSize({width:320,height:740});expect(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  const pair=await p.locator('.toolbox-tool-row').first().evaluate(n=>[...n.querySelectorAll('input')].map(i=>({width:i.getBoundingClientRect().width,height:i.getBoundingClientRect().height})));expect(pair).toEqual([{width:54,height:44},{width:54,height:44}]);
  await p.mouse.click(5,5);await p.locator('dialog[open]').waitFor({state:'detached'});
  await p.locator('[data-action="local-tool-card"][data-id="avatar"]').tap();expect(await p.locator('dialog [data-toolbox]').count()).toBe(2);
  await p.mouse.click(5,5);await p.locator('dialog[open]').waitFor({state:'detached'});
  const avatarGroup=p.locator('[data-local-group="avatar"]');await avatarGroup.tap();await expect.poll(async()=>(await new ManagedMemoryService(t.db).settings(aid)).tools.set_my_avatar).toBe(false);expect((await new ManagedMemoryService(t.db).settings(aid)).tools.list_avatar_gallery).toBe(false);
  await avatarGroup.tap();await expect.poll(async()=>(await new ManagedMemoryService(t.db).settings(aid)).tools.set_my_avatar).toBe(true);
  await p.locator('.topbar [data-action="back"]').tap();await p.locator('[data-action="tools"]').tap();await p.locator(`[data-action="partner-mcp-card"][data-id="${mobileServer.id}"]`).tap();
  expect(await p.locator('dialog .sheet-head').isVisible()).toBe(false);expect(await p.locator('dialog [data-toolbox]').count()).toBe(2);expect(await p.locator('[data-toolbox="fixture_code_read"]').isChecked()).toBe(true);
  await p.locator('[data-toolbox="fixture_code_read"]').tap();await expect.poll(async()=>(await new ManagedMemoryService(t.db).settings(aid)).toolbox?.fixture_code_read).toBe(false);
  expect(errors).toEqual([]);
  await p.screenshot({path:process.env.TOOLBOX_UI_SCREENSHOT||dir+'/toolbox-mobile.png',fullPage:true});
 }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},60000);
it('concurrent yellow toggles merge atomically without changing ordinary grants',async()=>{
 const memory=new ManagedMemoryService(t.db);await Promise.all([
  api('PUT',`/agents/${aid}/toolbox`,{tools:{memory_get:true}}),
  api('PUT',`/agents/${aid}/toolbox`,{tools:{memory_search:false}}),
 ]);const settings=await memory.settings(aid);expect(settings.toolbox).toMatchObject({memory_get:true,memory_search:false});expect(settings.memory).toBe('managed');expect(settings.tools).toEqual({});
});
it('duplicate execution is blocked while running and abort never rewrites cancelled child audit as success',async()=>{
 const h=await direct(),args={action:'execute',tool_id:h.tool.name,version:toolVersion(h.tool),arguments:{n:1}};
 await h.run(TOOL.name,{...args,action:'describe',arguments:undefined});
 const outer=await h.repo.create({id:ulid(),generationId:h.gen.id,callSeq:await h.repo.nextCallSeq(h.gen.id),toolName:TOOL.name,toolKind:'builtin',arguments:args,status:'running'});
 let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});const executor:ToolExecutor={execute:vi.fn(async()=>{await wait;return {status:'completed',result:{fictional:true}};})};const controller=new AbortController();
 const call={toolCallId:outer.id,toolName:TOOL.name,arguments:args},ctx={agentId:aid,signal:controller.signal};
 const pending=h.service.execute(call,ctx,executor);await expect.poll(()=>vi.mocked(executor.execute).mock.calls.length).toBe(1);
 expect((await h.service.execute(call,ctx,executor)).status).toBe('failed');
 await t.pool.query("UPDATE generation SET status='aborted' WHERE id=$1",[h.gen.id]);controller.abort();await h.repo.cancelRunningByGeneration(h.gen.id,new Date());release();
 expect((await pending).status).toBe('failed');expect(executor.execute).toHaveBeenCalledTimes(1);
 expect((await h.repo.listByGeneration(h.gen.id)).filter(c=>c.parentCallId===outer.id)).toMatchObject([{status:'cancelled'}]);
});

it('new MCP declarations default to toolbox after model configuration, explicit false persists, clearing model safely retains unconfigured defaults',async()=>{
 const server=await new MCPServerRepository(t.db).create({name:'fictional toolbox MCP',url:'https://fixture.example/mcp',cachedTools:[{name:'fictional_mcp_read',inputSchema:{type:'object'}}]});
 await new AgentMCPLinkRepository(t.db).create({agentId:aid,mcpServerId:server.id});useTools=false;
 let gid=await start('fictional no tool invocation');let frozen=(await new GenerationRepository(t.db).findById(gid))!.runtimeSnapshot as RuntimeSnapshot;
 expect(frozen.tools?.find(t=>t.name===SEARCH.name)?.toolbox_catalog?.some(t=>t.name==='fictional_mcp_read')).toBe(true);
 await api('PUT',`/agents/${aid}/toolbox`,{tools:{fictional_mcp_read:false}});gid=await start('explicit always carry');frozen=(await new GenerationRepository(t.db).findById(gid))!.runtimeSnapshot as RuntimeSnapshot;expect(frozen.tools?.some(t=>t.name==='fictional_mcp_read')).toBe(true);
 await api('PUT',`/agents/${aid}/toolbox`,{tools:{memory_search:false}});const cfg=await api('GET','/function-models');await api('PUT','/function-models',{version:cfg.version,selection:null});
 const other=await new MCPServerRepository(t.db).create({name:'fictional no search MCP',url:'https://fixture.example/other',cachedTools:[{name:'fictional_other_read',inputSchema:{type:'object'}}]});await new AgentMCPLinkRepository(t.db).create({agentId:aid,mcpServerId:other.id});
 gid=await start('unconfigured search model');frozen=(await new GenerationRepository(t.db).findById(gid))!.runtimeSnapshot as RuntimeSnapshot;expect(frozen.tools?.some(t=>t.name==='fictional_other_read')).toBe(true);expect(frozen.tools?.some(t=>t.name===SEARCH.name)).toBe(false);
});

it('executes a known schema without prior describe and still records the actual child execution',async()=>{
 const h=await direct();const result=await h.run(TOOL.name,{action:'execute',tool_id:h.tool.name,version:toolVersion(h.tool),arguments:{n:1}});
 expect(result.status).toBe('completed');expect(h.delegate.execute).toHaveBeenCalledTimes(1);
 const calls=await h.repo.listByGeneration(h.gen.id);expect(calls.map(c=>c.toolName)).toEqual(['toolbox_tool','fixture_write']);expect(calls.every(c=>c.status==='completed')).toBe(true);
});
