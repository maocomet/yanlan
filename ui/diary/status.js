/* One paper notice layer for Web and native. Connection state is observed, never inferred from navigator.onLine. */
(()=>{'use strict';let connection='unknown',stamp=null,toast=null,critical=null,timer=null;const pending=new Set();
 const drawings={connected:'M4 17h15c6 0 6-9 0-9-2-7-11-7-13-1-6-1-8 9-2 10m5-5 3 3 6-6',offline:'M4 17h15c6 0 6-9 0-9-2-7-11-7-13-1-6-1-8 9-2 10M4 3l20 21'};
 function paint(){
  const connected=connection==='connected';
  const syncError=connection==='sync-error';
  const canReconnect=(connection==='offline'||syncError)&&window.YanlanNative?.isReady();
  for(const b of document.querySelectorAll('[data-cloud-status]')){
   b.dataset.state=connection;
   b.innerHTML=`<svg viewBox="0 0 28 28" aria-hidden="true"><path d="${connected?drawings.connected:drawings.offline}"/></svg>`;
   const label=connected?'云端已连接':connection==='checking'?'正在核对云端连接':syncError?'云端会话已验证，同步未完成':'离线或尚未连接';
   b.setAttribute('aria-label',canReconnect?label+'，可重新连接':label);
   b.title=label+(stamp?' · 最近成功连接 '+new Date(stamp).toLocaleString():'');
   b.onclick=()=>notice(b.title,canReconnect?{label:'重新连接',run:()=>void window.YanlanDiaryLive?.nativeReconnect()}:null);
  }
 }
 function layer(){let n=document.getElementById('notice');if(!n){n=document.createElement('div');n.id='notice';document.body.append(n);}const parent=document.body.dataset.nativeLocked==='true'?document.body:document.querySelector('dialog[open]')||document.body;if(n.parentElement!==parent)parent.append(n);n.setAttribute('role','status');n.setAttribute('aria-live','polite');return n;}
 function render(){const n=layer();n.replaceChildren();const value=critical||toast|| (pending.size?{text:'正在打开…'}:null);n.classList.toggle('visible',!!value);if(!value)return;n.append(document.createTextNode(value.text));if(value.action){const b=document.createElement('button');b.type='button';b.textContent=value.action.label;b.onclick=value.action.run;n.append(b);}}
 function notice(text,action,options={}){clearTimeout(timer);if(options.persistent)critical={text,action};else toast={text,action};render();if(!options.persistent)timer=setTimeout(()=>{toast=null;render();},options.duration??3500);}
 function opening(){const token={};let visible=false;const t=setTimeout(()=>{visible=true;pending.add(token);render();},150);return()=>{clearTimeout(t);if(visible)pending.delete(token);render();};}
 function set(state){connection=state;if(state==='connected')stamp=new Date().toISOString();paint();}
 window.addEventListener('offline',()=>set('offline'));
 window.addEventListener('online',()=>set('checking'));
 window.YanlanStatus={notice,opening,set,paint,dismiss(){clearTimeout(timer);critical=null;toast=null;render();},snapshot:()=>({connection,lastSync:stamp})};
})();
