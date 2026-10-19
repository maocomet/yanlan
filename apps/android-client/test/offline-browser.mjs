import {chromium} from '../../../node_modules/playwright-core/index.mjs';
import http from 'node:http';import fs from 'node:fs/promises';import path from 'node:path';import assert from 'node:assert/strict';
const www=path.resolve('apps/android-client/www');const server=http.createServer(async(req,res)=>{try{const p=new URL(req.url,'http://localhost').pathname;const file=path.join(www,p==='/'?'index.html':p);if(!file.startsWith(www+'/'))throw Error();const data=await fs.readFile(file);res.setHeader('Content-Type',p.endsWith('.js')?'text/javascript':p.endsWith('.css')?'text/css':p.endsWith('.svg')?'image/svg+xml':p.endsWith('.woff2')?'font/woff2':'text/html');res.end(data);}catch{res.statusCode=404;res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:390,height:844}});const errors=[];page.on('pageerror',e=>errors.push(e.message));let remote=0;
 await page.route('**/*',r=>{if(!r.request().url().startsWith(origin)){remote++;return r.abort();}return r.continue();});
 await page.addInitScript(()=>{
  window.androidBridge={};window.__requests=[];window.__records={'ui.snapshot':JSON.stringify({version:1,last:'fiction-c',partners:[{id:'fiction-p',name:'虚构伙伴',emoji:'☾',model:'离线测试模型',about:'',tools:{},servers:{}}],conversations:[{id:'fiction-c',partner:'fiction-p',title:'虚构离线会话',messages:[],archived:false}],providers:[],servers:[],avatars:[],memories:[],people:[],drafts:{'fiction-c':'虚构未发送草稿'},profile:{name:'虚构猫猫'},reduced:true})};
  const methods=['unlock','read','write','request','commitSync','storageInfo','cancel'];
  window.__records['chat:fiction-c']=JSON.stringify([{id:'fiction-m',role:'assistant',text:'虚构已缓存回复',thought:'公开摘要示例'}]);
  window.Capacitor={PluginHeaders:[{name:'YanlanNative',methods:[...methods.map(name=>({name,rtype:'promise'})),{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'}]}],nativeCallback:()=> 'listener',nativePromise:async(_plugin,m,o)=>{if(m==='read')return {value:window.__records[o.key]};if(m==='write'){window.__records[o.key]=o.value;return {}};if(m==='request'){window.__requests.push(o);throw new Error('offline synthetic network');}return {};}};
 });
 await page.goto(origin);try{await page.waitForSelector('.chat-layout',{timeout:8000});}catch(e){console.log('UI',await page.locator('body').innerText(),'ERRORS',errors);throw e;}await page.waitForTimeout(500);
 assert.ok((await page.locator('#app').innerText()).includes('虚构已缓存回复'));await page.locator('[data-action="home"]').click();await page.locator('.home').waitFor();assert.ok((await page.locator('#app').innerText()).includes('虚构猫猫'));assert.equal(remote,0);assert.ok(await page.evaluate(()=>window.YanlanDiaryLive.state.drafts['fiction-c']==='虚构未发送草稿'));
 await page.evaluate(()=>window.YanlanDiaryLive.beforeNavigate('partners',{}));
 assert.ok((await page.evaluate(()=>window.__requests)).every(r=>r.method==='GET'));
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('PASS: local UI cold launch with offline native mock; cached conversation/partner/draft; no remote assets, writes or model calls; no browser errors.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
