function encodeBytes(bytes){
 let binary='';
 for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
 return btoa(binary);
}
import { registerPlugin } from '@capacitor/core';
import {notifications} from './notifications.js';
import { apiPath, cacheable } from './policy.js';
function localUploadError(message){
 return Object.assign(new Error(message),{code:'NATIVE_UPLOAD_LOCAL'});
}
if (window.Capacitor?.isNativePlatform()) {
 const plugin=registerPlugin('YanlanNative'), originalFetch=window.fetch.bind(window);
 let writes=Promise.resolve(), ready=false, online=false, synced=false;const seenShared=new Set();
 function message(text,action){window.YanlanStatus?.notice(text,action,{persistent:action?.label==='解锁'});}
 async function resumeUnlock(){
  try{await plugin.unlock();ready=true;window.YanlanStatus?.dismiss();delete document.body.dataset.nativeLocked;await window.YanlanDiaryLive?.nativeReconnect();}
  catch{message('本地资料已锁定',{label:'解锁',run:resumeUnlock});}
 }
 const push=notifications(plugin,{ready:()=>ready&&online&&synced,message:(text,action)=>message(text,action),button:(...args)=>button(...args)});
 function button(parent,label,action){const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=e=>{e.stopPropagation();void Promise.resolve().then(action).catch(()=>message('操作未完成，原文件保留'));};parent.append(b);return b;}
 async function showFiles(){
  const dialog=document.getElementById('sheet'),body=document.getElementById('sheet-body');document.getElementById('sheet-title').textContent='本机文件';body.replaceChildren();
  const {files=[]}=await plugin.localFiles();
  for(const file of files){const row=document.createElement('section');row.className='native-file-row';const name=document.createElement('p');name.textContent=file.name;row.append(name);const note=document.createElement('small');note.textContent=(file.kind==='downloads'?'已下载 · 可离线保存':'本机原件 · 上传状态需云端核对')+' · '+file.size+' 字节';row.append(note);if(file.kind==='pending-files')button(row,'添加到当前聊天',()=>window.YanlanDiaryLive?.nativeAttach(file));button(row,'保存到系统',()=>plugin.saveFile({fileId:file.nativeFileId}));button(row,'分享',()=>plugin.shareFile({fileId:file.nativeFileId}));body.append(row);}
  if(!files.length)body.textContent='本机还没有保存的文件。';button(body,'本地存储与导出',()=>{dialog.close();return window.YanlanNative.storage();});dialog.showModal();
 }
 async function get(key){const r=await plugin.read({key});return r.value?JSON.parse(r.value):null;}
 function put(key,value){writes=writes.catch(()=>undefined).then(()=>plugin.write({key,value:JSON.stringify(value)}));return writes;}
 // Persist the first edit immediately; collapse edits arriving during a write to the latest value.
 const drafts = new Map();
 let pendingWrites = Promise.resolve();
 async function saveDraft(cid, value){
  if(!ready)return;
  const queued=drafts.get(cid);
  if(queued){queued.value=value;return;}
  const draft={value};drafts.set(cid,draft);
  try{
   let saved;
   do {
    saved=draft.value;
    await plugin.write({key:'draft:'+cid,value:saved});
   } while(draft.value!==saved);
  }catch{message('草稿未能保存，请保持应用打开并解锁后重试');}
  finally{drafts.delete(cid);}
 }
 function failOffline(){throw new Error('当前为离线资料；请先连接并验证设备会话，不会自动重发消息');}
 window.fetch=async(input,options={})=>{
  const raw=typeof input==='string'?input:input.url;
  if(!new URL(raw,location.href).pathname.startsWith('/api/v1/'))return originalFetch(input,options);
  const path=apiPath(raw),method=(options.method||'GET').toUpperCase();
  if(options.signal?.aborted)throw options.signal.reason;
  if(!online && method==='GET' && cacheable(path)){const r=await plugin.cached({path});if(!r.found)throw new Error('这项资料尚未保存在本机，请联网后读取');return new Response(r.body,{status:200});}
  if(method!=='GET'&&method!=='HEAD'){if(!online&&!path.startsWith('/api/v1/auth/'))failOffline();
    // Chat sends persist their own retry identity before entering fetch.
    if(!/^\/api\/v1\/conversations\/[A-Za-z0-9_-]+\/(messages|generations|last-turn\/generate)$/.test(path))await writes;}
  if(options.signal?.aborted)throw options.signal.reason;
  const headers=Object.fromEntries(new Headers(options.headers||{}));
  const id=crypto.randomUUID();let aborted=false;
  const abort=()=>{aborted=true;void plugin.cancel({id});};options.signal?.addEventListener('abort',abort,{once:true});
  try {
   if(path.endsWith('/stream')) {
    let listener, controller, closed=false;
    const cleanup=()=>{options.signal?.removeEventListener('abort',abort);void listener?.remove();};
    const body=new ReadableStream({start(c){controller=c;},cancel(){closed=true;cleanup();return plugin.cancel({id});}});
    listener=await plugin.addListener('stream',e=>{
     if(e.id!==id||closed)return;
     if(e.error){closed=true;controller.error(new Error('回复流中断，请核对云端记录'));cleanup();}
     else if(e.done){closed=true;controller.close();cleanup();}
     else controller.enqueue(new TextEncoder().encode(e.text));
    });
    try {
     if(aborted)throw new DOMException('请求已取消','AbortError');
     await plugin.stream({id,path,headers}); // Native resolves only after an accepted SSE HTTP response.
     return new Response(body,{status:200,headers:{'Content-Type':'text/event-stream'}});
    } catch(e){
     if(!closed){closed=true;controller.close();}cleanup();
     const http=/^HTTP_([45]\d\d)$/.exec(e.code||'');
     if(http)return new Response(null,{status:Number(http[1])});
     throw e;
    }
   }
   let r;
   if(options.body instanceof FormData){
    const file=options.body.get('file');
    if(method!=='POST'||!(file instanceof Blob)||file.size>20*1024*1024)throw localUploadError('无法上传文件或附件超过20MB限制');
    const fields={};
    for(const [name,value] of options.body)if(name!=='file'){
     if(typeof value!=='string'||!['interrupt','vad_ms','vad_tail_ms'].includes(name))throw localUploadError('不支持的上传字段');
     fields[name]=value;
    }
    let staged;
    try {
     staged=await plugin.importFile({name:file.name,mime:file.type,base64:encodeBytes(new Uint8Array(await file.arrayBuffer())),uploadKey:headers['idempotency-key']||null});
    } catch(error) {
     if(error.code==='LOCAL_LOCKED')throw error;
     throw localUploadError('无法读取或暂存文件，请重新选择文件');
    }
    if(aborted)throw options.signal.reason;
    r=await plugin.upload({id,path,headers,fields,fileId:staged.nativeFileId});
   }
   else r=await plugin.request({id,path,method,headers,body:options.body||null});
   if(aborted)throw new DOMException('请求已取消','AbortError');
   if(r.cached){window.YanlanStatus?.set('offline');online=false;window.YanlanDiaryLive?.nativeOffline();message('离线资料 · 云端状态尚未核对',{label:'重新连接',run:()=>window.YanlanDiaryLive?.nativeReconnect()});}
   return new Response(r.status===204?null:r.body,{status:r.status,headers:r.headers||{}});
  } finally {if(!path.endsWith('/stream'))options.signal?.removeEventListener('abort',abort);}
 };
 window.YanlanNative={
  plugin,
  serviceOrigin:null,
  async saveHtml(raw,name){
   const staged=await plugin.importFile({name,mime:'text/html',base64:encodeBytes(new TextEncoder().encode(raw))});
   await plugin.saveFile({fileId:staged.nativeFileId});
  },
  exportDiagnostics(report){return plugin.exportDiagnostics({report});},
  async restore(){
   try{
    await plugin.unlock();
    ready=true;
    window.YanlanStatus?.dismiss();
    delete document.body.dataset.nativeLocked;
    try{window.YanlanNative.serviceOrigin=(await plugin.diagnosticContext()).origin;}
    catch{/* Older test bridges cannot attest the endpoint. */}
    await window.YanlanDiagnostics?.useStorage({
     load:async()=> (await plugin.read({key:'diagnostics.events'})).value,
     save:value=>plugin.write({key:'diagnostics.events',value})
    });
    const data=await get('ui.snapshot');
    const chat=data?.conversations?.find(c=>c.id===data.last);
    if(chat){
     try { chat.messages=(await get('chat:'+chat.id))||chat.messages||[]; }
     catch(error) { if(error.code==='LOCAL_LOCKED')throw error; }
    }
    window.YanlanNative.restoredPending=await get('send.pending');
    return data;
   }catch{
    message('本地资料已锁定',{label:'解锁',run:resumeUnlock});
    return null;
   }
  },
  status(value){if(!ready){online=false;message('请先设置系统锁屏并解锁本地资料',{label:'解锁',run:resumeUnlock});return;}online=value;synced=false;if(value)void window.YanlanCall?.reconnectNative().catch(()=>{});if(value)void plugin.reconcileAudioCall().catch(()=>{});if(value)void plugin.consumeSharedFiles().then(({files=[]})=>{const fresh=files.filter(f=>!seenShared.has(f.nativeFileId));fresh.forEach(f=>seenShared.add(f.nativeFileId));if(fresh.length)message('已接收 '+fresh.length+' 个文件 · 尚未上传',{label:'本机文件',run:showFiles});}).catch(()=>undefined);window.YanlanStatus?.set(value?'checking':'offline');},
  persist(state){if(!ready)return;void put('ui.snapshot',state).catch(()=>message('本地保存失败，请勿关闭应用'));},
  saveDraft,
  pending(value){
   if(!ready)throw new Error('请先解锁本地存储');
   const record=JSON.stringify(value);
   pendingWrites=pendingWrites.catch(()=>undefined).then(()=>plugin.write({key:'send.pending',value:record}));
   return pendingWrites;
  },
  async file(){return new Promise((resolve,reject)=>{
   const d=document.createElement('dialog');d.className='native-file-choice';const title=document.createElement('p');title.textContent='添加附件';d.append(title);
   for(const [label,method]of [['选择文件','pickFile'],['选择图片','pickImage'],['拍照','capturePhoto']])button(d,label,async()=>{try{const file=await plugin[method]();resolve(file);}catch(e){reject(e);}finally{d.close();d.remove();}});
   d.addEventListener('cancel',()=>{reject(new Error('已取消选择'));d.remove();},{once:true});document.body.append(d);d.showModal();
  });},
  async uploadAttachment(fileId){const r=await plugin.upload({id:crypto.randomUUID(),path:'/api/v1/attachments',headers:{'idempotency-key':crypto.randomUUID()},fileId});const data=JSON.parse(r.body);if(r.status>=400)throw new Error(data.error?.user_message||'附件上传未完成，文件保留在本机');return data;},
  afterSync(){synced=true;window.YanlanStatus?.set('connected');void push.afterConnect();},
  files:showFiles,
  notifications:push.settings,
  getScreenUsageState:()=>plugin.screenUsageState(),
  setScreenUsageEnabled:enabled=>plugin.setScreenUsageEnabled({enabled:!!enabled}),
  triggerUsageSync:reason=>void plugin.triggerScreenUsageSync({reason:reason||'manual'}).catch(()=>undefined),
  onUsageStateChange:fn=>plugin.addListener('usageState',fn),
  async privacy(){const d=document.getElementById('sheet'),body=document.getElementById('sheet-body');document.getElementById('sheet-title').textContent='隐私与安全';body.innerHTML='<label class="switch">禁止截图与录屏<input type="checkbox"></label><p class="fineprint">锁定时始终保护内容。</p>';const input=body.querySelector('input');input.checked=(await plugin.capturePolicy()).blocked;input.onchange=async()=>{try{await plugin.capturePolicy({blocked:input.checked});}catch{input.checked=!input.checked;message('截图偏好未保存');}window.YanlanPencilSwitch?.sync(input);};window.YanlanPencilSwitch?.enhance(body);d.showModal();},
  onRendered(route){window.YanlanStatus?.paint();void plugin.pushContext({conversationId:route.page==='chat'?route.cid:null}).catch(()=>undefined);},
  isReady:()=>ready,
  recall:{
   async compare({conversationId,generationId,signal}){
    const id=crypto.randomUUID();
    const abort=()=>{void plugin.cancel({id});};
    signal?.addEventListener('abort',abort,{once:true});
    try{return await plugin.recallCompare({id,conversationId,generationId});}
    finally{signal?.removeEventListener('abort',abort);}
   },
   async detail({conversationId,generationId,side,memoryId,signal}){
    const id=crypto.randomUUID();
    const abort=()=>{void plugin.cancel({id});};
    signal?.addEventListener('abort',abort,{once:true});
    try{return await plugin.recallDetail({id,conversationId,generationId,side,memoryId});}
    finally{signal?.removeEventListener('abort',abort);}
   },
  },
  audioCall:{permission:async()=>{await plugin.callPermission();await plugin.pushPermission().catch(()=>{});},start:options=>plugin.startAudioCall(options),state:()=>plugin.audioCallState(),onState:fn=>plugin.addListener('callState',fn),end:callId=>plugin.endAudioCall({callId})},
  markRead:(conversationId,seq)=>void plugin.pushRead({conversationId,seq}).catch(()=>undefined),
  async storage(){const s=await plugin.storageInfo();const d=document.getElementById('sheet');document.getElementById('sheet-title').textContent='本地存储';const body=document.getElementById('sheet-body');body.replaceChildren();const p=document.createElement('p');p.textContent=`加密数据库 ${s.databaseBytes} 字节，媒体缓存 ${s.cacheBytes} 字节，已选文件 ${s.pendingFileBytes} 字节。草稿和待核对发送不随缓存清除。`;body.append(p);for(const [label,run]of [['查看待核对发送记录',async()=>{const r=await plugin.pendingOperations();const pre=document.createElement('pre');pre.textContent=r.operations.map(o=>{const d=JSON.parse(o.data);return `${d.method} ${d.path} · ${d.status}`;}).join('\n')||'暂无记录';body.append(pre);}],['清除可重新下载的媒体缓存',()=>plugin.clearCache()],['导出本地资料（系统选择位置，明文文件）',()=>plugin.exportData()]]){const b=document.createElement('button');b.textContent=label;b.onclick=()=>run().catch(()=>message('操作未完成，资料保持原样'));body.append(b);}d.showModal();},
  async readChat(cid){return (await get("chat:"+cid))||[];},
  async afterLogin(){const saved=await get("ui.snapshot");const pending=await get("send.pending");this.restoredPending=pending;return saved;},
  async commitSync(state,delta){writes=writes.catch(()=>undefined).then(()=>plugin.commitSync({snapshot:JSON.stringify(state),cursor:delta.reset?null:(delta.next_since||delta.wall)}));await writes;},
  async sync(){
   const cursor=await get('sync.cursor');
   const path='/api/v1/sync/'+(cursor?'changes?since='+encodeURIComponent(cursor):'bootstrap');
   let response;
   try {
    response=await fetch(path);
   } catch(error) {
    if(error.code!=='NATIVE_OPERATION_FAILED')throw error;
    // Let the existing reset path reload authenticated resources through independent reads.
    return {reset:true};
   }
   if(!response.ok)throw new Error('云端同步请求未完成（'+response.status+'）');
   const {sync}=await response.json();
   if(!sync||typeof sync!=='object')throw new Error('云端同步返回的资料无法读取');
   return sync;
  },
  openExternalUrl:url=>plugin.openExternalUrl({url}),
 };
 void plugin.addListener('transfer',e=>{if(e.total>0)message(`附件上传 ${Math.min(100,Math.floor(e.sent*100/e.total))}% · 上传完成仍需服务器确认`);});
 void plugin.addListener('locked',()=>{window.YanlanDiaryResources?.clearPrivateState?.({keepDraft:false});window.YanlanMemoryChecks?.clearPrivateState();window.YanlanRecallPanels?.clearPrivateState?.();document.querySelectorAll('dialog[open]').forEach(d=>d.close());window.YanlanStatus?.set('locked');ready=false;online=false;document.body.dataset.nativeLocked='true';message('本地资料已锁定',{label:'解锁',run:resumeUnlock});});
 void plugin.addListener('push',e=>void push.handle(e.eventId));
 void plugin.addListener('resumed',()=>{
  if(!ready)message('本地资料已锁定',{label:'解锁',run:resumeUnlock});
  else if(!synced||window.YanlanStatus?.snapshot().connection==='offline')void window.YanlanDiaryLive?.nativeReconnect(false);
  window.dispatchEvent(new CustomEvent('yanlan:native-resumed'));
 });
 document.addEventListener('click',e=>{const a=e.target.closest?.('a[href]');if(!a)return;const url=new URL(a.href,location.href);if(url.origin!==location.origin||!/^\/api\/v1\/attachments\/[A-Za-z0-9_-]+\/content$/.test(url.pathname))return;e.preventDefault();e.stopImmediatePropagation();void plugin.downloadFile({path:url.pathname}).then(()=>showFiles()).catch(()=>message('下载未完成；已保存的文件和云端原件不变'));},true);
 window.addEventListener('online',()=>void window.YanlanDiaryLive?.nativeReconnect(false));
 window.addEventListener('pagehide',()=>{if(ready&&window.YanlanDiaryLive)void put('ui.snapshot',window.YanlanDiaryLive.state);});
 document.addEventListener('focusin',e=>{if(e.target.matches?.('input[type=password]'))void plugin.captureSensitive({sensitive:true}).catch(()=>undefined);});
 document.addEventListener('focusout',()=>queueMicrotask(()=>void plugin.captureSensitive({sensitive:!!document.activeElement?.matches?.('input[type=password]')}).catch(()=>undefined)));
}
