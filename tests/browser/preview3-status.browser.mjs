import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from '@playwright/test';
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});let checks=0;
try{for(const width of [320,390,768]){
 const p=await browser.newPage({viewport:{width,height:844},reducedMotion:'reduce'});
 await p.setContent('<button data-cloud-status></button><div id="notice"></div><div id="app"><article data-message="fixture"><p>Fictional visible reply</p></article><button data-action="open-chat" data-id="conversation">conversation</button></div>');
 await p.addStyleTag({content:await readFile('prototypes/diary-v1/style.css','utf8')});await p.addStyleTag({content:await readFile('ui/diary/live.css','utf8')});
 await p.addScriptTag({content:await readFile('ui/diary/status.js','utf8')});
 await p.evaluate(()=>{window.YanlanStatus.paint();window.YanlanStatus.notice('本地资料已锁定',{label:'解锁',run:()=>window.__unlock=true},{persistent:true});});
 assert.match(await p.locator('[data-cloud-status]').getAttribute('aria-label'),/离线/);checks++;
 await p.evaluate(()=>window.YanlanStatus.notice('普通错误不能覆盖解锁入口'));
 await p.getByRole('button',{name:'解锁',exact:true}).click();assert.equal(await p.evaluate(()=>window.__unlock),true);checks++;
 const box=await p.locator('#notice').boundingBox();assert.ok(box.y>80&&box.y<140&&box.x>=0&&box.x+box.width<=width);checks++;
 await p.evaluate(()=>{window.YanlanStatus.set('connected');window.YanlanStatus.dismiss();});assert.equal(await p.locator('[data-cloud-status]').getAttribute('aria-label'),'云端已连接');checks++;
 await p.evaluate(()=>{const d=document.createElement('dialog');d.id='fixture-dialog';document.body.append(d);d.showModal();window.YanlanStatus.notice('弹层内的真实错误',{label:'继续',run:()=>window.__modalAction=true});});await p.getByRole('button',{name:'继续',exact:true}).click();assert.equal(await p.evaluate(()=>window.__modalAction),true);checks++;assert.equal(await p.locator('#notice').evaluate(n=>n.parentElement.id),'fixture-dialog');checks++;await p.evaluate(()=>{document.getElementById('fixture-dialog').close();window.YanlanStatus.dismiss();});
 await p.evaluate(()=>window.dispatchEvent(new Event('offline')));assert.notEqual(await p.locator('[data-cloud-status]').getAttribute('aria-label'),'云端已连接');checks++;
 await p.evaluate(()=>window.dispatchEvent(new Event('online')));assert.equal(await p.locator('[data-cloud-status]').getAttribute('aria-label'),'正在核对云端连接');checks++;
 await p.evaluate(()=>{window.__writes=[];window.__epoch=1;window.__route={page:'chat',cid:'conversation'};window.YanlanDiaryLive={accountEpoch:()=>window.__epoch,notificationPreference:()=>true,isAuthenticated:()=>true,flowRunning:()=>false,state:{conversations:[{id:'conversation',messages:[{id:'fixture',role:'assistant',seq:2}]}]},api:async(path,o)=>{if(o){window.__writes.push(o.body.seq);return{read_seq:o.body.seq};}return{conversations:[{conversation_id:'conversation',agent_id:'agent',unread:1,last_message_seq:2,latest_at:new Date().toISOString()}]};},refreshVisibleChat:async()=>{},nativeOpenNotification:async()=>{}};});
 await p.addScriptTag({content:await readFile('ui/diary/new-messages.js','utf8')});await p.evaluate(()=>window.YanlanNewMessages.rendered(window.__route));
 await p.waitForFunction(()=>window.__writes.length===1);assert.equal(await p.evaluate(()=>window.YanlanNewMessages.isRead('conversation',2)),true);checks++;
 await p.evaluate(()=>window.YanlanNewMessages.poll());assert.equal(await p.locator('.unread-badge').innerText(),'1');checks++;
 await p.evaluate(()=>{window.YanlanNewMessages.reset();window.YanlanStatus.set('offline');});assert.equal(await p.evaluate(()=>window.YanlanNewMessages.isRead('conversation',2)),false);checks++;
 assert.equal(await p.evaluate(()=>window.YanlanNewMessages.shouldRemind('another',4)),true);checks++;assert.equal(await p.evaluate(()=>window.YanlanNewMessages.shouldRemind('another',4)),false);checks++;
 await p.close();
}console.log('PASS Preview3 shared notice/status/visible-read browser checks:',checks);}finally{await browser.close();}
