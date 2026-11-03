// Native-only notification settings. Tokens, renewal credentials and cookies never enter this module.
export function notifications(plugin,host){
 const pending=new Set();
 async function handle(eventId,open=false){
  if(!eventId||pending.has(eventId)||!host.ready())return;
  pending.add(eventId);
  try{
   const {event}=await plugin.pushEvent({eventId,opened:open});
   if(!host.ready())return;
   if(event.already_read&&!open)return;
   if(event.source==='test'){host.message('测试通知已收到');if(open)await plugin.pushConsume({eventId});return;}
   if(open){await window.YanlanDiaryLive.nativeOpenNotification(event);await plugin.pushConsume({eventId});}
   else {if(window.YanlanDiaryLive.nativeContext()?.cid===event.conversation_id){await window.YanlanDiaryLive.refreshVisibleChat?.(event.conversation_id);await new Promise(r=>setTimeout(r,800));if(window.YanlanNewMessages?.isRead(event.conversation_id,event.last_message_seq))return;}if(window.YanlanNewMessages&&!window.YanlanNewMessages.shouldRemind(event.conversation_id,event.last_message_seq))return;host.message('有一条新的伙伴消息',{label:'查看',run:()=>void handle(eventId,true)});}
  }catch{host.message('通知暂未同步，聊天记录仍保留在云端');}
  finally{pending.delete(eventId);}
 }
 async function afterConnect(){
  try{await plugin.pushFlush();const {eventId}=await plugin.pushPending();if(eventId)await handle(eventId,true);}catch{/* Old backend/configuration cannot block normal chat. */}
 }
 async function settings(){
  const sheet=document.getElementById('sheet'),body=document.getElementById('sheet-body');document.getElementById('sheet-title').textContent='消息通知';body.replaceChildren();
  let state;
  try{state=await plugin.pushStatus();}catch{body.textContent='通知状态暂时不可用';sheet.showModal();return;}
  const note=document.createElement('p');note.className='fineprint';note.setAttribute('role','status');body.append(note);
  const status=()=>note.textContent=!state.enabled&&state.serverUnregisterPending?'本机已关闭 · 联网后注销云端登记':!state.firebaseConfigured?'尚未配置 Firebase 客户端':!state.permission?'尚未允许系统通知':state.serverReady===false?'云端推送服务尚未就绪 · 普通聊天不受影响':state.registered?'本机已注册 · 投递时间受网络与系统限制':'本机尚未注册推送';status();
  const row=document.createElement('label');row.className='switch paper-switch-row';row.textContent='新消息通知';
  const toggle=document.createElement('input');toggle.type='checkbox';toggle.checked=!!state.enabled;row.append(toggle);body.append(row);
  window.YanlanPencilSwitch?.enhance(body);
  const privacy=window.YanlanSettings.choice(body,'通知内容',[['hidden','隐藏名称和内容'],['name','仅显示伙伴名称'],['preview','名称和短预览']],state.privacy||'hidden');
  let busy=false;
  async function save(){
   if(busy)return;busy=true;toggle.disabled=true;
   try{
    if(toggle.checked){const permission=await plugin.pushPermission();if(!permission.granted)throw Error('系统通知权限未开启');}
    state=await plugin.pushConfigure({enabled:toggle.checked,privacy:privacy.value});status();
   }catch{try{state=await plugin.pushStatus();}catch{/* Keep last observed state when status itself is unavailable. */}note.textContent=state.firebaseConfigured?'尚未保存；请检查通知权限、网络及后端配置':'此安装包尚未配置 Firebase，普通聊天不受影响';toggle.checked=!!state.enabled;privacy.value=state.privacy||'hidden';}
   finally{busy=false;toggle.disabled=false;window.YanlanPencilSwitch?.sync(toggle);}
  }
  toggle.onchange=()=>void save();privacy.addEventListener('change',()=>void save());
  host.button(body,'申请通知权限',async()=>{const p=await plugin.pushPermission();note.textContent=p.granted?'系统通知权限已开启':'权限未开启，可到系统设置修改';});
  host.button(body,'测试系统通知',async()=>{await plugin.pushTest();note.textContent='测试已排队 · 不启动 AI，不代表手机已显示';});
  sheet.showModal();
 }
 return{handle,afterConnect,settings};
}
