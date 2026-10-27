// Actual shared provider component and CSS; synthetic subscription data only.
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { makeConnectedServer } from '../../ui/diary/serve.mjs';
const server=makeConnectedServer({backendPort:9});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const browser = await chromium.launch({headless:true,args:['--no-sandbox']});
let checks=0;
try {
 for (const width of [320,390,768]) {
  const page=await browser.newPage({viewport:{width,height:844},reducedMotion:'reduce'});
  await page.route('**/quota-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fonts/400.css"><main class="paper-settings diary-resource-editor" id="root" style="padding:24px 20px;min-height:100vh;background:var(--paper)"></main>'}));
  await page.goto(base+'/quota-fixture');
  await page.addStyleTag({content:await readFile('prototypes/diary-v1/style.css','utf8')});
  await page.addStyleTag({content:await readFile('ui/diary/live.css','utf8')});
  await page.addStyleTag({content:await readFile('ui/diary/settings.css','utf8')});
  await page.addScriptTag({content:await readFile('ui/diary/resources.js','utf8')});
  await page.evaluate(async()=>{
   window.fixtureQuota={supported:true,available:true,stale:false,observedAt:'2026-10-26T12:00:00Z',windows:[{kind:'five_hour',usedPercentage:17,resetsAt:'2026-10-26T15:00:00Z'},{kind:'seven_day',usedPercentage:63,resetsAt:'2026-10-30T15:00:00Z'}]};
   window.fixtureCalls=0;
   await window.YanlanDiaryResources.provider(document.querySelector('#root'),{id:'e:fixture',_raw:{id:'fixture'},models:[]},{
    loadModels:async item=>{item.models=[{name:'Claude Opus 5.5',id:'claude-opus-5-5',status:'未验证'}];},
    api:async path=>{if(path!=='/external-runtimes/fixture/quota')throw Error('unexpected API');window.fixtureCalls++;if(window.fixtureFail)throw Error('fictional');return{quota:window.fixtureQuota};}
   });
  });
  assert.equal(await page.getByRole('progressbar').count(),2);checks++;
  assert.equal(await page.getByRole('progressbar',{name:'周额度已用'}).getAttribute('aria-valuenow'),'63');checks++;
  assert.equal(await page.getByRole('progressbar',{name:'5 小时额度已用'}).getAttribute('aria-valuenow'),'17');checks++;
  assert.equal(await page.getByText('全局共享连接',{exact:false}).count(),0);checks++;
  assert.ok(await page.locator('.quota-row small').first().innerText());checks++;
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));checks++;
  await mkdir('/tmp/yanlan-subscription-quota-screenshots',{recursive:true});
  await page.evaluate(()=>document.fonts.ready);
  await page.screenshot({path:`/tmp/yanlan-subscription-quota-screenshots/quota-${width}.png`});
  await page.evaluate(()=>{window.fixtureQuota.stale=true;});
  await page.getByRole('button',{name:'刷新'}).click();
  await page.getByText('上次记录 · 当前读取失败',{exact:false}).waitFor();checks++;
  await page.evaluate(()=>{window.fixtureQuota={supported:false,reason:'usage_unauthorized'};});
  await page.getByRole('button',{name:'刷新'}).click();
  await page.getByText('额度授权已失效或缺少权限，需要重新授权').waitFor();
  assert.equal(await page.getByRole('progressbar').count(),0);checks++;
  assert.equal(await page.getByText('暂不可用',{exact:true}).count(),2);checks++;
  await page.evaluate(()=>{window.fixtureFail=true;});
  await page.getByRole('button',{name:'刷新'}).click();
  await page.getByText('额度读取失败，可稍后重试').waitFor();checks++;
  assert.equal(await page.getByText('Claude Opus 5.5',{exact:true}).count(),1);checks++;
  await page.close();
 }
 console.log(`PASS subscription quota browser: ${checks} assertions; mobile/tablet, real component, synthetic quota only`);
} finally {await browser.close();await new Promise(r=>server.close(r));}
