import {fixture} from './physics-fixture.mjs';
import assert from 'node:assert/strict';
const f=await fixture();
const size=Number(process.env.W||390);
const p=await f.browser.newPage({viewport:{width:size,height:size===844?390:844},isMobile:true,hasTouch:true,reducedMotion:process.env.MOTION?'no-preference':'reduce',serviceWorkers:'block'});
const errors=[], paths=[];
p.setDefaultTimeout(12000);
const el=s=>p.locator(s), tap=s=>el(s).first().tap(), node=id=>tap('#physics-stage [data-node="'+id+'"]'), snap=async name=>{
 await p.waitForTimeout(200);
 await p.screenshot({path:(process.env.EVIDENCE_DIR||'/tmp/pe')+'/'+size+'-'+name+'.png'});
 console.log(name,paths.splice(0).join(' '));
};
p.on('request',r=>{const u=new URL(r.url());if(/^\/(api|physics)\//.test(u.pathname))paths.push(r.method()+' '+u.pathname.replace(/[-a-f0-9]{36}/g,'ID')+u.search)});
p.on('pageerror',e=>{console.error(e);errors.push(e.message)});
p.on('response',r=>{if(r.status()>=400){console.log(r.status(),r.url());errors.push(r.url())}});
p.on('dialog',d=>d.accept());
const close=async(stage='#physics-stage')=>{await p.keyboard.press('Escape');await el(stage+'[data-card-phase=idle]').waitFor()};
const chart=name=>el('#physics-stage[data-page="'+name+'"][data-morphing=false]').waitFor();
const home=async()=>{await el('#physics-stage .physics-heading button').first().tap();await chart('home')};
const opened=stage=>el(stage+'[data-card-phase=open]').waitFor();
const ass='#assistant-space', mem='#memory-stage';
const entry=id=>el(ass+' [data-node="'+id+'"]').press('Enter');
try{
 f.reset(600);
 if(process.env.STATIC)await p.addInitScript(()=>{const raw=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(k,...args){return k.startsWith('webgl')?null:raw.call(this,k,...args)}});
 await p.goto(f.url);
 await el('#yl-splash').waitFor({state:'detached'});
 await el('.composer textarea').fill('保留草稿');
 assert.equal(await p.evaluate(()=>YanlanDiaryLive.state.drafts[document.querySelector('#messages').dataset.cid]),'保留草稿');
 await tap('.chat-header [data-action=home]');
 await el('[data-shortcut=appearance]').evaluate(b=>b.click());await p.waitForTimeout(700);await el('[data-shortcut=appearance]').evaluate(b=>b.click());
 await el('[data-ui-choice=physics]').waitFor();await snap('paper');
 await tap('[data-ui-choice=physics]');await chart('appearance');await snap('appearance');
 await node('style');await opened('#physics-stage');await snap('style');
 await p.getByRole('radio',{name:'原版手绘'}).tap();
 await el('[data-ui-choice=physics]').waitFor();assert.equal(await el('#physics-stage').count(),0);
 await tap('[data-ui-choice=physics]');await chart('appearance');await home();await snap('home');
 if(process.env.SHORT)process.exitCode=0;
 else{
 await node('settings');await chart('settings');
 for(const id of ['profile','privacy','model-connections','mcp-skill']){
  await node(id);await opened('#physics-stage');
  for(const fold of await el('#physics-stage .anchored-fold>summary').all()){await fold.click();await p.waitForTimeout(260)}
  await snap(id);await close();
 }
 await home();await node('diagnostics');await chart('diagnostics');
 for(const id of ['connection','events','records']){await node(id);await opened('#physics-stage');await snap(id);await close()}
 await home();await node('partners');await chart('partners');await snap('partners');
 await tap('#physics-stage [data-node^="partner-0"]');
 await el(ass+'[data-tilt="1.000"]:is([data-render=live],[data-render=fallback])').waitFor();await snap('assistant');
 for(const id of ['basic','prompt','tools','partner-skills','wakeups','local-tools','history','model']){
  await entry(id);await opened(ass);await p.waitForTimeout(280);await snap(id);
  const body=await el(ass+' .anchored-body').innerText();console.log(body.slice(0,75));
  assert.doesNotMatch(body,/读取失败|尚不可用|undefined|not a function|Cannot read/);
  await close(ass);
 }
 await entry('memory');await el(mem+'[data-mode=flight]:not([data-transition])').waitFor();
 await p.waitForFunction(()=>JSON.parse(document.querySelector('#memory-stage')?.dataset.geometry||'{}').counts?.memory===96);
 await snap('field');
 const sector=async id=>{const b=await el('#memory-'+id+' .memory-sector-icon').boundingBox();await p.touchscreen.tap(b.x+b.width/2,b.y+b.height/2)};
 for(const id of ['recall','diagnostics','review','schedule','runs']){
  await sector('index');await tap('#memory-directory [data-entry="'+id+'"]');await opened(mem);await snap('memory-'+id);
  console.log((await el(mem+' .anchored-body').innerText()).slice(0,80));await close(mem);
 }
 await sector('add');await opened(mem);const card=el(mem+' .anchored-body');
 await card.getByPlaceholder('标题',{exact:true}).fill('白石轨迹');await card.getByPlaceholder('记忆',{exact:true}).fill('月光经过第九座塔。');
 await card.getByRole('button',{name:'保存记忆'}).tap();await el(mem+'[data-card-phase=idle]').waitFor();
 await sector('search');await opened(mem);await el('#memory-query').fill('月光经过');await el('#memory-results button').filter({hasText:'白石轨迹'}).tap();
 await card.getByText('月光经过第九座塔。').waitFor();await snap('memory-created');await close(mem);
 await p.keyboard.press('Escape');await el(mem).waitFor({state:'detached'});
 await el(ass+' .physics-heading button').first().tap();await chart('home');await snap('return');
 await node('reading');await el('#physics-study[data-phase=room]').waitFor();await snap('room');
 const book=el('[data-catalog-id^="00000000"]').first();await book.press('Enter');
 if(!process.env.STATIC){
  await el('#study-stage[data-phase=spread]').waitFor();const pages=JSON.parse(await el('#study-stage').getAttribute('data-pages'));await p.touchscreen.tap(...pages.right[0]);
 }
 await el('#physics-study[data-phase=paper]').waitFor();await snap('reader');
 await p.goBack();await el('#physics-study[data-phase=room]').waitFor();await p.goBack();await el('#physics-study').waitFor({state:'detached'});
 await node('chat');await chart('sessions');await snap('sessions');await tap('#physics-stage [data-node="session-00000000-0000-4000-8000-000000000002"]');
 await el('.composer textarea').waitFor();assert.equal(await el('.composer textarea').inputValue(),'保留草稿');await snap('chat');
 }
 assert.deepEqual(errors,[]);
} catch(e){console.log(p.url(),(await el('body').innerText()).slice(0,450));await snap('fail');throw e}
finally{await f.close()}
