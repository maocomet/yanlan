import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "./serve.mjs";
const backend=http.createServer((req,res)=>{res.writeHead(401);res.end('{}');});
await new Promise(r=>backend.listen(0,"127.0.0.1",r));
const server=makeConnectedServer({backendPort:backend.address().port});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true});
try {
 const approved='https://dish-fall-mixed-proc.trycloudflare.com';
 const probe=await fetch(base+'/connection-probe?id='+'a'.repeat(24),{headers:{Origin:approved}});
 assert.equal(probe.status,200);assert.equal(probe.headers.get('access-control-allow-origin'),approved);
 assert.equal(probe.headers.get('timing-allow-origin'),approved);
 assert.equal(probe.headers.get('access-control-allow-credentials'),null);
 assert.match(probe.headers.get('cache-control'),/no-store/);
 const denied=await fetch(base+'/connection-probe?id='+'b'.repeat(24),{headers:{Origin:'https://unapproved.invalid'}});
 assert.equal(denied.headers.get('access-control-allow-origin'),null);
 const privateApi=await fetch(base+'/api/v1/agents',{headers:{Origin:approved}});
 assert.equal(privateApi.status,401);assert.equal(privateApi.headers.get('access-control-allow-origin'),null);
 assert.equal((await fetch(base+'/connection-probe?id=bad')).status,400);
 assert.equal((await fetch(base+'/connection-probe?id='+'c'.repeat(24),{method:'POST'})).status,405);
 const p=await browser.newPage();const calls=[],errors=[];let abortFormal=false;
 p.on('pageerror',e=>errors.push(e.message));
 for(const origin of ['https://yanlan.maomao.im',approved]) {
  await p.context().addCookies([{name:'yanlan_session',value:'fictional-not-sent',url:origin}]);
  await p.route(origin+'/connection-probe?*',async route=>{
   const req=route.request(),url=new URL(req.url());calls.push({url,headers:await req.allHeaders()});
   if(abortFormal&&url.hostname==='yanlan.maomao.im')return route.abort('failed');
   await route.fulfill({status:url.hostname==='yanlan.maomao.im'?503:200,headers:{'content-type':'application/json','access-control-allow-origin':base,'timing-allow-origin':base},body:'{"server_ms":1}'});
  });
 }
 await p.goto(base+'/connection-check-v3');await p.locator('#copy:enabled').waitFor();
 const text=await p.locator('#result').innerText();
 assert.match(text,/诊断版本：3/);assert.match(text,/正式入口 1：HTTP 503/);assert.match(text,/备用入口 1：HTTP 200/);
 assert.equal(calls.length,4);assert.equal(new Set(calls.map(c=>c.url.searchParams.get('id'))).size,4);
 assert.ok(calls.every(c=>c.headers.cookie===undefined && /^[a-f0-9]{24}$/.test(c.url.searchParams.get('id'))));
 abortFormal=true;await p.reload();await p.locator('#copy:enabled').waitFor();
 assert.match(await p.locator('#result').innerText(),/正式入口 1：连接失败/);
 assert.match(await p.locator('#result').innerText(),/备用入口 2：HTTP 200/);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({paired_comparison:true,unique_trace_ids:true,credentials_omitted:true,public_cors_scoped:true,private_api_cors_unchanged:true,failed_formal_does_not_hide_backup:true,browser_errors:errors.length}));
}finally{
 await browser.close();server.closeAllConnections();backend.closeAllConnections();
 await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);
}
