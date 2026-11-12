import { beforeAll, beforeEach, afterEach, afterAll, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/config/load.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { UserAccountRepository, DeviceSessionRepository, RuntimeConfigRepository, GenerationRepository, ToolCallRepository } from '../src/repository/index.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { ToolboxService } from '../src/toolbox/service.js';
import { toolboxPlan } from '../src/toolbox/core.js';
import { ulid } from '../src/types/ulid.js';
import { ARTIFACT_TOOLS, ARTIFACT_NAMES } from '../src/artifacts/tools.js';
let t:TestDb,dir:string,app:ReturnType<typeof buildApp>,cookie:string,uid:string,aid:string,bid:string,cid:string,provider:string;
interface Receipt { candidates?:Array<{tool_id:string;version:string}>;parameters?:unknown;name?:string;tool_id?:string;version?:string;result?:{draft_id?:string} }
interface Wire { messages:Array<{role:string;content:string}>;tools?:unknown }
let wires:Wire[],searchCount:number,doFiles:boolean;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);dir=await mkdtemp('/tmp/yanlan-artifact-v11-fixtures-');});
afterAll(async()=>{await t.pool.end();await rm(dir,{recursive:true,force:true});});
beforeEach(async()=>{
 await t.truncateAll();wires=[];searchCount=0;doFiles=false;
 uid=(await new UserAccountRepository(t.db).create({username:'fictional-v11',passwordHash:'unused'})).id;
 cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(uid,{})).token;
 const registry=new RuntimeRegistry().register('openai-compatible',snapshot=>new OpenRouterRuntime({params:snapshot.params,apiKey:'fictional',fetchImpl:async(_url,init)=>{
  const wire=JSON.parse(String(init?.body)) as Wire;const step=wires.length;wires.push(wire);
  let name='',args:unknown={};
  if(doFiles&&step<7){
   const results=wire.messages.filter((m)=>m.role==='tool').map((m)=>JSON.parse(m.content) as Receipt);
   const receipt=results.findLast((r)=>r.candidates)?.candidates;
   const workflowVersions=Object.fromEntries((receipt??[]).map(r=>[r.tool_id,r.version]));
   const described=results.filter((r)=>r.parameters).at(-1);
   const draft=results.find((r)=>r.result?.draft_id)?.result.draft_id;
   if(step===0){name='toolbox_search';args={query:'帮我做个可下载的 Markdown 笔记'};}
   else if(step%2){name='toolbox_tool';const id=ARTIFACT_NAMES[(step-1)/2]!;args={action:'describe',tool_id:id,version:workflowVersions[id]??results.find((r)=>r.tool_id===id)?.version};}
   else{name='toolbox_tool';args={action:'execute',tool_id:described.name,version:described.version,arguments:step===2?{format:'md',filename:'虚构笔记.md'}:step===4?{draft_id:draft,sequence:0,content:'# 虚构笔记\n这不是私人资料。'}:{draft_id:draft}};}
  }
  // Every decision uses only the actual next request, with no out-of-band model memory.
  const delta=name?{tool_calls:[{index:0,id:'fixture-'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]}:{content:'虚构最终回复'};
  return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:name?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 }}));
 app=buildApp({config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),db:t.db,logger:false,secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),runtimeRegistry:registry,toolboxSearchRunner:async()=>{searchCount++;return JSON.stringify({status:'found',tool_ids:['artifact_begin']});}});
 provider=(await api('POST','/provider-connections',{provider:'openai-compatible',name:'虚构工具模型',base_url:'https://fixture.example/v1',api_key:'fictional'})).provider_connection.id;
 await api('POST',`/provider-connections/${provider}/models/manual`,{model:'fictional-model',supports_tools:true});
 aid=await agent('虚构伙伴 A','a');bid=await agent('虚构伙伴 B','b');cid=(await api('POST','/conversations',{agent_id:aid})).conversation.id;
});
afterEach(async()=>{await app.close();});
async function api(method:'GET'|'POST'|'PUT',path:string,payload?:unknown){const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(300);return r.json();}
async function agent(name:string,slug:string){const id=(await api('POST','/agents',{name,slug:'fictional-v11-'+slug})).agent.id;await api('PUT',`/agents/${id}/runtime`,{runtime_type:'openai-compatible',provider_connection_id:provider,model:'fictional-model',capabilities:{tools:false,context_window_tokens:65536,context_window_mode:'manual'}});await api('POST',`/agents/${id}/configuration/complete`,{});return id;}
async function start(){const m=(await api('POST',`/conversations/${cid}/messages`,{content:'虚构文件请求'})).message;const g=(await api('POST',`/conversations/${cid}/generations`,{message_ids:[m.id]})).generation.generation_id;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(g))?.status,{timeout:15000}).toBe('completed');return (await new GenerationRepository(t.db).findById(g))!;}
async function search(on=true){const cfg=await api('GET','/function-models');await api('PUT','/function-models',{selection:on?{connection_id:provider,model:'fictional-model'}:null,version:cfg.version});}
it('legacy master OFF no longer masks verified model capability; grant remains partner-only; safe direct fallback and explicit choices survive',async()=>{
 expect((await new RuntimeConfigRepository(t.db).findByAgent(aid))?.capabilities).toMatchObject({tools:true});
 expect((await api('GET',`/agents/${aid}/artifacts`)).enabled).toBe(false);
 await api('PUT',`/agents/${aid}/artifacts`,{enabled:true,version:0});
 await api('PUT',`/agents/${aid}/settings`,{memory:'off',tools:{list_avatar_gallery:false,set_my_avatar:false,memory_search:false}});
 await api('PUT',`/agents/${aid}/toolbox`,{tools:{artifact_begin:true}});
 const g=await start();expect(g.runtimeSnapshot?.tools?.some(x=>['list_avatar_gallery','set_my_avatar','memory_search'].includes(x.name))).toBe(false);expect(g.runtimeSnapshot?.tools?.filter((x)=>x.name.startsWith('artifact_'))).toHaveLength(4);
 expect((await api('GET',`/agents/${bid}/artifacts`)).enabled).toBe(false);
 await search();wires=[];const boxed=await start();expect(boxed.runtimeSnapshot?.tools?.find((x)=>x.name==='toolbox_search')?.toolbox_catalog?.filter((x)=>x.name.startsWith('artifact_'))).toHaveLength(4);
 await api('PUT',`/agents/${aid}/toolbox`,{tools:{artifact_begin:false}});wires=[];const direct=await start();expect(direct.runtimeSnapshot?.tools?.some((x)=>x.name==='artifact_begin')).toBe(true);
 await t.pool.query("UPDATE provider_model SET supports_tools=0,raw_metadata='{\"supports_tools\":false}' WHERE provider_connection_id=$1",[provider]);
 expect((await new RuntimeConfigRepository(t.db).findByAgent(aid))?.capabilities).toMatchObject({tools:false});expect((await api('GET',`/agents/${aid}/artifacts`)).available).toBe(false);
 expect((await new GenerationRepository(t.db).findById(g.id))?.runtimeSnapshot).toEqual(g.runtimeSnapshot);
});
it('a single search discovers the full authorized file workflow and executes real persisted begin/append/finalize plus final reply',async()=>{
 await api('PUT',`/agents/${aid}/artifacts`,{enabled:true,version:0});await search();doFiles=true;
 const g=await start();const calls=await new ToolCallRepository(t.db).listByGeneration(g.id);
 expect(searchCount).toBe(1);expect(wires[3]!.messages.some(m=>m.role==='tool'&&m.content.includes('artifact_finalize'))).toBe(true);expect(calls.every(c=>c.status==='completed')).toBe(true);
 expect(calls.filter(c=>c.parentCallId).map(c=>c.toolName)).toEqual(['artifact_begin','artifact_append','artifact_finalize']);
 expect((calls[0]!.result as {candidates:Array<{tool_id:string}>}).candidates.map((c)=>c.tool_id)).toEqual([...ARTIFACT_NAMES]);
 expect((await t.pool.query('SELECT count(*) n FROM message_attachment')).rows[0].n).toBe('1');
 expect(JSON.stringify(calls)).not.toContain('这不是私人资料');
});
it('mobile local tools commit once after parallel reads; failed/old routes cannot paint false grants; saved toggles survive navigation',async()=>{
 await api('PUT',`/agents/${aid}/artifacts`,{enabled:true,version:0});await search();
 // Valid state is returned by the real authenticated backend; inject only delay/failure and an enabled rotation fixture.
 const {chromium}=await import('@playwright/test');const {makeConnectedServer}=await import('../ui/diary/serve.mjs');
 await app.listen({port:0,host:'127.0.0.1'});const server=makeConnectedServer({backendPort:(app.server.address() as {port:number}).port});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port,browser=await chromium.launch({headless:true});
 const evidence:Array<unknown>=[];
 try{
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});page.setDefaultTimeout(15000);
  await page.context().addCookies([{name:'yanlan_session',value:cookie.split('=')[1]!,url:base,httpOnly:true,sameSite:'Strict'}]);
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{let live;Object.defineProperty(window,'YanlanDiaryLive',{configurable:true,get:()=>live,set:value=>{live=value;const attach=value.attach;value.attach=host=>{window.fixtureUI=host;return attach(host);};}});});
  await page.goto(base);await page.locator('#yl-splash').waitFor({state:'detached'});

  // UI host is private to the app; route through actual actions after preparing test state.
  await page.evaluate(()=>window.fixtureUI.go('partners'));
  await page.locator(`[data-action="partner"][data-id="${aid}"]`).first().click();
  let delay=true,fail=false,lateA=false;const started:number[]=[],rotationStarted:number[]=[];
  await page.route('**/api/v1/agents/*/rotation',async route=>{
   if(route.request().method()!=='GET')return route.fallback();rotationStarted.push(Date.now());
   if(delay)await new Promise(r=>setTimeout(r,lateA?(route.request().url().includes(aid)?850:100):500));
   if(fail)return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'external_runtime_error',user_message:'虚构读取失败'}})});
   const response=await route.fetch();const body=await response.json();body.config.auto_enabled=route.request().url().includes(aid);await route.fulfill({response,json:body});
  });
  await page.route('**/api/v1/agents/*/artifacts',async route=>{if(route.request().method()==='GET'){started.push(Date.now());if(delay)await new Promise(r=>setTimeout(r,lateA?(route.request().url().includes(aid)?950:100):300));}return route.fallback();});
  await page.evaluate(()=>{
   window.localPaints=[];window.localFormCount=0;const seen=new WeakSet();const observer=new MutationObserver(()=>{
    const f=document.querySelector('form[data-form="local-tools"]');
    if(f&&!seen.has(f)){seen.add(f);window.localFormCount++;}
    if(f)window.localPaints.push({pid:f.getAttribute('data-pid'),rows:f.querySelectorAll('.permission-row').length,rotation:f.querySelector('[data-local-rotation] input')?.checked,artifact:f.querySelector('[data-artifact-grant] input')?.checked});
   });observer.observe(document.querySelector('#app'),{childList:true,subtree:true});
  });
  await page.locator('[data-action="local-tools"]').click();
  await page.getByRole('switch',{name:'自动上下文轮换'}).waitFor();
  expect(await page.getByRole('switch',{name:'自动上下文轮换'}).isChecked()).toBe(true);
  expect(await page.locator('[data-artifact-grant] input').isChecked()).toBe(true);
  expect(await page.evaluate(()=>window.localFormCount)).toBe(1);expect(Math.abs(started[0]!-rotationStarted[0]!)).toBeLessThan(250);
  const paints=await page.evaluate(()=>window.localPaints);expect(paints.length).toBeGreaterThan(0);expect(paints.every(p=>p.pid===aid&&p.rotation===true&&p.artifact===true)).toBe(true);
  for(const width of [360,390,430,1024]){await page.setViewportSize({width,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:`reports/artifact-v11-20261112/local-tools-${width}.png`,fullPage:true});}
  const rejectSave=async route=>{if(route.request().method()==='PUT')return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'database_error',message:'虚构授权保存失败',user_message:'虚构授权保存失败'}})});return route.fallback();};
  await page.route('**/api/v1/agents/*/artifacts',rejectSave);
  await page.locator('[data-artifact-grant] input').click();
  await page.locator('[data-artifact-grant] [role="status"]').getByText('虚构授权保存失败').waitFor();
  expect(await page.locator('[data-artifact-grant] input').isChecked()).toBe(true);expect(await page.locator('[data-artifact-grant] input').isDisabled()).toBe(false);
  await page.unroute('**/api/v1/agents/*/artifacts',rejectSave);
  await page.locator('[data-action="local-tool-card"][data-id="artifact"]').click();
  expect(await page.locator('dialog [data-toolbox]').count()).toBe(4);expect(await page.locator('dialog [data-toolbox]').first().isChecked()).toBe(true);
  const yellow=page.locator('dialog [data-toolbox="artifact_begin"]');await yellow.click();await expect.poll(()=>yellow.isDisabled()).toBe(false);expect(await yellow.isChecked()).toBe(false);
  await page.keyboard.press('Escape');
  delay=false;fail=true;
  // Force a real re-entry through the existing host, preserving the page's normal navigation/epoch checks.
  await page.locator('[data-action="back"]').click();await page.locator('[data-action="local-tools"]').click();
  await page.locator('[data-local-rotation]').getByRole('button',{name:'读取失败，重试'}).waitFor();expect(await page.locator('[data-local-rotation] input').count()).toBe(0);
  fail=false;await page.locator('[data-local-rotation]').getByRole('button',{name:'读取失败，重试'}).click();await page.getByRole('switch',{name:'自动上下文轮换'}).waitFor();
  expect(await page.getByRole('switch',{name:'自动上下文轮换'}).isChecked()).toBe(true);
  delay=true;lateA=true;
  await page.evaluate(async({a,b})=>{const first=window.fixtureUI.go('local-tools',{pid:a});await new Promise(r=>setTimeout(r,20));const second=window.fixtureUI.go('local-tools',{pid:b});await Promise.allSettled([first,second]);},{a:aid,b:bid});
  expect(await page.locator('#app main form[data-form="local-tools"]').getAttribute('data-pid')).toBe(bid);
  expect(await page.getByRole('switch',{name:'自动上下文轮换'}).isChecked()).toBe(false);
  expect(await page.locator('[data-artifact-grant] input').isChecked()).toBe(false);
  expect(errors).toEqual([]);expect(started.length).toBeGreaterThan(1);
  evidence.push({widths:[360,390,430,1024],paints,initialFormInsertions:1,parallelStartDeltaMs:Math.abs(started[0]!-rotationStarted[0]!),readFailure:'no false switch',toolboxModeSaved:true,pageErrors:errors});
  await import('node:fs/promises').then(fs=>fs.writeFile('reports/artifact-v11-20261112/ui-evidence.json',JSON.stringify(evidence,null,2)));
  await page.close();
 }finally{await browser.close();await new Promise<void>(r=>server.close(()=>r()));}
});
it('bilingual discovery receipts stay bounded, carry all workflow versions, and distinguish configuration failure from no match',async()=>{
 await search();const tools=ARTIFACT_TOOLS.map(t=>({...t,artifact_grant_version:1}));
 const generation=await new GenerationRepository(t.db).create({conversationId:cid,agentId:aid,status:'running',systemPromptSnapshot:'fictional',runtimeSnapshot:{tools:toolboxPlan(tools,{},true)}});
 let calls=0,match=true,authorized=true;const queries=['帮我做个 PDF','生成两页手绘风小纸条','写一封可下载的信','整理成 .md 笔记','导出 txt','设计含 CSS 的讲义','create a PDF report','continue writing the draft','finalize/send file'];
 const service=new ToolboxService(t.db,{resolveTools:async()=>authorized?tools:[],runSearch:async(_selection,prompt)=>{calls++;const input=JSON.parse(prompt) as {query:string;catalog:Array<{tool_id:string;description:string}>};expect(input.catalog.every(x=>x.description.length<=320)).toBe(true);expect(input.catalog.find(x=>x.tool_id==='artifact_append')?.description).toContain('<style>');const chosen=input.query==='continue writing the draft'?'artifact_append':input.query==='finalize/send file'?'artifact_finalize':'artifact_begin';return JSON.stringify({status:match?'found':'not_found',tool_ids:match?[chosen]:[]});}});
 async function run(query:string){const id=ulid();await new ToolCallRepository(t.db).create({id,generationId:generation.id,callSeq:await new ToolCallRepository(t.db).nextCallSeq(generation.id),toolName:'toolbox_search',toolKind:'builtin',arguments:{query},status:'running'});return service.execute({toolCallId:id,toolName:'toolbox_search',arguments:{query}},{agentId:aid},{execute:async()=>{throw Error('search must never execute');}});}
 for(const query of queries){const result=await run(query);expect(result.status).toBe('completed');const receipt=result.result as {candidates:Array<{tool_id:string;version:string}>};expect(receipt.candidates.length).toBeLessThanOrEqual(5);expect(receipt.candidates.every(c=>/^[a-f0-9]{64}$/.test(c.version))).toBe(true);if(!query.includes('draft')&&!query.includes('finalize'))expect(receipt.candidates.map(c=>c.tool_id)).toEqual([...ARTIFACT_NAMES]);}
 expect(calls).toBe(9);match=false;expect((await run('fictional absent feature')).result).toMatchObject({status:'not_found',candidates:[]});
 await search(false);expect((await run('fictional file')).error?.code).toBe('search_unconfigured');expect(calls).toBe(10);
 authorized=false;expect((await run('fictional file')).result).toMatchObject({status:'not_found',candidates:[]});expect(calls).toBe(10);
});
