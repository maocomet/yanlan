import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {chromium} from '@playwright/test';
const root='/home/codexdev/workspaces/yanlan-ops-artifacts/memory-acceptance-20261021';
const m=JSON.parse(await readFile(root+'/manifest.json','utf8')),creds=JSON.parse(await readFile(root+'/private/credentials.json','utf8'));
const origin=process.env.ACCEPTANCE_ORIGIN;
if(!/^https:\/\/[a-z-]+\.trycloudflare\.com$/.test(origin??''))throw Error('Acceptance origin required');
const browser=await chromium.launch({headless:true});
const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
const p=await context.newPage(),errors=[],checks=[],snapshots=[];
p.on('pageerror',e=>errors.push(e.message));
p.on('request',r=>{if(r.url().endsWith('/memory-snapshot'))snapshots.push(new URL(r.url()).pathname);});
async function navigate(page,extra={}){await p.evaluate(({page,extra})=>{const state={page,...extra};history.pushState(state,'','#'+page);window.dispatchEvent(new PopStateEvent('popstate',{state}));},{page,extra});await p.waitForTimeout(350);}
try{
 await p.goto(origin,{waitUntil:'domcontentloaded',timeout:45000});
 await p.locator('#live-login [name=username]').fill(creds.username);await p.locator('#live-login [name=password]').fill(creds.password);await p.locator('#live-login button').click();
 await p.waitForFunction(()=>document.body.dataset.auth==='ready');await p.locator('[data-action=home]').first().click();await p.locator('.home').waitFor({timeout:30000});checks.push('Real mobile login and local home UI');
 const selected=await p.locator('[data-shortcut=chat]').getAttribute('aria-current');await p.locator('[data-shortcut=chat]').click();if(selected!=='true'){await p.waitForTimeout(350);await p.locator('[data-shortcut=chat]').click();}
 await p.locator(`[data-action=open-chat][data-id="${m.conversation_id}"]`).click();await p.locator('.message.assistant').nth(1).waitFor();
 assert.equal(snapshots.length,0);checks.push('Home navigation opens actual database chat; no eager memory requests');
 const first=p.locator('.message.assistant').nth(0),second=p.locator('.message.assistant').nth(1);
 await first.locator('[data-action=recall]').click();await first.locator('.recall-content').getByText(/柠檬茶 V1/).first().waitFor();assert.match(await first.locator('.recall-content').innerText(),/蓝色贝壳 V1/);assert.doesNotMatch(await first.locator('.recall-content').innerText(),/薄荷茶 V2|金色贝壳 V2/);checks.push('First reply displays frozen V1 over authenticated HTTPS');
 await p.screenshot({path:root+'/phone-frozen-v1.png'});
 await first.locator('[data-action=thought]').click();assert.equal(await first.locator('[data-action=recall]').getAttribute('aria-expanded'),'false');assert.equal(await first.locator('[data-action=thought]').getAttribute('aria-expanded'),'true');
 await first.locator('[data-action=recall]').click();assert.equal(await first.locator('[data-action=thought]').getAttribute('aria-expanded'),'false');checks.push('Keyboard-capable mutually exclusive real panels');
 await second.locator('[data-action=recall]').click();await second.locator('.recall-content').getByText(/薄荷茶 V2/).first().waitFor();assert.match(await second.locator('.recall-content').innerText(),/金色贝壳 V2/);checks.push('Second reply independently displays frozen V2');
 assert.ok(await p.evaluate(()=>!JSON.stringify({...localStorage,...sessionStorage}).includes('柠檬茶 V1')));checks.push('No private snapshot body in browser persistent storage');
 await p.reload({waitUntil:'domcontentloaded'});await p.locator('.message.assistant').nth(1).waitFor({timeout:30000});await p.locator('.message.assistant').first().locator('[data-action=recall]').click();await p.locator('.message.assistant').first().locator('.recall-content').getByText(/柠檬茶 V1/).first().waitFor();checks.push('Refresh restores Generation association and lazy frozen read');
 await navigate('partner',{pid:m.agent_id});await p.locator('[data-action=memory]').click();await p.locator('[data-action=zone][data-id=stars]').click();await p.locator('.memory-scene').waitFor();
 await p.locator('[data-slot=AI_PROFILE]').click();await p.locator('.memory-text').waitFor();assert.match(await p.locator('.memory-text').innerText(),/薄荷茶 V2/);await p.locator('.memory-card-actions summary').click();await p.locator('[data-history]').click();await p.locator('[data-history-list] details').first().waitFor();await p.locator('[data-history-list] details').first().locator('summary').click();await p.screenshot({path:root+'/phone-history.png'});checks.push('Current card and full retained history load from real backend');
 await p.keyboard.press('Escape');await p.locator('[data-proposals]').click();await p.getByRole('button',{name:'确认这次修改'}).waitFor();await p.screenshot({path:root+'/phone-opinion-confirmation.png'});checks.push('Real pending user opinion shown without auto confirmation');

 const created=await p.evaluate(agent=>window.YanlanDiaryLive.api('/conversations',{method:'POST',body:{agent_id:agent,title:'虚构·自动流式链路检查'}}),m.agent_id);
 await navigate('sessions');await p.locator(`[data-action=open-chat][data-id="${created.conversation.id}"]`).click();
 await p.getByLabel('消息',{exact:true}).fill('测试搜索');await p.locator('[data-action=send]').click();
 const live=p.locator('.message.assistant').last();await live.locator('[data-action=thought][aria-busy=true][aria-expanded=true]').waitFor({timeout:5000});
 assert.equal(await live.locator('[data-action=thought]').getAttribute('aria-expanded'),'true');
 await live.locator('.reasoning-content').getByText(/本地模拟 Provider/).first().waitFor();
 await live.locator('[data-action=recall]').click();await live.locator('.recall-content').getByText(/薄荷茶 V2/).first().waitFor();
 await p.waitForFunction(()=>document.querySelector('.message.assistant:last-child .message-text')?.textContent.includes('没有使用真实 Claude P'));
 assert.equal(await live.locator('[data-action=recall]').getAttribute('aria-expanded'),'true');
 await live.locator('[data-action=thought]').click();assert.match(await live.locator('.reasoning-content').innerText(),/真实 Generation/);
 checks.push('Actual SSE reasoning and text stream; manual recall selection survives later events');
 await p.screenshot({path:root+'/phone-live-stream.png'});
 assert.deepEqual(errors,[]);
 await writeFile(root+'/browser-smoke.json',JSON.stringify({origin,build:m.build,checks,passed:checks.length,browser_errors:errors,fixture_data_only:true},null,2),{mode:0o600});console.log(JSON.stringify({passed:checks.length,checks,browser_errors:errors}));
}catch(error){await p.screenshot({path:root+'/browser-failure.png'});console.error('UI check failed at '+p.url()+'; '+String(error));throw error;}finally{await context.close();await browser.close();}
