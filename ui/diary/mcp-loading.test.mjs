import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium} from '@playwright/test';
import {makeConnectedServer} from './serve.mjs';
let release;const held=new Promise(r=>{release=r;});let initial=true,tests=0;
const backend=http.createServer(async(req,res)=>{
 const path=new URL(req.url,'http://fixture').pathname;
 if(path.endsWith('/body-stall')){res.writeHead(200,{'content-type':'application/json'});res.flushHeaders();res.write('{');return;}
 if(path.endsWith('/s1/headers') && initial){await held;res.writeHead(503,{'content-type':'application/json'});res.end('{}');return;}
 if(path.endsWith('/s1/test'))tests++;
 res.writeHead(200,{'content-type':'application/json'});
 res.end(JSON.stringify({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],
  mcp_servers:[{id:'s1',name:'虚构MCP',enabled:1,url:'https://example.invalid/mcp'}],
  avatar_assets:[],avatar:null,preferences:null,headers:[{name:'X-Fixture',configured:true}],test:{status:'fixture-only'},refresh:{status:'fixture-only',tool_count:0}}));
});
await new Promise(r=>backend.listen(0,'127.0.0.1',r));const server=makeConnectedServer({backendPort:backend.address().port});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch({headless:true});
try{
 const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});const errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.goto(`http://127.0.0.1:${server.address().port}/`);await p.locator('.home').waitFor();
 await p.locator('.home').evaluate(el=>{const b=document.createElement('button');b.id='fixture-settings';b.dataset.action='settings';b.textContent='打开设置';el.append(b);});
 await p.locator('#fixture-settings').tap();await p.locator('[data-action=servers]').tap();await p.locator('[data-action=server]').tap();
 await p.locator('[data-header-status]').filter({hasText:'正在读取'}).waitFor();
 assert.equal(await p.locator('[data-add]').isDisabled(),true);
 await p.locator('[data-test]').tap();await p.locator('[data-resource-status]').filter({hasText:'fixture-only'}).waitFor();assert.equal(tests,1);
 release();await p.locator('[data-retry-headers]').waitFor();
 assert.equal(await p.locator('[data-add]').isDisabled(),true);
 await p.locator('[data-discover]').tap();await p.locator('[data-discovered-tools]').filter({hasText:'fixture-only'}).waitFor();
 initial=false;await p.locator('[data-retry-headers]').tap();await p.locator('[name=header-name]').waitFor();
 assert.equal(await p.locator('[name=header-name]').inputValue(),'X-Fixture');
 assert.equal(await p.locator('[name=header-value]').inputValue(),'');
 await p.locator('[data-add]').tap();assert.equal(await p.locator('.header-pair').count(),2);
 await p.locator('[data-remove]').last().tap();assert.equal(await p.locator('.header-pair').count(),1);
 for(const width of [320,390,768]){await p.setViewportSize({width,height:844});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
 const bodyFailures=await p.evaluate(async()=>{
   const results=[];
   for(const method of ['GET','PATCH']){
     try {await window.YanlanDiaryLive.api('/body-stall',{method,signal:AbortSignal.timeout(80)});results.push({unexpectedSuccess:true});}
     catch(e){results.push({code:e.code,unknown:e.outcomeUnknown});}
   }
   return results;
 });
 assert.deepEqual(bodyFailures,[{code:'network_timeout',unknown:false},{code:'network_timeout',unknown:true}]);
 let refreshAttempts=0;
 await p.route('**/api/v1/agents',route=>route.fulfill({status:401,contentType:'application/json',body:'{"error":{"code":"session_invalid"}}'}));
 await p.route('**/api/v1/auth/refresh',async route=>{refreshAttempts++;await new Promise(r=>setTimeout(r,100));return route.abort('failed');});
 const interrupted=await p.evaluate(async()=>{
   sessionStorage.setItem('yanlan.diary.live.drafts.v1','{"fictional":"keep draft"}');
   return Promise.allSettled([window.YanlanDiaryLive.api('/agents'),window.YanlanDiaryLive.api('/agents')]).then(r=>r.map(x=>x.reason?.code));
 });
 assert.deepEqual(interrupted,['network_interrupted','network_interrupted']);
 assert.equal(refreshAttempts,1);
 assert.equal(await p.locator('#live-login').count(),0);
 assert.equal(await p.evaluate(()=>sessionStorage.getItem('yanlan.diary.live.drafts.v1')),'{"fictional":"keep draft"}');
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({touch_actions:true,pending_headers_cannot_be_edited:true,independent_buttons_bound_before_read:true,failed_read_retry:true,masked_values_not_echoed:true,add_remove_work:true,refresh_network_failure_preserves_drafts:true,interrupted_response_body_is_failure:true,widths:[320,390,768],browser_errors:0}));
}finally{release();await browser.close();server.closeAllConnections();backend.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);}
