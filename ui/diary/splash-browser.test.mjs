import http from 'node:http';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { makeConnectedServer } from './serve.mjs';

const doc = await readFile(new URL('../../docs/yanlan-splash-for-codex.md', import.meta.url), 'utf8');
const block = language => doc.match(new RegExp('```' + language + '\\n([\\s\\S]*?)\\n```'))[1];
const suppliedCSS = block('css').replace('--paper:#f5f4f0','--paper:#f5f5f2').replace('z-index:600','z-index:1200');
assert.ok((await readFile(new URL('./splash.css',import.meta.url),'utf8')).startsWith(suppliedCSS));
// SVG and original keyframes stay unchanged; readiness now owns the overlay lifetime.
assert.equal((await readFile(new URL('./splash.html',import.meta.url),'utf8')).match(/<svg[\s\S]*?<\/svg>/)[0],block('html').match(/<svg[\s\S]*?<\/svg>/)[0]);

let mode = 'ready', release;
let gate = Promise.resolve();
const backend = http.createServer(async (req,res) => {
  if (req.url.split('?')[0] === '/api/v1/agents') {
    await gate;
    if (mode === 'failed') {
      res.writeHead(500,{'content-type':'application/json'});
      return res.end('{"error":{"code":"internal_error","user_message":"fictional startup failure"}}');
    }
  }
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({authenticated:true,agents:[],provider_connections:[],external_runtimes:[],mcp_servers:[],avatar_assets:[],avatar:null,preferences:null,conversations:[]}));
});
await new Promise(resolve => backend.listen(0,'127.0.0.1',resolve));
const server = makeConnectedServer({backendPort:backend.address().port});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const base = 'http://127.0.0.1:'+server.address().port;
const browser = await chromium.launch({headless:true});
const checks=[];
const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS',name);};
const screenshotDir = process.env.SPLASH_SCREENSHOTS || '/tmp/yanlan-paper-splash';
await mkdir(screenshotDir,{recursive:true});
try {
  gate = new Promise(resolve => { release=resolve; });
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('#yl-splash [data-boot-status]')?.textContent.includes('读取伙伴'));
  check('animation is at the start of the connected body',await page.locator('body > :first-child').getAttribute('id')==='yl-splash');
  check('loading never shows retry or the old title',await page.locator('[data-boot-retry]').count()===0 && !(await page.locator('#app').innerText()).includes('小屋的灯还亮着'));
  check('splash paper matches the home paper token',await page.evaluate(()=>getComputedStyle(document.getElementById('yl-splash')).backgroundColor==='rgb(245, 245, 242)'));
  check('status is small and below the scene',await page.evaluate(()=>{const scene=document.querySelector('.yl-scene').getBoundingClientRect(),status=document.querySelector('#yl-splash [data-boot-status]'),box=status.getBoundingClientRect();return box.top>=scene.bottom&&parseFloat(getComputedStyle(status).fontSize)===12;}));
  await page.waitForTimeout(3000);
  check('slow resources retain the real loading overlay and infinite chime',await page.locator('#yl-splash').isVisible() && await page.locator('#app').evaluate(el=>el.inert) && await page.locator('.yl-chime').evaluate(el=>getComputedStyle(el).animationIterationCount.includes('infinite')));
  await page.locator('#yl-splash').click();check('click cannot bypass pending application loading',await page.locator('#yl-splash').isVisible());
  release();await page.locator('.home').waitFor();await page.locator('#yl-splash').waitFor({state:'detached'});
  check('finished splash restores interaction',await page.locator('#app').evaluate(el=>!el.inert));
  await page.reload({waitUntil:'domcontentloaded'});await page.locator('.home').waitFor();
  await page.locator('#yl-splash').waitFor({state:'detached'});check('same tab reload settles without stale loading',await page.locator('.home').count()===1&&await page.locator('[data-boot-retry]').count()===0);
  for(const width of [320,390,768,1280]){
    await page.setViewportSize({width,height:844});
    await page.evaluate(()=>sessionStorage.removeItem('yl-splash'));await page.reload({waitUntil:'domcontentloaded'});
    check('scene fits viewport '+width,await page.locator('#yl-splash .yl-scene').evaluate(el=>{const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;}));
    await page.waitForFunction(()=>document.querySelector('#yl-splash')?.getAttribute('aria-busy')==='false');
    await page.locator('#yl-splash').click({position:{x:15,y:15}});
    if (width === 320) check('fade immediately releases the underlying page',await page.locator('#app').evaluate(el=>!el.inert));
    await page.locator('#yl-splash').waitFor({state:'detached'});
    await page.locator('.home').waitFor();
  }
  check('click anywhere skips without blocking the home',await page.locator('#app').evaluate(el=>!el.inert));
  await page.evaluate(()=>sessionStorage.removeItem('yl-splash'));await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('#yl-splash')?.getAttribute('aria-busy')==='false');await page.locator('#yl-splash').focus();await page.keyboard.press('Enter');
  await page.locator('#yl-splash').waitFor({state:'detached'});
  check('keyboard can skip',await page.locator('#app').evaluate(el=>!el.inert));
  await context.close();

  gate=new Promise(resolve=>{release=resolve;});
  const reduced=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
  const rp=await reduced.newPage();await rp.goto(base,{waitUntil:'domcontentloaded'});
  check('reduced motion uses the supplied static drawing',await rp.locator('.yl-cat').evaluate(el=>getComputedStyle(el).animationName==='none'&&getComputedStyle(el).transform==='none'));
  check('reduced motion still waits for real data',await rp.locator('#yl-splash').isVisible());release();
  await rp.locator('#yl-splash').waitFor({state:'detached',timeout:2500});
  check('reduced motion exits without waiting the normal timeline',await rp.locator('#app').evaluate(el=>!el.inert));
  await reduced.close();

  mode='failed';const failure=await browser.newContext({viewport:{width:390,height:844}});
  const fp=await failure.newPage();await fp.goto(base,{waitUntil:'domcontentloaded'});
  await fp.locator('[data-boot-retry]').waitFor();await fp.locator('#yl-splash').waitFor({state:'detached'});
  check('actual bootstrap failure shows a single reload action',await fp.locator('[data-boot-retry]').count()===1);
  await fp.screenshot({path:screenshotDir+'/mobile-failure.png'});
  mode='ready';await fp.locator('[data-boot-retry]').click();await fp.locator('.home').waitFor();await fp.locator('#yl-splash').waitFor({state:'detached'});
  check('reload recovers without replay or stale retry',await fp.locator('[data-boot-retry]').count()===0&&await fp.locator('#yl-splash').count()===0);
  await failure.close();
  for (const resource of ['app.js','live.js']) {
    const broken=await browser.newContext({viewport:{width:390,height:844}});const bp=await broken.newPage();
    await bp.route('**/'+resource+'?rev=*',route=>route.abort('failed'));
    await bp.goto(base,{waitUntil:'domcontentloaded'});await bp.locator('[data-boot-retry]').waitFor();
    check('critical '+resource+' load failure offers retry without falling into a static demo',await bp.locator('.home').count()===0);
    await broken.close();
  }
  for (const resource of ['splash.js','splash.css']) {
    const optional=await browser.newContext({viewport:{width:390,height:844}});const op=await optional.newPage();
    await op.route('**/'+resource+'?rev=*',route=>route.abort('failed'));
    await op.goto(base,{waitUntil:'domcontentloaded'});await op.locator('.home').waitFor();
    check('optional '+resource+' failure cannot trap the application',await op.locator('#yl-splash').count()===0);
    await optional.close();
  }
  check('normal boot has no JavaScript errors',errors.length===0);
  // Freeze only the test clock/CSS time for reproducible captures; production
  // still uses the unchanged 2500/700ms timer and the supplied keyframes.
  gate = new Promise(resolve => { release=resolve; });
  for (const reducedMotion of ['no-preference','reduce']) {
    const shot=await browser.newContext({viewport:{width:390,height:844},reducedMotion});
    const sp=await shot.newPage();
    await sp.clock.install();await sp.clock.pauseAt(new Date(Date.now()+1000));
    await sp.goto(base,{waitUntil:'domcontentloaded'});
    await sp.waitForFunction(()=>document.querySelector('#yl-splash [data-boot-status]')?.textContent.includes('读取伙伴'));
    await sp.evaluate(async()=>{
      await document.fonts.ready;
      for(const animation of document.getAnimations()) {
        if(animation.effect?.target?.closest?.('#yl-splash')) {animation.pause();animation.currentTime=1800;}
      }
    });
    await sp.screenshot({path:screenshotDir+(reducedMotion==='reduce'?'/mobile-reduced-motion.png':'/mobile-animation.png')});
    await shot.close();
  }
  release();
  console.log(JSON.stringify({passed:checks.length,checks,errors},null,2));
} finally {
  release?.();await browser.close();
  server.closeAllConnections();backend.closeAllConnections();
  await Promise.all([new Promise(resolve=>server.close(resolve)),new Promise(resolve=>backend.close(resolve))]);
}
