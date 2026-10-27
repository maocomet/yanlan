import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "./serve.mjs";

let releaseRead;
const gate = new Promise(r => {releaseRead=r;});
let fail = true, generations = 0;
const backend = http.createServer(async(req,res)=>{
  const path = new URL(req.url,"http://fixture").pathname;
  if (path.includes("generations")) generations++;
  if (path.endsWith("provider-connections") && fail) {
    await gate;
    res.writeHead(503,{"content-type":"application/json"});
    res.end('{"error":{"code":"unavailable"}}'); return;
  }
  res.writeHead(200,{"content-type":"application/json"});
  res.end(JSON.stringify({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],mcp_servers:[],avatar_assets:[],avatar:null,preferences:null}));
});
await new Promise(r=>backend.listen(0,"127.0.0.1",r));
const server = makeConnectedServer({backendPort:backend.address().port});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const browser=await chromium.launch({headless:true});
try {
  const p=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[];
  p.on("pageerror",e=>errors.push(e.message));
  await p.addInitScript(()=>sessionStorage.setItem("yanlan.diary.live.drafts.v1",'{"fictional":"keep this draft"}'));
  await p.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:"domcontentloaded"});
  await p.getByText("正在读取伙伴和小屋设置…").waitFor();
  assert.ok(await p.getByRole("link",{name:"重新打开"}).isVisible());
  releaseRead();
  await p.getByRole("heading",{name:"小屋暂时没连上"}).waitFor();
  assert.equal(await p.evaluate(()=>sessionStorage.getItem("yanlan.diary.live.drafts.v1")), '{"fictional":"keep this draft"}');
  fail=false;
  await p.getByRole("link",{name:"重新连接小屋"}).click();
  await p.locator(".home").waitFor();
  assert.equal(generations,0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({slow_read_has_progress:true,failure_has_retry:true,draft_preserved:true,retry_opens_home:true,model_requests:generations,browser_errors:errors.length}));
} finally {
  releaseRead();
  await browser.close();server.closeAllConnections();backend.closeAllConnections();
  await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);
}
