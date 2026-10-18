import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "./serve.mjs";

let testing=false, hold=null, fail=false;
const reads=[];
const backend=http.createServer(async(req,res)=>{
  const path=new URL(req.url,"http://fixture").pathname.replace('/api/v1','');
  if(testing) reads.push(path);
  if(testing && /^(\/agents|\/avatar-assets|\/me\/avatar|\/me\/preferences)/.test(path)) {
    res.writeHead(503,{'content-type':'application/json'});res.end('{}');return;
  }
  if(testing && path==='/provider-connections' && hold) await hold;
  if(testing && path==='/mcp-servers' && fail) {
    res.writeHead(503,{'content-type':'application/json'});res.end('{}');return;
  }
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],mcp_servers:[],avatar_assets:[],avatar:null,preferences:null}));
});
await new Promise(r=>backend.listen(0,'127.0.0.1',r));
const server=makeConnectedServer({backendPort:backend.address().port});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true});
let release=()=>{};
try {
  const p=await browser.newPage({viewport:{width:390,height:844}});
  const errors=[];p.on('pageerror',e=>errors.push(e.message));
  await p.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:'domcontentloaded'});
  await p.locator('.home').waitFor();
  // Exercise the actual settings buttons after boot; unrelated endpoints fail.
  await p.evaluate(()=>window.YanlanDiaryLive.beforeNavigate('settings',{}));
  await p.locator('.home').evaluate(el=>{
    const b=document.createElement('button');b.dataset.action='settings';b.id='fixture-settings';el.append(b);
  });
  await p.locator('#fixture-settings').click();
  await p.locator('[data-action="providers"]').waitFor();
  testing=true;reads.length=0;
  await p.locator('[data-action="providers"]').click();
  await p.waitForURL('**/#providers');
  assert.deepEqual(reads.sort(),['/external-runtimes','/provider-connections']);
  await p.locator('[data-action="home"]').click();await p.locator('.home').waitFor();
  // Settings is already known: return with browser history to exercise popstate.
  await p.goBack();await p.waitForURL('**/#providers');
  await p.goBack();await p.locator('[data-action="servers"]').waitFor();
  reads.length=0;
  await p.locator('[data-action="servers"]').click();await p.waitForURL('**/#servers');
  assert.deepEqual(reads,['/mcp-servers']);
  await p.goBack();await p.locator('[data-action="providers"]').waitFor();
  hold=new Promise(r=>{release=r;});
  await p.locator('[data-action="providers"]').click();
  await p.getByRole('status',{name:''}).filter({hasText:'正在打开…'}).waitFor();
  await p.locator('[data-action="home"]').click();await p.locator('.home').waitFor();
  assert.equal(await p.locator('.navigation-status').count(),0);
  release();hold=null;await p.waitForTimeout(100);
  assert.equal(new URL(p.url()).hash,'#home','late response cannot redirect away from home');
  await p.goBack();await p.locator('[data-action="servers"]').waitFor();
  fail=true;await p.locator('[data-action="servers"]').click();
  await p.locator('#notice.visible').waitFor();
  assert.equal(new URL(p.url()).hash,'#settings');
  assert.equal(await p.locator('.navigation-status').count(),0);
  fail=false;await p.locator('[data-action="servers"]').click();await p.waitForURL('**/#servers');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({provider_reads:2,mcp_reads:1,unrelated_reads_not_required:true,slow_navigation_visible:true,home_during_loading:true,late_result_ignored:true,failure_retry:true,browser_errors:0}));
} finally {
  release();await browser.close();server.closeAllConnections();backend.closeAllConnections();
  await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);
}
