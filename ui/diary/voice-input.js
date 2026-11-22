/* User recordings only. Assistant TTS remains in voice.js. No model request before an explicit send. */
(function(){
 'use strict';
 const MAX_BYTES=8*1024*1024,MAX_SECONDS=60,TTL=7*86400000,MAX_CACHE=24*1024*1024;
 const icon='<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="8" y="3" width="8" height="12" rx="4"/><path d="M5 11c0 11 14 11 14 0M12 19v3m-4 0h8"/></svg>';
 const lineIcon=paths=>'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'+paths+'</svg>';
 const icons={retry:lineIcon('<path d="M19 9a8 8 0 1 0 1 6M19 4v5h-5"/>'),cancel:lineIcon('<path d="m6 6 12 12M18 6 6 18"/>'),text:lineIcon('<path d="M5 4q7-1 14 0v15H5zM8 8h8M8 12h8M8 16h5"/>'),send:lineIcon('<path d="M12 20V4m-6 6 6-6 6 6M5 19v2h14v-2"/>'),keyboard:lineIcon('<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h1m4 0h1m4 0h1M6 12h1m4 0h1m4 0h1M7 16h10"/>'),transcript:lineIcon('<path d="M5 5q7-1 14 0v12l-5 3v-3H5zM8 9h8M8 12h6"/>')};
 function iconButton(label,svg,fn,cls){const b=button('',fn,cls);b.innerHTML=svg;b.setAttribute('aria-label',label);b.title=label;return b;}
 let context=null,rec=null,mask=null,frame=null,stream=null,audioContext=null,permissionSeq=0,busy=false,generation=0;
 const audioViews=new Map(),drafts=new Map();const ownerKey='yanlan.voice-draft-owner.v1';let dbPromise;
 function db(){return dbPromise??=new Promise((resolve,reject)=>{const r=indexedDB.open('yanlan-private-voice-drafts-v1',1);r.onupgradeneeded=()=>r.result.createObjectStore('drafts',{keyPath:'key'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(Error('本机无法保存录音草稿，请勿关闭页面'));});}
 async function store(action,value){const d=await db();return new Promise((resolve,reject)=>{const tx=d.transaction('drafts',action==='getAll'?'readonly':'readwrite');let r;try{r=tx.objectStore('drafts')[action](value);}catch{tx.abort();reject(Error('录音草稿保存失败，请保留当前页面'));return;}let result;r.onsuccess=()=>result=r.result;tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(Error('录音草稿保存失败，请保留当前页面'));tx.onabort=()=>reject(Error('录音草稿保存失败'));});}
 async function persist(d){
  const epoch=generation;
  const rows=await store('getAll');for(const row of rows)if(Date.now()-row.created>TTL)await store('delete',row.key);
  const total=rows.filter(r=>r.key!==d.key&&Date.now()-r.created<=TTL).reduce((n,r)=>n+r.blob.size,0);
  if(epoch!==generation)return;
  if(total+d.blob.size>MAX_CACHE)throw Error('本机录音草稿已满，请先处理已有草稿');await store('put',d);
 }
 const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
 function button(text,fn,cls){const b=node('button',text,cls);b.type='button';b.onclick=fn;return b;}
 const current=c=>context===c&&c.root.isConnected&&c.live.accountEpoch()===c.epoch;
 function notice(message){context?.notice(message);}
 function stopTracks(){cancelAnimationFrame(frame);frame=null;stream?.getTracks().forEach(t=>t.stop());stream=null;void audioContext?.close().catch(()=>{});audioContext=null;}
 function stop(cancel=false){permissionSeq++;if(rec){rec.cancelled=cancel;const r=rec;rec=null;if(r.recorder.state!=='inactive')r.recorder.stop();}stopTracks();mask?.remove();mask=null;}
 function releasePreview(c){c.voice?.querySelectorAll('audio').forEach(a=>a.pause());c.urls.forEach(URL.revokeObjectURL);c.urls=[];}
 function leave(){stop(true);if(context){releasePreview(context);context.root.querySelectorAll('.user-voice audio').forEach(a=>a.pause());}context=null;}
 function player(audio,seconds,label){
  const wrap=node('div',null,'voice-input-player voice-row'),play=button('',async()=>{try{if(audio.paused)await audio.play();else audio.pause();}catch{notice('音频暂不可播放，请重新连接后重试');}},'voice-capsule');
  const symbol=node('span'),progress=node('span',null,'voice-input-progress'),ink=node('i'),duration=node('span',null,'voice-duration');progress.setAttribute('aria-hidden','true');progress.append(ink);play.append(symbol,progress,duration);audio.controls=false;audio.hidden=true;wrap.append(play,audio);
  const refresh=()=>{const value=Number.isFinite(audio.duration)?audio.duration:seconds,elapsed=audio.currentTime||0;duration.textContent=value?Math.floor(Math.ceil(value)/60)+':'+String(Math.ceil(value)%60).padStart(2,'0'):'语音';ink.style.width=(value?Math.min(100,elapsed/value*100):0)+'%';const playing=!audio.paused;symbol.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+(playing?'<path d="M8 5v14M16 5v14"/>':'<path d="m8 5 11 7-11 7Z"/>')+'</svg>';play.setAttribute('aria-label',playing?'暂停'+label:label);};
  for(const event of ['loadedmetadata','timeupdate','play','pause','ended'])audio.addEventListener(event,refresh);refresh();return wrap;
 }
 function preview(c,d){
  if(!current(c))return;releasePreview(c);c.mode=true;const box=c.voice;box.replaceChildren();
  const row=node('div',null,'voice-preview');const audio=node('audio');audio.preload='metadata';const url=URL.createObjectURL(d.blob);audio.src=url;c.urls.push(url);row.append(player(audio,d.seconds,'试听录音'));box.append(row);
  const state=node('p',d.problem||'','voice-input-state');state.setAttribute('role','status');box.append(state);
  const actions=node('div',null,'voice-input-actions');box.append(actions);
  const discard=async()=>{if(busy)return false;try{await store('delete',d.key);}catch(e){notice(e.message);return false;}drafts.delete(d.key);showHold(c);return true;};
  actions.append(iconButton('重录',icons.retry,discard),iconButton('取消',icons.cancel,async()=>{if(await discard()&&current(c))textMode(c);}));
  async function process(mode){
   if(busy||!current(c))return;busy=true;const epoch=generation;actions.querySelectorAll('button').forEach(b=>b.disabled=true);
   try{
    if(!c.live.isAuthenticated())throw Error('请连接云端后手动重试；录音仍在本机');
    state.textContent=d.attachment?'正在核对转写…':'正在上传录音…';
    if(!d.attachment){const form=new FormData();form.append('file',d.blob,'语音.'+({ 'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/wav':'wav'}[d.blob.type.split(';')[0]]||'audio'));
     const result=await c.api('/attachments',{method:'POST',headers:{'Idempotency-Key':d.uploadKey},body:form,signal:AbortSignal.timeout(90000)});
     if(epoch!==generation)return;d.attachment=result.attachment;await persist(d);
    }
    if(!current(c))return;
    let result=await c.api('/attachments/'+encodeURIComponent(d.attachment.id)+'/voice-input');
    if(result.status==='pending'||result.status==='failed'&&result.retry_safe)result=await c.api('/attachments/'+encodeURIComponent(d.attachment.id)+'/voice-input',{method:'POST',body:{mode},signal:AbortSignal.timeout(75000)});
    if(epoch!==generation||!current(c))return;
    if(result.status!=='ready'||!result.text)throw Error(result.status==='processing'?'转写结果待核对，请稍后手动重试；不会重复调用':'转写未完成，原音频仍保留，请重新录制');
    if(mode==='stt'){
     if(d.textApplied||c.live.voiceDraft(c.cid,result.text)){d.textApplied=true;await store('delete',d.key);drafts.delete(d.key);textMode(c);}
    }else{
     state.textContent=result.tone_status==='available'?'转写已就绪，正在发送…':'转写已就绪（无语气分析），正在发送…';
     if(result.bound_message&&result.bound_message.conversation_id!==c.cid)throw Error('录音已关联另一段聊天，不会跨聊天重复发送');
     const sent=result.bound_message||await c.live.voiceCommit(c.cid,d.attachment);if(epoch!==generation)return;
     if(sent){drafts.delete(d.key);try{await store('delete',d.key);}catch{notice('消息已保存，本机草稿未清理；再次打开会先核对已有消息');}if(context?.key===d.key&&current(context))textMode(context);}else throw Error('发送结果待核对，请先查看聊天；不会重复新建消息');
    }
   }catch(e){if(epoch===generation){d.problem=e.name==='AbortError'||e.name==='TimeoutError'?'请求结果待核对，录音仍保留；稍后点击会先查询已有结果':e.message;await persist(d).catch(()=>{});if(current(c))state.textContent=d.problem;}}
   finally{busy=false;if(current(c))actions.querySelectorAll('button').forEach(b=>b.disabled=false);}
  }
  actions.append(iconButton('转成文字',icons.text,()=>void process('stt')),iconButton('发送语音',icons.send,()=>void process('voice'),'primary'));
  c.composer.classList.add('voice-mode','voice-has-preview');
  window.YanlanCall?.syncComposerButton?.(c.composer);
 }
 function textMode(c){if(!current(c))return;c.mode=false;c.composer.classList.remove('voice-mode','voice-has-preview');releasePreview(c);c.voice.replaceChildren();window.YanlanCall?.syncComposerButton?.(c.composer);c.form.querySelector('textarea')?.focus();}
 function showHold(c){
  if(!current(c))return;releasePreview(c);c.mode=true;c.composer.classList.remove('voice-has-preview');c.composer.classList.add('voice-mode');c.voice.replaceChildren();
  const back=iconButton('返回文字输入',icons.keyboard,()=>textMode(c),'voice-keyboard');
  const hold=button('speak',()=>{},'voice-hold');hold.setAttribute('aria-label','按住说话，松开试听，上滑取消');c.voice.append(back,hold);hold.focus({preventScroll:true});
  let pointer=null,startY=0,cancel=false;
  hold.onpointerdown=e=>{if(e.button!==0||busy)return;e.preventDefault();pointer=e.pointerId;startY=e.clientY;cancel=false;hold.setPointerCapture(pointer);void start(c);};
  hold.onpointermove=e=>{if(pointer!==e.pointerId)return;cancel=e.clientY<startY-70;if(mask){mask.classList.toggle('cancel-recording',cancel);mask.querySelector('p').textContent=cancel?'松开取消':'上滑取消 · 松开试听';}};
  const release=e=>{if(pointer!==e.pointerId)return;pointer=null;stop(e.type==='pointercancel'||cancel);};
  hold.onpointerup=release;hold.onpointercancel=release;hold.onlostpointercapture=e=>{if(pointer===e.pointerId)release({...e,type:'pointercancel'});};
  hold.onkeydown=e=>{if(![' ','Enter'].includes(e.key)||e.repeat)return;e.preventDefault();void start(c);};hold.onkeyup=e=>{if([' ','Enter'].includes(e.key)){e.preventDefault();stop(false);}};
 }
 async function start(c){
  if(rec||busy||!current(c))return;
  if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){notice('此环境暂不支持录音，请使用文字或附件');return;}
  const ticket=++permissionSeq,account=generation;
  try{
   const acquired=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});
   if(ticket!==permissionSeq||!current(c)){acquired.getTracks().forEach(t=>t.stop());return;}
   stream=acquired;const mime=['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'].find(t=>MediaRecorder.isTypeSupported(t));
   const recorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined),chunks=[],started=performance.now();let bytes=0;
   const session={recorder,cancelled:false};rec=session;
   mask=node('div',null,'voice-recording-mask');mask.setAttribute('role','dialog');mask.setAttribute('aria-label','录音中');mask.setAttribute('aria-modal','true');
   const central=node('div',null,'voice-recording-center');const mic=node('div',null,'voice-recording-mic');mic.innerHTML=icon;const timer=node('output','0:00');const canvas=node('canvas');canvas.width=260;canvas.height=70;canvas.setAttribute('aria-label','实际麦克风波形');central.append(mic,timer,canvas,node('p','上滑取消 · 松开试听'));mask.append(central);document.body.append(mask);
   audioContext=new (window.AudioContext||window.webkitAudioContext)();void audioContext.resume().catch(()=>{});const analyser=audioContext.createAnalyser();analyser.fftSize=256;audioContext.createMediaStreamSource(stream).connect(analyser);const values=new Uint8Array(analyser.fftSize),paint=canvas.getContext('2d');
   function draw(){if(rec!==session)return;analyser.getByteTimeDomainData(values);paint.clearRect(0,0,260,70);paint.strokeStyle=getComputedStyle(central).color;paint.lineWidth=1.5;paint.beginPath();values.forEach((v,i)=>{const x=i*260/values.length,y=(v-128)/128*32+35;if(i)paint.lineTo(x,y);else paint.moveTo(x,y);});paint.stroke();const sec=Math.floor((performance.now()-started)/1000);timer.textContent=Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0');if(performance.now()-started>=MAX_SECONDS*1000-500){stop(false);return;}frame=requestAnimationFrame(draw);}draw();
   for(const track of stream.getTracks())track.onended=()=>{if(rec===session)stop(true);};
   recorder.ondataavailable=e=>{if(e.data.size){bytes+=e.data.size;chunks.push(e.data);if(bytes>MAX_BYTES&&rec===session){notice('录音过大，请缩短后重试');stop(true);}}};
   recorder.onerror=()=>{session.cancelled=true;notice('录音中断，请重试');stop(true);};
   recorder.onstop=async()=>{
    const elapsed=(performance.now()-started)/1000;if(session.cancelled||account!==generation)return;if(elapsed<0.5||!bytes||bytes>MAX_BYTES){notice('录音太短，请再说一次');return;}
    const key=c.key,d={key,blob:new Blob(chunks,{type:recorder.mimeType}),created:Date.now(),seconds:elapsed,uploadKey:crypto.randomUUID()};drafts.set(key,d);
    try{await persist(d);}catch(e){notice(e.message);d.problem=e.message;}if(current(c))preview(c,d);
   };
   recorder.start(200);
  }catch(e){stop(true);if(current(c))notice(e.name==='NotAllowedError'?'麦克风未授权，请在系统或浏览器设置中允许':'无法开始录音，请检查麦克风');}
 }
 async function mount(root,host){
  const composer=root.querySelector('.composer'),form=composer?.querySelector('form');if(!form||form.dataset.voiceMounted)return;
  if(context?.composer!==composer)leave();const c={...host,root,composer,form,urls:[],mode:false};context=c;form.dataset.voiceMounted='true';
  composer.classList.add('voice-composer');const tools=node('div',null,'composer-tools');const attach=form.querySelector('[data-action=attach]'),send=form.querySelector('.send'),mic=button('',()=>{
   if(!c.key){notice('正在确认账号，请稍后');return;}const d=drafts.get(c.key);if(d)preview(c,d);else showHold(c);
  },'voice-mic');mic.innerHTML=icon;mic.setAttribute('aria-label','语音输入');if(attach){attach.setAttribute('aria-label','添加附件');tools.append(attach);}const spacer=node('span');tools.append(spacer,mic);if(send)tools.append(send);form.append(tools);c.voice=node('div',null,'voice-input');composer.append(c.voice);
  let owner;try{const status=await c.api('/voice-input/status');if(!current(c))return;owner=status.owner_id;try{sessionStorage.setItem(ownerKey,owner);}catch{/* No identity fallback when session storage is unavailable. */}}
  catch{try{owner=sessionStorage.getItem(ownerKey);}catch{/* Fail closed without a known account. */}}
  if(!current(c))return;if(!owner){mic.disabled=true;mic.title='连接后可录音；已有草稿不会删除';return;}
  c.key=owner+':'+c.cid;try{const old=drafts.get(c.key)||(await store('getAll')).find(d=>d.key===c.key&&Date.now()-d.created<TTL);if(!current(c))return;if(old){drafts.set(c.key,old);preview(c,old);}}catch(e){notice(e.message);}
 }
 function attachment(a,{api,messageId=''}){
  const key=messageId+':'+a.id;if(audioViews.has(key))return audioViews.get(key);
  const box=node('div',null,'user-voice'),audio=node('audio');audio.preload='none';audio.src=a.content_url;audio.setAttribute('aria-label','播放用户语音');box.append(player(audio,Number(a.duration_seconds||a.metadata?.duration_seconds)||undefined,'播放用户语音'));
  const row=box.firstElementChild,toggle=iconButton('查看文字',icons.transcript,()=>{},'voice-transcript-button'),fold=node('div',null,'voice-transcript user-voice-transcript');fold.id='user-voice-text-'+a.id+'-'+messageId;fold.hidden=true;toggle.setAttribute('aria-controls',fold.id);toggle.setAttribute('aria-expanded','false');row.prepend(toggle);box.append(fold);let loaded=false,loading=false;
  audioViews.set(key,box);if(audioViews.size>64){const oldest=audioViews.keys().next().value;audioViews.get(oldest)?.querySelector('audio')?.pause();audioViews.delete(oldest);}
  toggle.onclick=async()=>{
   const open=fold.hidden;fold.hidden=!open;toggle.setAttribute('aria-expanded',String(open));
   if(!open||loaded||loading)return;loading=true;const stamp=generation;fold.replaceChildren(node('p','正在读取…'));fold.setAttribute('aria-busy','true');
   try{
    const r=await api('/attachments/'+encodeURIComponent(a.id)+'/voice-input');if(stamp!==generation||!box.isConnected)return;
    const text=r.status==='ready'&&r.text?r.text:r.status==='processing'?'转写处理中，请稍后重试':r.status==='failed'?'转写未完成，录音仍可播放':'暂无可用转写';fold.replaceChildren(node('p',text));
    if(r.status==='ready'&&r.tone_status==='available'&&(r.tone?.emotion||r.tone?.hint)){const tone=node('small','语气 · '+[r.tone.emotion,r.tone.hint].filter(Boolean).join(' · '));fold.append(tone);}
    loaded=r.status==='ready';
   }catch{if(stamp===generation&&box.isConnected)fold.replaceChildren(node('p','转写暂不可用，请稍后重试'));}
   finally{loading=false;fold.removeAttribute('aria-busy');}
  };return box;
 }
 function clear(){generation++;try{sessionStorage.removeItem(ownerKey);}catch{/* No stored identity. */}leave();for(const box of audioViews.values())box.querySelector('audio')?.pause();audioViews.clear();drafts.clear();void store('clear').catch(()=>{});}
 function interrupt(){if(rec||stream){stop(true);notice('录音已停止，未发送');}else permissionSeq++;}
 for(const name of ['pointerdown','click'])document.addEventListener(name,e=>{if(rec&&!e.target.closest?.('.voice-hold')){e.preventDefault();e.stopImmediatePropagation();}},true);
 document.addEventListener('keydown',e=>{if(rec&&!['Escape',' ','Enter'].includes(e.key)){e.preventDefault();e.stopImmediatePropagation();}},true);
 window.addEventListener('pagehide',interrupt);window.addEventListener('blur',interrupt);document.addEventListener('visibilitychange',()=>{if(document.hidden)interrupt();});document.addEventListener('keydown',e=>{if(e.key==='Escape'&&(rec||mask)){stop(true);e.preventDefault();}});
 window.YanlanVoiceInput={mount,leave,clear,attachment,closeTop:()=>{if(rec||mask){stop(true);return true;}if(context?.mode){textMode(context);return true;}return false;}};
})();
