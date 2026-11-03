import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { makeConnectedServer } from './serve.mjs';
const backend=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],mcp_servers:[],avatar_assets:[],avatar:null,preferences:null}));});
await new Promise(r=>backend.listen(0,'127.0.0.1',r));const server=makeConnectedServer({backendPort:backend.address().port});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:390,height:844},acceptDownloads:true});
try{
 const p=await context.newPage();const errors=[];p.on('pageerror',e=>{errors.push(e.message);console.error(e.stack);});await p.goto(base);await p.locator('.home').waitFor();await p.locator('#yl-splash').waitFor({state:'detached'});
 const diag=p.locator('[data-shortcut="diagnostics"]');await p.evaluate(()=>document.fonts.ready);await p.waitForTimeout(300);
 await p.locator('[data-action=shortcut-next]').click();await p.waitForFunction(()=>{const el=document.querySelector('.home-carousel');return el?.querySelector('[aria-current=true]')?.dataset.shortcut==='diagnostics' && Math.abs(el.scrollLeft-el.clientWidth)<1;});
 await diag.click();await p.locator('.diagnostics-root').waitFor();
 assert.match(await p.locator('.diagnostics-root').innerText(),/运行|当前入口/);
 await p.evaluate(()=>window.YanlanDiagnostics.clear());
 await p.evaluate(async()=>{await window.YanlanDiaryLive.api('/agents');await window.YanlanDiaryLive.api('/fixture-success',{method:'POST',body:{}});});
 assert.equal(await p.evaluate(()=>window.YanlanDiagnostics.snapshot().events.length),0);
 // Drive the *real* request wrapper, never production and never model endpoints.
 await p.route('**/api/v1/mcp-servers/fixture/tools',r=>r.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:{code:'database_error',technical_details:{code:'23503',message:'SECRET'},request_id:'req-8',user_message:'PRIVATE_TOOL_PARAM'}})}));
 await p.evaluate(()=>window.YanlanDiaryLive.api('/mcp-servers/fixture/tools').catch(()=>{}));
 await p.route('**/api/v1/attachments',r=>r.abort('failed'));
 await p.evaluate(()=>window.YanlanDiaryLive.api('/attachments',{method:'POST',body:{secret:'PRIVATE_FILE'}}).catch(()=>{}));
 for(const status of [401,403,429,500]){
  await p.route('**/api/v1/fixture',r=>r.fulfill({status,contentType:'application/json',body:'{"error":{"user_message":"PRIVATE"}}'}));
  await p.evaluate(()=>window.YanlanDiaryLive.api('/fixture',{},false).catch(()=>{}));await p.unroute('**/api/v1/fixture');
 }
 await p.route('**/api/v1/agents/fixture/rotation',r=>r.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:{code:'invalid_state',message:'PRIVATE_RAW_ERROR',request_id:'req-9',diagnostic:{version:1,reason:'rotation_memory_disabled',errorType:'AppError',release:'a'.repeat(40),frames:['src/rotation/service.ts:36:1'],originCodes:['invalid_state'],body:'PRIVATE'}}})}));
 await p.evaluate(()=>window.YanlanDiaryLive.api('/agents/fixture/rotation',{method:'PUT',body:{}}).catch(()=>{}));
 await p.evaluate(()=>window.YanlanDiagnostics.flush());await p.waitForTimeout(350);
 const saved=await p.evaluate(()=>localStorage.getItem('yanlan.diagnostics.v1'));assert.doesNotMatch(saved,/SECRET|PRIVATE|fixture/);assert.match(saved,/mcp.failed/);
 await p.locator('.diag-timeline summary').first().click();assert.equal(await p.locator('.diag-timeline details[open]').count(),1);
 const detail=p.locator('.diag-timeline details[data-diag-group][open]');await detail.getByText('这位伙伴尚未开启记忆系统',{exact:true}).waitFor();
 await detail.locator('[data-diag-detail] summary').click();await detail.getByText('技术详情',{exact:true}).waitFor();assert.match(await detail.locator('pre').innerText(),/src\/rotation\/service.ts:36:1/);
 await p.evaluate(()=>window.YanlanDiagnostics.event('javascript.error',{category:'javascript',code:'javascript_error'}));await p.waitForTimeout(350);assert.equal(await p.locator('[data-diag-detail][open]').count(),1);
 await p.locator('[data-diag-picker="filter"]').click();
 assert.equal(await p.locator('[data-diag-picker="filter"]').getAttribute('aria-expanded'),'true');
 // Live observations must not collapse an open picker or reset its scroll position.
 await p.waitForTimeout(300);await p.locator('#diag-filter-options .diag-picker-options').evaluate(el=>el.scrollTop=80);
 assert.ok(await p.locator('#diag-filter-options .diag-picker-options').evaluate(el=>el.scrollTop>0));
 await p.evaluate(()=>window.YanlanDiagnostics.event('request.failed',{category:'http',severity:'error',status:500}));await p.waitForTimeout(400);
 assert.equal(await p.locator('[data-diag-picker="filter"]').getAttribute('aria-expanded'),'true');
 assert.ok(await p.locator('#diag-filter-options .diag-picker-options').evaluate(el=>el.scrollTop>0));
 await p.locator('[data-diag-option="filter"][data-value="mcp"]').click();
 assert.equal(await p.locator('[data-diag-picker="filter"]').getAttribute('aria-expanded'),'false');
 assert.equal(await p.locator('[data-diag-option="filter"][data-value="mcp"]').getAttribute('aria-pressed'),'true');
 await p.locator('[data-diag-picker="range"]').focus();await p.keyboard.press('Enter');
 await p.locator('[data-diag-option="range"][data-value="day"]').click();
 assert.match(await p.locator('[data-diag-picker="range"]').innerText(),/最近一天/);
 await p.locator('[data-diag-picker="filter"]').click();await p.locator('[data-diag-picker="range"]').click();
 assert.equal(await p.locator('[data-diag-picker="filter"]').getAttribute('aria-expanded'),'false');
 await p.keyboard.press('Escape');assert.equal(await p.locator('[data-diag-picker="range"]').getAttribute('aria-expanded'),'false');assert.match(await p.locator('.diag-timeline').innerText(),/工具调用异常/);
 for(const width of [320,390,768,1280]){await p.setViewportSize({width,height:844});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'diagnostics layout fits '+width);}
 await p.setViewportSize({width:390,height:844});await p.screenshot({path:'/tmp/yanlan-diagnostics-mobile.png',fullPage:true});
 await p.locator('.diag-timeline details').evaluateAll(elements=>elements.forEach(e=>e.open=true));
 assert.match(await p.locator('.diag-timeline').innerText(),/database_error/);
 const downloadPromise=p.waitForEvent('download');await p.locator('[data-diag-export]').click();const download=await downloadPromise;const stream=await download.createReadStream();let report='';for await(const c of stream)report+=c;
 assert.equal(JSON.parse(report).format,'yanlan.diagnostics.v1');assert.equal(JSON.parse(report).range,'day');assert.doesNotMatch(report,/SECRET|PRIVATE/);
 await p.evaluate(()=>navigator.serviceWorker.ready);await p.waitForFunction(()=>!!navigator.serviceWorker.controller);await context.setOffline(true);
 await p.goto(base);await p.locator('.diagnostics-root').waitFor();assert.match(await p.title(),/本机诊断/);await p.locator('[data-diag-picker=range]').click();await p.locator('[data-diag-option=range][data-value=fault]').click();assert.match(await p.locator('[data-diag-picker=range]').innerText(),/最近一次故障/);assert.match(await p.locator('.diagnostics-root').innerText(),/请求未完成|工具调用异常/);
 const cacheKeys=await p.evaluate(async()=>{const names=await caches.keys();const out=[];for(const n of names){const c=await caches.open(n);out.push(...(await c.keys()).map(r=>new URL(r.url).pathname));}return out;});
 assert.ok(cacheKeys.every(k=>/^\/diagnostics(?:-offline(?:\.js)?|\.js|\.css)$/.test(k)));assert.equal(cacheKeys.length,4);
 p.once('dialog',d=>d.accept());await p.locator('[data-diag-clear]').click();await p.waitForFunction(()=>JSON.parse(localStorage.getItem('yanlan.diagnostics.v1')).events.length===0);
 await context.setOffline(false);await p.goto(base);await p.locator('.home').waitFor();assert.equal(await p.locator('[data-shortcut=partners]').count(),1);
 assert.deepEqual(errors,[]);console.log('PASS: real navigation/request hooks; HTTP/network/MCP faults; private-value redaction; filter/timeline/export; offline restart; bounded public-only SW cache; clear; home regression.');
}finally{await browser.close();server.closeAllConnections();backend.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);}
