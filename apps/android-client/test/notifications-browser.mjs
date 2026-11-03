import {chromium} from '../../../node_modules/playwright-core/index.mjs';
import http from 'node:http';import fs from 'node:fs/promises';import assert from 'node:assert/strict';
const source=await fs.readFile(new URL('../src/notifications.js',import.meta.url));
const server=http.createServer((req,res)=>{if(req.url==='/notifications.js'){res.setHeader('Content-Type','text/javascript');res.end(source);}else {res.setHeader('Content-Type','text/html');res.end('<dialog id="sheet"><h2 id="sheet-title"></h2><div id="sheet-body"></div></dialog>');}});await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch();
try{const page=await browser.newPage({viewport:{width:390,height:844}});await page.goto(`http://127.0.0.1:${server.address().port}`);
 await page.evaluate(async()=>{
  const {notifications}=await import('/notifications.js');window.calls=[];window.messages=[];window.current='same';window.ready=true;window.authenticated=true;
  window.YanlanDiaryLive={nativeContext:()=>({cid:window.current}),nativeOpenNotification:async event=>{if(!window.authenticated)throw Error('locked');window.calls.push(['navigate',event.conversation_id]);}};
  window.YanlanSettings={choice:(parent,label,choices,value)=>{const select=document.createElement('select');select.setAttribute('aria-label',label);choices.forEach(([v,t])=>{const o=document.createElement('option');o.value=v;o.textContent=t;select.append(o)});select.value=value;parent.append(select);return select;}};
  const plugin={pushEvent:async x=>{window.calls.push(['event',x.eventId]);return{event:{source:'wakeup',conversation_id:'same',already_read:window.current==='same'}}},pushConsume:async x=>window.calls.push(['consume',x.eventId]),pushFlush:async()=>{},pushPending:async()=>({}),pushStatus:async()=>({firebaseConfigured:false,enabled:false,permission:false}),pushPermission:async()=>({granted:false}),pushConfigure:async()=>{throw Error('not configured')},pushTest:async()=>window.calls.push(['test'])};
  window.notifications=notifications(plugin,{ready:()=>window.ready,message:(text,action)=>window.messages.push({text,action}),button:(parent,label,run)=>{const b=document.createElement('button');b.textContent=label;b.onclick=run;parent.append(b);}});
  await window.notifications.handle('event1');if(window.messages.length)throw Error('same conversation foreground notification duplicated');
  window.current='other';await window.notifications.handle('event2');if(window.messages.length!==1)throw Error('missing in-app reminder');
  window.authenticated=false;await window.notifications.handle('event3',true);if(window.calls.some(x=>x[0]==='consume'))throw Error('consumed locked notification');
  window.authenticated=true;await window.notifications.handle('event3',true);if(!window.calls.some(x=>x[0]==='navigate')||!window.calls.some(x=>x[0]==='consume'))throw Error('authenticated routing failed');
  window.ready=false;const before=window.calls.length;await window.notifications.handle('event4');if(window.calls.length!==before)throw Error('requested private event while locked');
  await window.notifications.settings();
 });
 assert.equal(await page.locator('#sheet').evaluate(e=>e.open),true);assert.match(await page.locator('#sheet-body').innerText(),/尚未配置 Firebase/);
 await page.locator('input[type=checkbox]').click();await page.waitForTimeout(100);assert.equal(await page.locator('input').isChecked(),false);assert.match(await page.locator('#sheet-body').innerText(),/尚未配置 Firebase/);
 console.log('PASS: native notification UI narrow mobile layout, missing Firebase/denied permission, foreground suppression, authenticated click routing, locked event retention. Mock bridge only; no real push.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
