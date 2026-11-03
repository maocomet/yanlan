// Focused mobile regression: actual memory-card and star-save scripts, no model calls.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {chromium} from '@playwright/test';
const files=new Map([['/scene.js','ui/memory-scene.js'],['/save.js','ui/star-save.js'],['/memory.css','ui/diary/memory.css'],['/layout.js','ui/memory-layout.js']]);
const server=http.createServer(async(req,res)=>{
 if(files.has(req.url)){res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8');res.end(await readFile(files.get(req.url)));return;}
 res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/memory.css"><script src="/save.js"></script><script src="/layout.js"></script><script src="/scene.js" defer></script>');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{
  const revisions=[1,2,3].map(n=>({id:'revision-'+n,old_content:'old '+n,new_content:'new '+n,reason:'',created_at:'2026-10-28T01:00:00Z'}));
  const memories=['AI_PROFILE','USER_PROFILE','ANNIVERSARIES','INTIMACY'].map(section=>({id:section,agent_id:'fixture',section,type:'NORMAL',title:section,content:'first\nremove this\nlast',version:1,fixed_slot:section==='INTIMACY'?null:section,keywords:section==='INTIMACY'?['__yanlan_intimacy_preferences']:[],read_policy:'ALWAYS',appends:[],revisions}));
  memories.push({id:'ordinary',agent_id:'fixture',section:'AGREEMENTS',type:'NORMAL',title:'fictional agreement',content:'fixture',version:1,fixed_slot:null,keywords:[],read_policy:'ALWAYS',appends:[],revisions});
  window.fixtureWrites=[];
  window.YanlanV03Host={api:async(path,options={})=>{
   if(path.endsWith('/memory-relations'))return {relations:[]};
   if(path.endsWith('/settings'))return {settings:{memory:'managed',tools:{}}};
   if(path.includes('/memories?'))return {memories};
   if(path.endsWith('/anchors'))return {memories:memories.slice(0,4)};
   if(options.method==='POST'){
    window.fixtureWrites.push({path,body:options.body});
    if(!path.endsWith('/update'))throw Error('unexpected write');
    const m=memories.find(m=>m.id===options.body.id);if(m.version!==options.body.expected_version)throw Error('stale version');
    m.content=options.body.content;m.version++;return {memory:m};
   }
   return {memory:memories.find(m=>m.id===decodeURIComponent(path.split('/').at(-1)))};
  }};
 });
 await page.goto('http://127.0.0.1:'+server.address().port);
 await page.evaluate(()=>window.YanlanMemoryScene.open('fixture'));
 for(const [slot,id] of [['AI_PROFILE','AI_PROFILE'],['USER_PROFILE','USER_PROFILE'],['ANNIVERSARIES','ANNIVERSARIES'],['INTIMACY_PROFILE','INTIMACY']]){
  await page.locator('[data-slot="'+slot+'"]').click();await page.locator('.memory-text').waitFor();
  assert.equal(await page.locator('[data-append]').count(),0);
  assert.equal(await page.locator('.memory-revision').count(),3);
  assert.match(await page.locator('.memory-revision summary').first().innerText(),/正文修订/);
  await page.locator('.memory-text').press('Enter');
  await page.getByRole('textbox',{name:'记忆内容'}).fill('first\ninserted middle\nlast\nending');
  await page.getByRole('slider').press('End');await page.getByRole('slider').press('Enter');
  await page.waitForFunction(()=>document.querySelector('.memory-text')?.textContent==='first\ninserted middle\nlast\nending');
  const write=await page.evaluate(()=>window.fixtureWrites.at(-1));assert.equal(write.body.id,id);assert.equal(write.body.expected_version,1);assert.ok(write.path.endsWith('/update'));
  await page.keyboard.press('Escape');
 }
 await page.getByRole('button',{name:'fictional agreement'}).click();
 await page.locator('.memory-card-actions summary').filter({hasText:'记录与历史'}).click();assert.equal(await page.locator('[data-append]').count(),1);
 assert.deepEqual(errors,[]);
 console.log('PASS mobile: all four fixed cards edit original text, CAS version retained, no append entry, three body-revision labels, ordinary append preserved');
}finally{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
