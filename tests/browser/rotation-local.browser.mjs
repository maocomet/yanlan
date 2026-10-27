// Real Chromium and production UI assets; isolated mock API, no database or model calls.
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
const browser=await chromium.launch({headless:true});
try{
 for(const width of [320,390,768]){
  const page=await browser.newPage({viewport:{width,height:800}});
  await page.setContent('<main class="page"><form class="form permission-list"><div class="permission-row"><button class="resource-name">已有工具</button></div></form></main>');
  for(const path of ['prototypes/diary-v1/style.css','ui/diary/rotation.css'])await page.addStyleTag({path});
  for(const path of ['prototypes/diary-v1/pencil-switch.js','ui/diary/settings.js','ui/diary/rotation.js'])await page.addScriptTag({path});
  await page.evaluate(async()=>{
   window.fixture={enabled:false,revision:1,navigations:[],writes:0,delegatedChanges:0,fail:false};
   document.addEventListener('change',()=>window.fixture.delegatedChanges++);
   await window.YanlanRotation.local(document.querySelector('main'),'fictional-agent',{
    api:async(path,options)=>{const f=window.fixture;if(options){f.writes++;if(f.fail)throw Error('虚构保存失败');if(options.body.expected_binding_revision!==f.revision)throw Error('stale revision');f.enabled=options.body.auto_enabled;f.revision++;}return{config:{auto_enabled:f.enabled,binding_revision:f.revision}};},
    ui:{go:(...args)=>window.fixture.navigations.push(args)}
   });
  });
  const name=page.getByRole('button',{name:'上下文轮换',exact:true}),toggle=page.getByRole('switch',{name:'自动上下文轮换'});
  assert.equal(await page.locator('.permission-list .permission-row.rotation-task-row').count(),1);
  assert.equal((await page.locator('.rotation-task-row').innerText()).includes('›'),false);
  await toggle.click();await page.waitForFunction(()=>!document.querySelector('.rotation-task-row input').disabled);
  assert.equal(await toggle.isChecked(),true);assert.equal(await page.evaluate(()=>window.fixture.delegatedChanges),0);assert.equal(await page.evaluate(()=>window.fixture.navigations.length),0);
  await toggle.focus();await page.keyboard.press('Space');await page.waitForFunction(()=>!document.querySelector('.rotation-task-row input').disabled);
  assert.equal(await toggle.isChecked(),false);
  await page.evaluate(()=>window.fixture.fail=true);await toggle.click();await page.getByRole('status').getByText('虚构保存失败').waitFor();assert.equal(await toggle.isChecked(),false);
  const b=await name.boundingBox();await page.mouse.click(b.x+b.width-6,b.y+b.height/2);
  assert.deepEqual(await page.evaluate(()=>window.fixture.navigations),[['rotation-detail',{pid:'fictional-agent'}]]);
  await name.focus();await page.keyboard.press('Enter');assert.equal(await page.evaluate(()=>window.fixture.navigations.length),2);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.close();console.log('PASS local rotation row '+width+'px: layout, switch, keyboard, navigation, save rollback');
 }
}finally{await browser.close();}
