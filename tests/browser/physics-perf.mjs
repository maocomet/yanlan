import {fixture} from './physics-fixture.mjs';
import assert from 'node:assert/strict';
const f=await fixture();
try {
for(const n of (process.env.SIZES || '6,600,5000').split(',').map(Number)){
 const p=await f.browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce',serviceWorkers:'block'});
 p.setDefaultTimeout(6000);
 const errors=[];p.on('pageerror',e=>errors.push(e.message));p.on('response',r=>{if(r.status()>=400)console.error(r.status(),r.url())});
 await p.addInitScript(mode=>{
  if(mode==='physics')localStorage.setItem('yanlan.ui.style.v1','physics');
  window.logs=[];window.tasks=[];
  new PerformanceObserver(r=>tasks.push(...r.getEntries().map(e=>Math.round(e.duration)))).observe({type:'longtask'});
  const start=performance.now.bind(performance);
  document.addEventListener('click',e=>{if(e.target.closest('.composer .send')) window.sendTime=start()},true);
  const raw=fetch;
  window.fetch=async(...a)=>{
   let path=new URL(a[0].url||a[0],location.href).pathname+new URL(a[0].url||a[0],location.href).search;
   const row={path,method:a[1]?.method||'GET',time:start()};logs.push(row);
   try{const r=await raw(...a);row.status=r.status;row.ms=start()-row.time;
    if(path.endsWith('/stream')){void (async()=>{for await(const b of r.clone().body){if(new TextDecoder().decode(b).includes('text.delta')){window.delta??=start();break}}})()}
    else void r.clone().arrayBuffer().then(b=>row.bytes=b.byteLength).catch(()=>{});
    return r;
   }catch(e){row.error=e.name;throw e}
  };
  new MutationObserver(()=>{if(!window.dom&&document.querySelector('.composer textarea'))window.dom=start()}).observe(document,{childList:true,subtree:true});
 },process.argv[2]);
 for(let i=0;i<Number(process.env.RUNS||6);i++){
  f.reset(n);
  await p.goto(f.url);
  await p.locator('.composer textarea').waitFor();await p.locator('#yl-splash').waitFor({state:'detached'});
  if(process.argv[2]==='return')await p.evaluate(async()=>{await YanlanTheme.select('physics');await YanlanTheme.select('paper')});
  assert.equal(await p.locator('#messages .message').count(),Math.min(n,50));
  if(n>50){
   await p.evaluate(()=>{window.anchor=document.querySelector('#messages .message');window.pos=anchor.getBoundingClientRect().top;window.older=performance.now();document.querySelector('.load-older-trigger').click()});
   await p.waitForFunction(()=>document.querySelectorAll('#messages .message').length===100);
   await p.evaluate(()=>{window.pageMs=performance.now()-older;window.shift=anchor.getBoundingClientRect().top-pos});
  }
  await p.locator('.composer textarea').fill('测试');
  await p.evaluate(()=>new Promise(resolve=>{const t=performance.now();document.querySelector('.composer textarea').dispatchEvent(new Event('input',{bubbles:true}));requestAnimationFrame(()=>{window.inputMs=performance.now()-t;resolve()})}));
  await p.locator('.composer .send').click();
  await p.getByText('你想先从哪里说起？',{exact:true}).waitFor();
  const result=await p.evaluate(()=>({dom,fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime,pageMs:window.pageMs,shift:window.shift,inputMs,post:logs.find(l=>l.method==='POST'&&l.path.endsWith('/messages')).time-sendTime,token:delta-sendTime,tasks,heap:performance.memory.usedJSHeapSize,nodes:document.querySelectorAll('*').length,logs,assets:performance.getEntriesByType('resource').filter(r=>r.name.includes('/physics')).map(r=>[new URL(r.name).pathname,r.transferSize])}));
  assert.equal(result.logs.filter(l=>l.path.endsWith('/stream')).length,1);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({n,i,...result}));
 }
 await p.close()
}
}finally{await f.close()}
