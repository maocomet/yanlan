import {chromium} from '../../../node_modules/playwright-core/index.mjs';
import http from 'node:http';import fs from 'node:fs/promises';import path from 'node:path';import assert from 'node:assert/strict';
const www=path.resolve(process.env.ANDROID_TEST_WWW||'apps/android-client/www');const server=http.createServer(async(req,res)=>{try{const p=new URL(req.url,'http://localhost').pathname;const file=path.join(www,p==='/'?'index.html':p);if(!file.startsWith(www+'/'))throw Error();const data=await fs.readFile(file);res.setHeader('Content-Type',p.endsWith('.js')?'text/javascript':p.endsWith('.css')?'text/css':p.endsWith('.svg')?'image/svg+xml':p.endsWith('.woff2')?'font/woff2':'text/html');res.end(data);}catch{res.statusCode=404;res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({viewport:{width:390,height:844}});const errors=[];page.on('pageerror',e=>errors.push(e.message));let remote=0;
 await page.route('**/*',r=>{if(!r.request().url().startsWith(origin)){remote++;return r.abort();}return r.continue();});
 await page.addInitScript(()=>{
  window.androidBridge={};window.__requests=[];window.__records={'ui.snapshot':JSON.stringify({version:1,last:'fiction-c',partners:[{id:'fiction-p',name:'虚构伙伴',emoji:'☾',model:'离线测试模型',about:'',tools:{},servers:{}}],conversations:[{id:'fiction-c',partner:'fiction-p',title:'虚构离线会话',messages:[],archived:false}],providers:[],servers:[],avatars:[],memories:[],people:[],drafts:{'fiction-c':'虚构未发送草稿'},profile:{name:'虚构猫猫'},reduced:true})};
  const methods=['unlock','read','write','request','commitSync','storageInfo','localFiles','pendingOperations','cancel','stream','importFile','upload'];
  window.__records['chat:fiction-c']=JSON.stringify([{id:'fiction-m',role:'assistant',text:'虚构已缓存回复',thought:'公开摘要示例'}]);
  window.Capacitor={PluginHeaders:[{name:'YanlanNative',methods:[...methods.map(name=>({name,rtype:'promise'})),{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'}]}],nativeCallback:(_p,m,o,callback)=>{window.__listeners??={};if(m==='addListener')window.__listeners[o.eventName]=callback;return 'listener';},nativePromise:async(_plugin,m,o)=>{if(m==='localFiles')return {files:[]};if(m==='storageInfo')return {databaseBytes:123,cacheBytes:45,pendingFileBytes:6};if(m==='pendingOperations')return {operations:[]};if(m==='read'){
   if(o.key==='chat:'+window.__unreadableChat)throw Object.assign(Error('synthetic chat cache read failure'),{code:'NATIVE_OPERATION_FAILED'});
   return {value:window.__records[o.key]};
  }if(m==='write'){if(window.__holdDraft && o.key.startsWith('draft:')){window.__draftStarted=true;await window.__holdDraft;}
  if(window.__holdSnapshot && o.key==='ui.snapshot')await window.__holdSnapshot;
  if(window.__failWrite){window.__failWrite=false;throw Error('synthetic storage failure');}window.__records[o.key]=o.value;return {}};
  if(m==='importFile'){
   if(window.__failImport)throw Error('synthetic local storage failure');
   window.__selectedFile=o;
   return {nativeFileId:'fiction-file'};
  }
  if(m==='upload'){
   window.__uploadedFile=o;
   return {status:201,body:'{"duplicate":false}'};
  }
  if(m==='commitSync'){
   if(window.__failSyncSave)throw Object.assign(Error('synthetic commit failure'),{code:'NATIVE_OPERATION_FAILED'});
   window.__syncCommit=o;
   return {};
  }
  if(m==='stream'){window.__streamId=o.id;if(window.__rejectStream)throw Object.assign(Error('expired'),{code:'HTTP_401'});return await new Promise(resolve=>{window.__acceptStream=resolve;});}
  if(m==='request'){
   window.__requests.push(o);
   if(window.__onlineRoutes){
    let data;
    if(o.path==='/api/v1/auth/session'){
     if(window.__expiredSession)return {status:401,body:'{"error":{"code":"session_invalid"}}'};
     data={};
    }
    else if(o.path==='/api/v1/auth/login'){window.__expiredSession=false;data={user:{id:'fiction-user'}};}
    else if(o.path==='/api/v1/reading/library')data={enabled:true,books:window.__uploadedFile?[{id:'fiction-book',title:'虚构书籍'}]:[]};
    else if(o.path==='/api/v1/me/preferences')data={preferences:{version:1,data:{diary_v1:{last:'fiction-c'}}}};
    else if(o.path.includes('/sync/')){
     if(window.__failSyncRead)throw Object.assign(Error('synthetic response failure'),{code:'NATIVE_OPERATION_FAILED'});
     data={sync:{next_since:'2026-10-26T00:00:00Z',agents:[],conversations:[],providers:[],mcps:[]}};
    }
    else if(o.path.startsWith('/api/v1/agents?'))data={agents:[{id:'fiction-p',name:'虚构伙伴',status:'active'}]};
    else if(o.path.startsWith('/api/v1/conversations?'))data={conversations:[{id:'fiction-c',agent_id:'fiction-p',title:'虚构会话'},...(window.__extraConversations||[])]};
    else if(o.path==='/api/v1/agents/fiction-p')data={agent:{name:'虚构伙伴'}};
    else if(o.path==='/api/v1/agents/fiction-p/settings')data={settings:{}};
    else if(o.path.startsWith('/api/v1/avatar-assets?'))data={avatar_assets:[]};
    else if(['/api/v1/provider-connections','/api/v1/external-runtimes','/api/v1/mcp-servers','/api/v1/me/avatar','/api/v1/function-models','/api/v1/kiro-cli/status','/api/v1/agents/fiction-p/tool-catalog','/api/v1/agents/fiction-p/mcp-links','/api/v1/agents/fiction-p/avatar'].includes(o.path))data={};
    else if(o.path==='/api/v1/conversations/fiction-old-cache/messages?limit=50')data={messages:[{id:'cloud-latest',role:'assistant',content:'虚构长聊云端最新一条',conversation_seq:81}],next_cursor:'fixture-older'};
    else if(o.path==='/api/v1/conversations/fiction-old-cache/messages?limit=50&cursor=fixture-older')data={messages:[{id:'cloud-earlier',role:'assistant',content:'虚构长聊较早一条',conversation_seq:31}],next_cursor:null};
    else if(o.path.includes('/messages'))data={messages:[{id:'completed-while-killed',role:'assistant',content:'虚构后台已完成回复',conversation_seq:2}],next_cursor:null};
    else if(o.path.endsWith('/artifacts'))data={artifacts:[]};
    else if(o.path.endsWith('/last-turn'))data={supported:false};
    else if(o.path.endsWith('/generation-state'))data={active_generation:null};
    if(data)return {status:200,headers:{},body:JSON.stringify(data)};
   }
   throw new Error('offline synthetic network');
  }
  return {};
 }};
 });
 await page.goto(origin);try{await page.waitForSelector('.chat-layout',{timeout:8000});}catch(e){console.log('UI',await page.locator('body').innerText(),'ERRORS',errors);throw e;}await page.waitForTimeout(500);
 assert.ok((await page.locator('#app').innerText()).includes('虚构已缓存回复'));await page.locator('[data-action="home"]').click();await page.locator('.home').waitFor();assert.ok((await page.locator('#app').innerText()).includes('虚构猫猫'));assert.equal(remote,0);assert.ok(await page.evaluate(()=>window.YanlanDiaryLive.state.drafts['fiction-c']==='虚构未发送草稿'));
 await page.evaluate(()=>window.YanlanNative.files());await page.getByRole('button',{name:'本地存储与导出',exact:true}).click();assert.match(await page.locator('#sheet-body').innerText(),/加密数据库 123 字节/);assert.equal(await page.getByRole('button',{name:'清除可重新下载的媒体缓存',exact:true}).count(),1);assert.equal(await page.getByRole('button',{name:'导出本地资料（系统选择位置，明文文件）',exact:true}).count(),1);await page.getByRole('button',{name:'查看待核对发送记录',exact:true}).click();await page.getByText('暂无记录',{exact:true}).waitFor();await page.locator('#sheet').evaluate(d=>d.close());
 await page.evaluate(()=>window.YanlanNative.files());await page.evaluate(()=>window.__listeners.locked({}));assert.equal(await page.locator('dialog[open]').count(),0);await page.getByRole('button',{name:'解锁',exact:true}).click();await page.waitForFunction(()=>window.YanlanNative.isReady());
 await page.evaluate(()=>window.YanlanDiaryLive.beforeNavigate('partners',{}));
 assert.ok((await page.evaluate(()=>window.__requests)).every(r=>r.method==='GET'));
 assert.equal(errors.length,0,errors.join('\n'));
 await page.evaluate(async()=>{
  window.YanlanNative.status(true);window.__failWrite=true;
  let failed=false;try{await window.YanlanNative.pending({test:'first'});}catch{failed=true;}if(!failed)throw Error('failed storage must be reported');
  await window.YanlanNative.pending({test:'second'});if(JSON.parse(window.__records['send.pending']).test!=='second')throw Error('write queue stayed poisoned');
  let releaseDraft,releaseSnapshot;
  window.__holdDraft=new Promise(r=>releaseDraft=r);
  window.__holdSnapshot=new Promise(r=>releaseSnapshot=r);
  window.YanlanNative.persist(window.YanlanDiaryLive.state);
  window.YanlanNative.saveDraft('fiction-c','一');
  window.YanlanNative.saveDraft('fiction-c','二');
  window.YanlanNative.saveDraft('fiction-c','三');
  await window.YanlanNative.pending({test:'independent'});
  await fetch('/api/v1/conversations/fiction-c/messages',{method:'POST',body:'{}'}).catch(()=>{});
  if(!window.__requests.some(r=>r.path.endsWith('/messages') && r.method==='POST'))throw Error('chat POST waited on draft or snapshot');
  releaseDraft();releaseSnapshot();window.__holdDraft=null;window.__holdSnapshot=null;
  window.__rejectStream=true;const denied=await fetch('/api/v1/generations/fiction-stream/stream');if(denied.status!==401)throw Error('native handshake lost HTTP authentication status');
  window.__rejectStream=false;window.__streamReturned=false;
  window.__pendingStream=fetch('/api/v1/generations/fiction-stream/stream').then(r=>{window.__streamReturned=true;return r;});
 });
 await page.waitForFunction(()=>window.__records['draft:fiction-c']==='三');
 await page.waitForFunction(()=>typeof window.__acceptStream==='function');
 assert.equal(await page.evaluate(()=>window.__streamReturned),false,'SSE response waits for real native HTTP handshake');
 await page.evaluate(async()=>{
  window.__acceptStream({});const response=await window.__pendingStream;const reader=response.body.getReader();
  window.__listeners.stream({id:window.__streamId,text:'event: ping\ndata: {}\n\n'});
  const chunk=await reader.read();if(new TextDecoder().decode(chunk.value)!=='event: ping\ndata: {}\n\n')throw Error('stream bytes changed');
  window.__listeners.stream({id:window.__streamId,done:true});if(!(await reader.read()).done)throw Error('stream did not finish');
 });
 await page.evaluate(()=>{window.__onlineRoutes=true;window.__listeners.resumed({});});
 await page.getByRole('button',{name:'云端已连接',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>window.YanlanDiaryLive.state.conversations.find(c=>c.id==='fiction-c').messages.some(m=>m.id==='completed-while-killed')));
 const reading=page.getByRole('button',{name:'书房',exact:true});
 await reading.dispatchEvent('click');
 await page.locator('[data-shortcut="reading"][aria-current="true"]').click();
 await page.getByRole('button',{name:'导入新书',exact:true}).waitFor();
 const book={name:'fiction.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic book')};
 const picker=page.getByLabel('导入书籍',{exact:true});
 await page.evaluate(()=>{window.__failImport=true;});
 await picker.setInputFiles(book);
 await page.getByText('无法读取或暂存文件，请重新选择文件',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.YanlanStatus.snapshot().connection),'connected');
 assert.equal(await page.evaluate(()=>window.__uploadedFile),undefined);
 await page.evaluate(()=>{window.__failImport=false;});
 await picker.setInputFiles(book);
 await page.getByText('虚构书籍',{exact:true}).waitFor();
 const multipart=await page.evaluate(()=>({
  name:window.__selectedFile.name,path:window.__uploadedFile.path,fileId:window.__uploadedFile.fileId
 }));
 assert.deepEqual(multipart,{name:'fiction.txt',path:'/api/v1/reading/import',fileId:'fiction-file'});
 await page.goBack();
 await page.locator('.home').waitFor();
 await page.evaluate(async()=>{
  window.__onlineRoutes=false;
  await window.YanlanDiaryLive.nativeReconnect(false);
  window.__onlineRoutes=true;
 });
 await page.getByRole('button',{name:'离线或尚未连接，可重新连接',exact:true}).click();
 await page.getByRole('button',{name:'重新连接',exact:true}).click();
 await page.getByRole('button',{name:'云端已连接',exact:true}).waitFor();
 await page.evaluate(async()=>{
  window.__expiredSession=true;
  await window.YanlanDiaryLive.nativeReconnect(false);
 });
 await page.getByRole('button',{name:'离线或尚未连接，可重新连接',exact:true}).click();
 await page.getByRole('button',{name:'重新连接',exact:true}).click();
 await page.getByLabel('账号',{exact:true}).fill('fiction-user');
 await page.getByLabel('云端密码',{exact:true}).fill('fixture-only');
 await page.getByRole('button',{name:'登录',exact:true}).click();
 await page.getByRole('button',{name:'云端已连接',exact:true}).waitFor();
 await page.evaluate(async()=>{
  window.__failSyncRead=true;
  window.__requests=[];
  await window.YanlanDiaryLive.nativeReconnect(false);
  if(!window.__requests.some(r=>r.path.startsWith('/api/v1/agents?')))throw Error('native sync failure did not reload cloud resources');
  if(window.__requests.some(r=>r.method!=='GET'))throw Error('recovery replayed a cloud write');
  if(window.__syncCommit.cursor!==null)throw Error('failed delta advanced the sync cursor');
  window.__failSyncRead=false;
  window.__failSyncSave=true;
  await window.YanlanDiaryLive.nativeReconnect(false);
 });
 await page.getByText('云端资料已读到，但手机保存同步进度失败。',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__failSyncSave=false;});
 await page.getByRole('button',{name:'云端会话已验证，同步未完成，可重新连接',exact:true}).click();
 await page.getByRole('button',{name:'重新连接',exact:true}).click();
 await page.getByRole('button',{name:'云端已连接',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>window.YanlanDiaryLive.state.drafts['fiction-c']==='虚构未发送草稿'));
 await page.evaluate(()=>{
  const state=window.YanlanDiaryLive.state;
  const id='fiction-old-cache';
  window.__unreadableChat=id;
  window.__extraConversations=[{id,agent_id:'fiction-p',title:'虚构长聊'}];
  state.conversations.push({id,partner:'fiction-p',title:'虚构长聊',archived:false,messages:[]});
 });
 await page.locator('[data-shortcut="chat"]').dispatchEvent('click');
 const chatShortcut=page.locator('[data-shortcut="chat"][aria-current="true"]');
 if(await chatShortcut.count())await chatShortcut.click();
 await page.locator('[data-action="open-chat"][data-id="fiction-old-cache"]').click();
 await page.getByText('虚构长聊云端最新一条',{exact:true}).waitFor();
 const chatCalls=()=>page.evaluate(()=>window.__requests.filter(r=>r.path.startsWith('/api/v1/conversations/fiction-old-cache/messages')).map(r=>r.path));
 assert.deepEqual(await chatCalls(),['/api/v1/conversations/fiction-old-cache/messages?limit=50']);
 await page.getByRole('button',{name:'查看更早的消息',exact:true}).click();
 await page.getByText('虚构长聊较早一条',{exact:true}).waitFor();
 assert.equal((await chatCalls()).at(-1),'/api/v1/conversations/fiction-old-cache/messages?limit=50&cursor=fixture-older');
 const restored=await page.evaluate(async()=>{
  const snapshot={...window.YanlanDiaryLive.state,last:'fiction-old-cache'};
  window.__records['ui.snapshot']=JSON.stringify(snapshot);
  window.__records['send.pending']=JSON.stringify({version:2,attempts:[]});
  const data=await window.YanlanNative.restore();
  return {last:data?.last,draft:data?.drafts['fiction-c'],pending:window.YanlanNative.restoredPending};
 });
 assert.deepEqual(restored,{last:'fiction-old-cache',draft:'虚构未发送草稿',pending:{version:2,attempts:[]}});
 assert.equal(remote,0);
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('PASS: native foreground and cloud retry reconnect; local book staging failure preserves connection status, and retry reaches multipart.');
 console.log('PASS: failed native sync response reloads authoritative data without replay, failed local commit displays its own retry, and the local draft survives.');
 console.log('PASS: unreadable cache for one conversation does not block startup or cloud navigation; latest and earlier pages are delivered separately.');
 console.log('PASS: reconnect reads the authoritative selected chat even with an unchanged metadata cursor and no active Generation; completed background reply is recovered.');
 console.log('PASS: actual bundled native bridge; failed storage queue recovers, failed SSE rejects, handshake precedes 200, bytes and terminal event preserved.');
 console.log('PASS: local UI cold launch with offline native mock; cached conversation/partner/draft; no remote assets, writes or model calls; no browser errors.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
