import { registerPlugin } from '@capacitor/core';
import { apiPath, cacheable } from './policy.js';
if (window.Capacitor?.isNativePlatform()) {
 const plugin=registerPlugin('YanlanNative'), originalFetch=window.fetch.bind(window);
 let writes=Promise.resolve(), ready=false, snapshotTimer, online=false;
 const status=document.createElement('div');status.id='native-status';status.setAttribute('role','status');document.body.append(status);
 function message(text,action){status.replaceChildren(document.createTextNode(text));if(action){const b=document.createElement('button');b.textContent=action.label;b.onclick=action.run;status.append(b);}}
 async function get(key){const r=await plugin.read({key});return r.value?JSON.parse(r.value):null;}
 function put(key,value){writes=writes.then(()=>plugin.write({key,value:JSON.stringify(value)}));return writes;}
 function failOffline(){throw new Error('当前为离线资料；请先连接并验证设备会话，不会自动重发消息');}
 window.fetch=async(input,options={})=>{
  const raw=typeof input==='string'?input:input.url;
  if(!new URL(raw,location.href).pathname.startsWith('/api/v1/'))return originalFetch(input,options);
  const path=apiPath(raw),method=(options.method||'GET').toUpperCase();
  if(options.signal?.aborted)throw options.signal.reason;
  if(!online && method==='GET' && cacheable(path)){const r=await plugin.cached({path});if(!r.found)throw new Error('这项资料尚未保存在本机，请联网后读取');return new Response(r.body,{status:200});}
  if(method!=='GET'&&method!=='HEAD'){if(!online&&!path.startsWith('/api/v1/auth/'))failOffline();await writes;}
  if(options.signal?.aborted)throw options.signal.reason;
  const headers=Object.fromEntries(new Headers(options.headers||{}));
  const id=crypto.randomUUID();let aborted=false;
  const abort=()=>{aborted=true;void plugin.cancel({id});};options.signal?.addEventListener('abort',abort,{once:true});
  try {
   if(path.endsWith('/stream')) {
    let listener;
    const cleanup=()=>options.signal?.removeEventListener('abort',abort);
    const body=new ReadableStream({async start(controller){listener=await plugin.addListener('stream',e=>{if(e.id!==id)return;if(e.error){controller.error(new Error('回复流中断，请核对云端记录'));listener.remove();cleanup();}else if(e.done){controller.close();listener.remove();cleanup();}else controller.enqueue(new TextEncoder().encode(e.text));});try{await plugin.stream({id,path,headers});}catch(e){controller.error(e);await listener.remove();cleanup();}},cancel(){cleanup();return plugin.cancel({id});}});
    return new Response(body,{status:200,headers:{'Content-Type':'text/event-stream'}});
   }
   let r;
   if(options.body instanceof FormData){const file=options.body.get('file');if(!file||file.size>20*1024*1024)throw new Error('附件超过20MB限制');const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));const staged=await plugin.importFile({name:file.name,mime:file.type,base64:btoa(binary)});r=await plugin.upload({id,path,headers,fileId:staged.nativeFileId});}
   else r=await plugin.request({id,path,method,headers,body:options.body||null});
   if(aborted)throw new DOMException('请求已取消','AbortError');
   if(r.cached){online=false;window.YanlanDiaryLive?.nativeOffline();message('离线资料 · 云端状态尚未核对',{label:'重新连接',run:()=>window.YanlanDiaryLive?.nativeReconnect()});}
   return new Response(r.status===204?null:r.body,{status:r.status,headers:r.headers||{}});
  } finally {if(!path.endsWith('/stream'))options.signal?.removeEventListener('abort',abort);}
 };
 window.YanlanNative={
  plugin,
  serviceOrigin:null,
  exportDiagnostics(report){return plugin.exportDiagnostics({report});},
  async restore(){message('本地小屋已打开 · 解锁后读取私人资料');try{await plugin.unlock();ready=true;try{window.YanlanNative.serviceOrigin=(await plugin.diagnosticContext()).origin;}catch{/* Older test bridges cannot attest the endpoint. */}await window.YanlanDiagnostics?.useStorage({load:async()=> (await plugin.read({key:'diagnostics.events'})).value,save:value=>plugin.write({key:'diagnostics.events',value})});const data=await get('ui.snapshot');if(data?.last){const c=data.conversations?.find(c=>c.id===data.last);if(c)c.messages=(await get('chat:'+data.last))||c.messages||[];}const pending=await get('send.pending');window.YanlanNative.restoredPending=pending;return data;}catch{message('本地资料已锁定',{label:'解锁',run:()=>location.reload()});return null;}},
  status(value){if(!ready){online=false;message('请先设置系统锁屏并解锁本地资料',{label:'解锁',run:()=>location.reload()});return;}online=value;message(value?'已连接云端':'离线资料 · 未发送内容只保存在本机',value?{label:'本地存储',run:()=>this.storage()}:{label:'登录 / 重新连接',run:()=>window.YanlanDiaryLive?.nativeReconnect()});},
  persist(state){if(!ready)return;clearTimeout(snapshotTimer);snapshotTimer=setTimeout(()=>{void put('ui.snapshot',state).catch(()=>message('本地保存失败，请勿关闭应用'));},250);},
  pending(value){if(!ready)throw new Error('请先解锁本地存储');return put('send.pending',value);},
  async file(){return plugin.pickFile();},
  async uploadAttachment(fileId){const r=await plugin.upload({id:crypto.randomUUID(),path:'/api/v1/attachments',headers:{'idempotency-key':crypto.randomUUID()},fileId});const data=JSON.parse(r.body);if(r.status>=400)throw new Error(data.error?.user_message||'附件上传未完成，文件保留在本机');return data;},
  async storage(){const s=await plugin.storageInfo();const d=document.getElementById('sheet');document.getElementById('sheet-title').textContent='本地存储';const body=document.getElementById('sheet-body');body.replaceChildren();const p=document.createElement('p');p.textContent=`加密数据库 ${s.databaseBytes} 字节，媒体缓存 ${s.cacheBytes} 字节，已选文件 ${s.pendingFileBytes} 字节。草稿和待核对发送不随缓存清除。`;body.append(p);for(const [label,run]of [['查看待核对发送记录',async()=>{const r=await plugin.pendingOperations();const pre=document.createElement('pre');pre.textContent=r.operations.map(o=>{const d=JSON.parse(o.data);return `${d.method} ${d.path} · ${d.status}`;}).join('\n')||'暂无记录';body.append(pre);}],['清除可重新下载的媒体缓存',()=>plugin.clearCache()],['导出本地资料（系统选择位置，明文文件）',()=>plugin.exportData()]]){const b=document.createElement('button');b.textContent=label;b.onclick=()=>run().catch(()=>message('操作未完成，资料保持原样'));body.append(b);}d.showModal();},
  async readChat(cid){return (await get("chat:"+cid))||[];},
  async afterLogin(){const saved=await get("ui.snapshot");const pending=await get("send.pending");this.restoredPending=pending;return saved;},
  async commitSync(state,delta){writes=writes.then(()=>plugin.commitSync({snapshot:JSON.stringify(state),cursor:delta.reset?null:(delta.next_since||delta.wall)}));await writes;},
  async sync(){if(!online)return;let cursor=await get('sync.cursor');const r=await fetch('/api/v1/sync/'+(cursor?'changes?since='+encodeURIComponent(cursor):'bootstrap'));if(!r.ok)throw new Error('同步未完成');const {sync}=await r.json();return sync;},
 };
 void plugin.addListener('transfer',e=>{if(e.total>0)message(`附件上传 ${Math.min(100,Math.floor(e.sent*100/e.total))}% · 上传完成仍需服务器确认`);});
 void plugin.addListener('locked',()=>{ready=false;online=false;document.body.dataset.nativeLocked='true';message('本地资料已锁定',{label:'解锁',run:()=>location.reload()});});
 window.addEventListener('online',()=>window.YanlanDiaryLive?.nativeReconnect());
 window.addEventListener('pagehide',()=>{if(ready&&window.YanlanDiaryLive)void put('ui.snapshot',window.YanlanDiaryLive.state);});
 document.addEventListener('input',()=>{if(ready&&window.YanlanDiaryLive)window.YanlanNative.persist(window.YanlanDiaryLive.state);});
}
