import {fixture} from './physics-fixture.mjs';
import assert from 'node:assert/strict';
const f=await fixture();
const p=await f.browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce',serviceWorkers:'block'});
p.setDefaultTimeout(20000);
const errors=[],writes=[];
p.on('pageerror',e=>errors.push(e.message));
p.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname)});
p.on('dialog',d=>d.accept());
const el=s=>p.locator(s), tap=s=>el(s).first().tap(), node=id=>tap('#physics-stage [data-node="'+id+'"]');
const chart=name=>el('#physics-stage[data-page="'+name+'"][data-morphing=false]').waitFor();
const home=async()=>{await tap('.chat-header [data-action=home]');await chart('home')};
const cdp=await p.context().newCDPSession(p);
const measure=async step=>{
 await p.waitForTimeout(350);
 await cdp.send('HeapProfiler.collectGarbage');
 const stats=await p.evaluate(()=>({contexts:countActive(),canvases:document.querySelectorAll('canvas').length,nodes:document.querySelectorAll('*').length}));
 console.log(JSON.stringify({step,...stats,heap:(await cdp.send('Runtime.getHeapUsage')).usedSize}));
 return stats.contexts;
};
try{
 f.reset(600);
 await p.addInitScript(()=>{
   localStorage.setItem('yanlan.ui.style.v1','physics');
   const contexts=new Set();
   window.countActive=()=>Array.from(contexts).filter(gl=>!gl.isContextLost()).length;
   const raw=HTMLCanvasElement.prototype.getContext;
   HTMLCanvasElement.prototype.getContext=function(type,...args){
      const gl=raw.call(this,type,...args);
      if(gl && type.startsWith('webgl') && !contexts.has(gl)){
        contexts.add(gl);
        this.addEventListener('webglcontextlost',()=>contexts.delete(gl),{once:true});
      }
      return gl;
   };
 });
 await p.goto(f.url);
 await el('html[data-ui-style=physics]').waitFor();
 await home();
 await node('appearance');await chart('appearance');await node('spark');
 const spark=el('#physics-stage [role=switch]');
 await spark.waitFor();
 const initial=await spark.getAttribute('aria-checked');
 f.mock.configure({mode:'error',scope:'all'});
 const failed=p.waitForResponse(r=>r.status()===500&&r.url().endsWith('/preferences'));
 await spark.tap();await failed;
 await p.waitForFunction(initial=>document.querySelector('#physics-stage [role=switch]').getAttribute('aria-checked')===initial,initial);
 f.mock.configure({mode:'normal'});
 await p.keyboard.press('Escape');await el('#physics-stage[data-card-phase=idle]').waitFor();
 await tap('#physics-stage .physics-heading button');await chart('home');
 await node('chat');await chart('sessions');await node('new-chat');
 await tap('.anchored-body [data-action=start-chat]');
 await el('.composer textarea').waitFor();
 assert.equal(writes.filter(v=>v.endsWith('/conversations')).length,1);
 await home();
 await node('partners');await chart('partners');await node('create-partner');
 const form=el('.anchored-body [data-form=identity]');
 await form.locator('input[name=name]').fill('星光');
 await form.locator('button').last().tap();
 await el('#assistant-space input[name=partner-name]').waitFor();
 assert.equal(await el('#assistant-space input[name=partner-name]').inputValue(),'星光');
 assert.equal(writes.filter(v=>v.endsWith('/agents')).length,1);
 console.log('PASS failed preference rollback, create conversation and partner');
 await p.keyboard.press('Escape');await el('#assistant-space[data-card-phase=idle]').waitFor();
 await tap('#assistant-space .physics-heading button');await chart('home');
 for(let i=0;i<3;i++){
   await node('partners');await chart('partners');await tap('#physics-stage [data-node^="partner-0"]');
   await el('#assistant-space[data-render=live][data-tilt="1.000"]').waitFor();
   assert.equal(await measure('assistant'),1);
   await el('#assistant-space [data-node=memory]').press('Enter');
   await el('#memory-stage[data-render=live][data-mode=flight]:not([data-transition])').waitFor();
   await measure('memory');
   await p.keyboard.press('Escape');await el('#memory-stage').waitFor({state:'detached'});
   await tap('#assistant-space .physics-heading button');await chart('home');
   assert.equal(await measure('exit'),0);
   await node('reading');await el('#physics-study[data-phase=room]').waitFor();
   await measure('room');
   await p.goBack();await el('#physics-study').waitFor({state:'detached'});await chart('home');
   assert.equal(await measure('exit-room'),0);
 }
 assert.deepEqual(errors,[]);
} catch(e){console.log(p.url(),(await el('body').innerText()).slice(0,450),errors,writes);throw e}
finally{await f.close()}
