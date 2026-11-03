import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "./serve.mjs";
let fail=false;
const requests=[];
const backend=http.createServer((req,res)=>{
  requests.push({path:req.url,cookie:req.headers.cookie});
  res.writeHead(fail?503:200,{"content-type":"application/json"});res.end('{}');
});
await new Promise(r=>backend.listen(0,"127.0.0.1",r));
const server=makeConnectedServer({backendPort:backend.address().port});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage({viewport:{width:390,height:844}});
 const base=`http://127.0.0.1:${server.address().port}`;
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.context().addCookies([{name:'yanlan_session',value:'fictional-not-sent',url:base}]);
 await page.goto(base+'/connection-check-v2');
 await page.locator('#copy:enabled').waitFor();
 assert.match(await page.locator('#result').innerText(),/诊断版本：2/);
 assert.ok((await page.locator('script[src]').getAttribute('src')).includes('?rev='));
 assert.match(await page.locator('#result').innerText(),/入口连接 1：HTTP 200/);
 assert.match(await page.locator('#result').innerText(),/后端连接 1：HTTP 200/);
 assert.match(await page.locator('#result').innerText(),/协议 .*；DNS \d+ms；建连 \d+ms；等待首字节/);
 assert.ok(requests.every(r=>r.path==='/api/v1/auth/status' && r.cookie===undefined));
 fail=true;await page.reload();await page.locator('#copy:enabled').waitFor();
 assert.match(await page.locator('#result').innerText(),/后端连接 1：HTTP 503/);
 assert.match(await page.locator('#result').innerText(),/入口连接 1：HTTP 200/);
 await page.route('**/api/v1/auth/status',r=>r.abort('failed'));
 await page.reload();await page.locator('#copy:enabled').waitFor();
 assert.match(await page.locator('#result').innerText(),/后端连接 1：连接失败/);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({normal_connections:true,backend_failure_distinguished:true,network_error_distinguished:true,no_private_requests:true,no_cookie_sent:true,browser_errors:errors.length}));
}finally{
 await browser.close();server.closeAllConnections();backend.closeAllConnections();
 await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);
}
