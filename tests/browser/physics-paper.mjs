// Exercise the real navigation guards and renderer directly, without carousel timing.
import {fixture} from './physics-fixture.mjs';
import assert from 'node:assert/strict';
const f=await fixture();
const p=await f.browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce',serviceWorkers:'block'});
const errors=[],requests=[];
p.on('pageerror',e=>errors.push(e.message));
p.on('request',r=>{
 const u=new URL(r.url());
 if(u.pathname.startsWith('/api/'))requests.push(r.method()+' '+u.pathname.replace(/[-a-f0-9]{36}/g,'ID')+u.search);
});
try{
 f.reset(600);
 await p.route('**/app.js?*',async r=>{
   const response=await r.fetch();
   const body=(await response.text()).replace('  markOpened();\n  render();','  window.testGo=go;\n  markOpened();\n  render();');
   await r.fulfill({response,body});
 });
 await p.goto(f.url);
 await p.locator('.composer textarea').waitFor();
 for(const page of ['boot','home','appearance','settings','account','storage','providers','function-models','servers','skills','diagnostics','partners','partner','basic','prompt','tools','partner-skills','wakeups','local-tools','history','model','memory','memory-retrieval','reading','sessions','chat']){
  if(page!=='boot')await p.evaluate(page=>window.testGo(page,{pid:'00000000-0000-4000-8000-000000000001',cid:'00000000-0000-4000-8000-000000000002'}),page);
  await p.waitForTimeout(420);
  console.log(page,requests.splice(0).join(' '));
 }
 assert.deepEqual(errors,[]);
} finally{await f.close()}
