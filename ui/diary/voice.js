/* Voice audio is user-initiated, authenticated and ephemeral in browser memory. */
(()=>{'use strict';let api,ui,audio=null,active=null,scope=null;const opened=new Set(),cache=new Map(),polls=new Map();
 const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
 function stop(){const previous=audio;audio=null;active=null;if(previous){previous.onplay=previous.onpause=previous.onended=previous.onerror=null;previous.pause();previous.removeAttribute('src');previous.load();}paintPlaying();}
 function clear(){stop();opened.clear();cache.clear();for(const p of polls.values())clearTimeout(p);polls.clear();}
 function paintPlaying(){for(const b of document.querySelectorAll('[data-voice-id]')){const playing=b.dataset.voiceId===active&&audio&&!audio.paused;b.classList.toggle('playing',!!playing);b.setAttribute('aria-label',playing?'暂停语音':'播放语音');b.querySelector('[data-play]')?.setAttribute('d',playing?'M10 8v16M21 8v16':'M11 7l14 9-14 9z');}}
 function poll(message){if(polls.has(message)||!api)return;polls.set(message,setTimeout(async()=>{polls.delete(message);if(!document.querySelector(`[data-message="${CSS.escape(message)}"]`))return;try{const d=await api('/messages/'+encodeURIComponent(message)+'/voice');cache.set(message,d.segments);if(cache.size>150)cache.delete(cache.keys().next().value);const current=ui?.state.conversations.find(c=>c.id===ui.route().cid)?.messages.find(m=>m.id===message);if(current){current.voiceSegments=current.voiceSegments?.map(s=>s.id?d.segments.find(v=>v.id===s.id)??s:s)??d.segments;ui.paint(ui.route().cid);}if(d.segments.some(s=>s.kind==='voice'&&['pending','processing'].includes(s.status)))poll(message);}catch{/* Offline: keep source text and retry only while this message is visible. */poll(message);}},1500));}
 function render(root,raw,segments,streaming,textRender,message,stickers){
  if(!root)return;if(!segments?.length||!segments.some(s=>s.kind==='voice'&&s.status!=='failed')){if(root.dataset.voiceSegments){window.YanlanPaperStream?.reset?.(root);root.replaceChildren();delete root.dataset.voiceSegments;}textRender(root,raw,streaming);return;}
  const latest=cache.get(message);if(latest)segments=segments.map(s=>s.id?latest.find(v=>v.id===s.id)??s:s);
  if(!root.dataset.voiceSegments||root.classList.contains('has-sticker-segments')){root.classList.remove('has-sticker-segments');delete root.dataset.stickerRenderSig;window.YanlanPaperStream?.reset?.(root);root.replaceChildren();root.dataset.voiceSegments='true';}
  const retained=new Set();let position=0;
  for(const s of segments){let group=[...root.children].find(n=>n.dataset.segment===String(s.index));if(!group){group=el('div');group.dataset.segment=String(s.index);}retained.add(group);if(root.children[position]!==group)root.insertBefore(group,root.children[position]||null);position++;
   if(s.kind!=='voice'||s.status==='failed'){if(group.dataset.kind!=='text'){group.replaceChildren(el('div',undefined,'voice-text'));group.dataset.kind='text';}const rendered=window.YanlanStickers?.renderMessageBody(group.firstChild,{id:message,role:'assistant',text:s.text,stickerSegments:stickers?.get(s.index)},streaming,textRender);
    if(!rendered)textRender(group.firstChild,s.text,streaming,undefined,message);
    continue;}
   const transcriptStickers=stickers?.get(s.index);
   const signature=JSON.stringify([s,transcriptStickers]);if(group.dataset.signature===signature)continue;group.dataset.signature=signature;group.dataset.kind='voice';group.replaceChildren();
   const row=el('div',undefined,'voice-row'),pending=s.status!=='ready',button=el('button',undefined,'voice-capsule');button.type='button';button.disabled=pending;button.dataset.voiceId=s.id||'';button.setAttribute('aria-label',pending?'语音生成中':'播放语音');
   const basePx=Math.round(Math.min(300,132+Math.sqrt((s.duration_ms||0)/1000)*20));
   button.style.setProperty('--voice-width',(basePx/16).toFixed(3)+'em');
   button.innerHTML='<svg viewBox="0 0 32 32" aria-hidden="true"><path data-play d="M11 7l14 9-14 9z"/></svg><span class="voice-wave" aria-hidden="true">'+Array.from({length:11},(_,i)=>`<i style="--bar:${((9+(i*7)%15)/16).toFixed(3)}em;--delay:${i*45}ms"></i>`).join('')+'</span>';
   button.append(el('span',pending?'语音生成中…':Math.floor(s.duration_ms/60000)+':'+String(Math.floor(s.duration_ms/1000)%60).padStart(2,'0'),'voice-duration'));
   button.onclick=()=>{if(!s.content_url||!/^\/api\/v1\/voice-media\/[a-f0-9]{64}$/.test(s.content_url))return;if(active===s.id&&audio){if(audio.paused)audio.play().catch(()=>stop());else audio.pause();paintPlaying();return;}stop();audio=new Audio(s.content_url);audio.preload='none';active=s.id;audio.onplay=audio.onpause=paintPlaying;audio.onended=()=>{active=null;paintPlaying();};audio.onerror=()=>{stop();ui?.notice('这段语音暂时无法播放，可以查看文字');};audio.play().catch(()=>stop());};
   const toggle=el('button',undefined,'voice-transcript-button');toggle.type='button';toggle.setAttribute('aria-label','查看文字');toggle.setAttribute('aria-expanded',String(opened.has(s.id)));toggle.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5q7-1 14 0v12l-5 3v-3H5zM8 9h8M8 12h6"/></svg>';
   const transcript=el('div',s.text,'voice-transcript');transcript.hidden=!opened.has(s.id);transcript.id='voice-text-'+s.id;toggle.setAttribute('aria-controls',transcript.id);toggle.onclick=()=>{const open=!opened.has(s.id);if(open)opened.add(s.id);else opened.delete(s.id);transcript.hidden=!open;toggle.setAttribute('aria-expanded',String(open));};row.append(button,toggle);group.append(row,transcript);
   if(transcriptStickers)window.YanlanStickers.renderMessageBody(transcript,{id:message,role:'assistant',text:s.text,stickerSegments:transcriptStickers},false);
  }
  for(const child of [...root.children])if(!retained.has(child))child.remove();
  paintPlaying();if(segments.some(s=>s.kind==='voice'&&['pending','processing'].includes(s.status)))poll(message);
 }
 async function settings(root,partner,providerDirectory){
  const [config,connections]=await Promise.all([api('/agents/'+encodeURIComponent(partner)+'/voice'),providerDirectory ?? api('/provider-connections')]);if(!root.isConnected)return;
  const box=el('section',undefined,'voice-settings form');root.append(box);
  const providers=connections.provider_connections.filter(c=>['elevenlabs','fish-audio'].includes(c.provider)&&c.enabled),note=el('p','','inline-status');let version=config.version,pending=Promise.resolve();
  const current=providers.find(c=>c.id===config.connection_id);
  const provider=window.YanlanSettings.choice(box,'语音提供商',[['elevenlabs','ElevenLabs'],['fish-audio','Fish Audio']],current?.provider||'elevenlabs');
  const body=window.YanlanSettings.fold(box,'音色 ID'),label=el('label'),input=el('input');input.setAttribute('aria-label','音色 ID');input.value=config.voice_id||'';input.maxLength=160;input.autocomplete='off';label.append(input);body.append(label);box.append(note);
  function save(){const value=input.value.trim(),items=providers.filter(c=>c.provider===provider.value),id=items.find(c=>c.id===config.connection_id)?.id||items[0]?.id;
   if(value&&!id){note.textContent='请先在模型与链接添加对应语音连接';return;}
   pending=pending.then(async()=>{try{const result=await api('/agents/'+encodeURIComponent(partner)+'/voice',{method:'PUT',body:{connection_id:id||null,voice_id:value,version}});version=result.version;config.connection_id=result.connection_id;note.textContent='已保存';}catch(e){note.textContent=e.message;}});
  }
  input.addEventListener('change',save);provider.onchange=()=>{input.value='';save();};
 }
 window.YanlanVoice={render,settings,stop,clear,configure(host){api=host.api;ui=host.ui;const next=ui.route().cid||null;if(scope!==next){stop();scope=next;}}};
 new MutationObserver(()=>{if(document.body?.dataset.nativeLocked==='true'){clear();return;}if(active&&!document.querySelector('[data-voice-id="'+CSS.escape(active)+'"]')?.getClientRects().length)stop();}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-native-locked','hidden']});
 document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
})();
