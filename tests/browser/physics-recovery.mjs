import { fixture } from './physics-fixture.mjs';
import assert from 'node:assert/strict';
const f = await fixture();
const errors = [];
const key = 'yanlan.ui.style.v1';
const pages = async (size = 390) => {
  const page = await f.browser.newPage({viewport:{width:size,height:844},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(10000);
  return page;
};
const chat = async page => {
  await page.goto(f.url);
  await page.locator('.composer textarea').waitFor();
  await page.locator('#yl-splash').waitFor({state:'detached'});
};
const style=async(page,style)=>page.evaluate(style=>YanlanTheme.select(style),style);
try {
  f.reset(600);
  const p=await pages();
  const requests=[];
  p.on('request',r=>requests.push([r.method(),new URL(r.url()).pathname]));
  await chat(p);
  await p.evaluate(async()=>{await navigator.serviceWorker.ready});
  assert.equal(requests.filter(([,path])=>path.startsWith('/physics/')).length,0);
  await p.locator('.composer textarea').fill('多行草稿\n测试');
  await p.evaluate(()=>{window.saved=document.querySelector('#messages');saved.scrollTop=150;window.topBefore=saved.scrollTop});
  await p.evaluate(async()=>{
    await Promise.all(['physics','paper','physics','paper','physics'].map(mode=>YanlanTheme.select(mode)));
  });
  assert.equal(await p.locator('#physics-stage').count(),1);
  assert.equal(await p.evaluate(()=>saved===document.querySelector('#messages') && Math.abs(saved.scrollTop-topBefore)<=1),true);
  assert.equal(await p.locator('.composer textarea').inputValue(),'多行草稿\n测试');
  assert(!requests.some(([,path])=>/\/physics\/.*(renderer|study-room|field)|\/memories|\/reading\/library/.test(path)));
  await p.reload();
  await p.locator('html[data-ui-style=physics]').waitFor();
  assert.equal(await p.locator('.composer textarea').inputValue(),'多行草稿\n测试');
  await p.setViewportSize({width:390,height:520});
  await p.locator('.composer textarea').focus();
  await p.waitForFunction(()=>document.querySelector('.composer .send')?.getBoundingClientRect().bottom<=520);
  f.mock.configure({mode:'streaming',scope:'chat'});
  const connected=p.waitForRequest(r=>r.url().endsWith('/stream'));
  await p.locator('.composer .send').tap();await connected;
  await style(p,'paper');await style(p,'physics');
  await p.getByText('你想先从哪里说起？',{exact:true}).waitFor();
  for(const end of ['/messages','/generations','/stream'])assert.equal(requests.filter(([method,path])=>path.endsWith(end)&&method===(end==='/stream'?'GET':'POST')).length,1);
  f.mock.configure({mode:'normal'});
  await p.context().setOffline(true);
  await p.reload();await p.locator('#offline-diagnostics').waitFor();
  assert.equal(await p.evaluate(key=>localStorage.getItem(key),key),'physics');
  const cached=await p.evaluate(async()=>{const paths=[];for(const k of await caches.keys())for(const r of await (await caches.open(k)).keys())paths.push(new URL(r.url).pathname);return paths});
  assert.deepEqual(cached.sort(),['/diagnostics-offline','/diagnostics-offline.js','/diagnostics.css','/diagnostics.js'].sort());
  await p.context().setOffline(false);
  await chat(p);await p.locator('html[data-ui-style=physics]').waitFor();
  await p.goto(f.url+'/?style=paper');await p.locator('.composer textarea').waitFor();
  assert.equal(await p.evaluate(key=>localStorage.getItem(key),key),null);
  await p.close();
  console.log('PASS chat node/scroll/draft, fast switch, keyboard, single stream, SW offline, reconnect, recovery URL');
  for(const fail of ['physics.js','physics.css','render','storage','unknown']){
    const q=await pages();
    await q.addInitScript(({key,fail})=>{
      localStorage.setItem(key,fail==='unknown'?'other':'physics');
      if(fail==='storage'){
        for(const name of ['getItem','setItem']){const raw=Storage.prototype[name];Storage.prototype[name]=function(k,...args){if(k===key)throw Error('blocked');return raw.call(this,k,...args)}}
      }
    },{key,fail});
    if(fail.startsWith('physics'))await q.route('**/'+fail,r=>r.abort());
    if(fail==='render')await q.route('**/physics.js',r=>r.fulfill({contentType:'application/javascript',body:'export function mount(){throw Error("fixture")}'}));
    await chat(q);
    if(fail==='storage'){await style(q,'physics');await q.locator('html[data-ui-style=physics]').waitFor();await style(q,'paper')}
    else if(fail!=='unknown')await q.locator('#theme-recovery').waitFor();
    assert.equal(await q.locator('#physics-stage').count(),0);
    await q.close();
    console.log('PASS fallback',fail);
  }
  assert.deepEqual(errors,[]);
} finally {await f.close()}
