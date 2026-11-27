/* Visible-message acknowledgements, not activity heartbeats. No bodies in cursors or badges. */
(()=>{'use strict';const ack=new Map(),noticed=new Map();let route={},busy=false,available=true,observer;const started=Date.now();
 const host=()=>window.YanlanDiaryLive;
 function active(){return !document.hidden&&host()?.isAuthenticated()&&(!window.YanlanNative||window.YanlanNative.isReady());}
 function reset(){ack.clear();noticed.clear();observer?.disconnect();available=true;}
 async function seen(cid,seq){if(!active()||!available||!Number.isSafeInteger(seq)||seq<=(ack.get(cid)||0))return;try{const epoch=host().accountEpoch();const r=await host().api('/android-push/read/'+encodeURIComponent(cid),{method:'PUT',body:{seq}});if(epoch!==host().accountEpoch())return;ack.set(cid,Math.max(ack.get(cid)||0,Number(r.read_seq)));window.YanlanNative?.markRead?.(cid,Number(r.read_seq));}catch(e){if(e.status===404)available=false;}}
 function rendered(r){route=r;observer?.disconnect();if(!active()||r.page!=='chat'||host().flowRunning(r.cid))return;
  const messages=host().state.conversations.find(c=>c.id===r.cid)?.messages||[];
  const currentObserver=new IntersectionObserver(entries=>{
   const visible=entries.filter(e=>e.isIntersecting&&e.intersectionRatio===1);
   if(!visible.length)return;
   setTimeout(()=>{
    if(observer!==currentObserver||route.page!=='chat'||route.cid!==r.cid||!active())return;
    let seq=0;
    for(const {target} of visible){
     if(!target.isConnected)continue;
     const rect=target.getBoundingClientRect();
     if(rect.top>=0&&rect.bottom<=innerHeight)seq=Math.max(seq,Number(target.dataset.readSeq));
    }
    if(seq)void seen(r.cid,seq);
   },500);
  },{threshold:1});
  observer=currentObserver;
  for(const m of messages){if(m.role!=='assistant'||!Number.isSafeInteger(m.seq)||m.pending)continue;const article=document.querySelector('[data-message="'+CSS.escape(m.id)+'"]');if(!article)continue;let marker=article.querySelector('.read-marker');if(!marker){marker=document.createElement('span');marker.className='read-marker';marker.setAttribute('aria-hidden','true');article.append(marker);}marker.dataset.readSeq=String(m.seq);observer.observe(marker);}
 }
 function shouldRemind(cid,seq){if(!Number.isSafeInteger(seq))return true;if(seq<=(ack.get(cid)||0)||seq<=(noticed.get(cid)||0))return false;noticed.set(cid,seq);return true;}
 async function poll(){if(!active()||busy||!available)return;busy=true;const epoch=host().accountEpoch();try{const result=await host().api('/android-push/unread');if(epoch!==host().accountEpoch())return;document.querySelectorAll('.unread-badge').forEach(b=>b.remove());for(const row of result.conversations||[]){
  const c=host().state.conversations.find(c=>c.id===row.conversation_id);if(c)c.unread=row.unread;
  for(const el of document.querySelectorAll('[data-action="open-chat"][data-id]'))if(el.dataset.id===row.conversation_id){let b=el.querySelector('.unread-badge');if(!b){b=document.createElement('small');b.className='unread-badge';el.append(b);}b.textContent=String(row.unread);b.setAttribute('aria-label',row.unread+' 条未读消息');}
  const maxLoadedSeq=c?.messages?.reduce((mx,m)=>Number.isSafeInteger(m.seq)?Math.max(mx,m.seq):mx,0)||0;
  const visibleNeedsRefresh=route.page==='chat'&&route.cid===row.conversation_id&&Number.isSafeInteger(row.last_message_seq)&&row.last_message_seq>maxLoadedSeq&&!host().flowRunning(route.cid);
  if(visibleNeedsRefresh){await host().refreshVisibleChat(route.cid);await new Promise(r=>setTimeout(r,800));}
  if(row.last_message_seq<=(ack.get(row.conversation_id)||0)||row.last_message_seq<=(noticed.get(row.conversation_id)||0)||Date.parse(row.latest_at)<started)continue;
  if(!visibleNeedsRefresh&&route.page==='chat'&&route.cid===row.conversation_id){if(!host().flowRunning(route.cid)){await host().refreshVisibleChat(route.cid);await new Promise(r=>setTimeout(r,800));}}
  if(shouldRemind(row.conversation_id,row.last_message_seq)&&host().notificationPreference()!==false)window.YanlanStatus?.notice('有一条新的伙伴消息',{label:'查看',run:()=>void host().nativeOpenNotification({conversation_id:row.conversation_id,agent_id:row.agent_id})});
 }}catch(e){if(e.status===404)available=false;}finally{busy=false;}}
 setInterval(()=>void poll(),15000);document.addEventListener('visibilitychange',()=>{if(active()){rendered(route);void poll();}});
 window.YanlanNewMessages={rendered,reset,poll,shouldRemind,isRead:(cid,seq)=>Number.isSafeInteger(seq)&&seq<=(ack.get(cid)||0)};
})();
