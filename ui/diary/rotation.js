/* Authenticated ephemeral views: never store transcripts, proposal bodies or Skill documents. */
(()=>{
 'use strict';
 const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
 const btn=(text,run,cls='quiet')=>{const b=el('button',text,cls);b.type='button';b.onclick=run;return b;};
 function modal(overlay,paper){const previous=document.activeElement;const close=()=>{overlay.remove();if(previous?.isConnected)previous.focus();};overlay.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();close();}if(e.key==='Tab'){const nodes=[...paper.querySelectorAll('button,input,textarea,select,[tabindex]')].filter(n=>!n.disabled);const first=nodes[0],last=nodes.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}});return close;}
 const path=id=>'/agents/'+encodeURIComponent(id);
 const notes=root=>{const n=el('p','','inline-status');n.setAttribute('role','status');root.append(n);return n;};
 const error=(status,e)=>{if(status.isConnected)status.textContent=e.userMessage||e.message||'操作未完成，请重试';};
 const toggle=(checked,label)=>{const l=el('label',label,'switch'),i=document.createElement('input');i.type='checkbox';i.checked=checked;i.setAttribute('aria-label',label);l.append(i);return{label:l,input:i};};
 const epochDescription=epoch=>epoch?'当前周期开始：'+beijing(epoch.created_at)+' · 固定历史 '+epoch.basis_message_count+' 条':'尚未轮换：仍使用现有聊天上下文';
 const beijing=value=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
 const labels={queued:'等待整理',waiting:'等待安全边界',running:'整理进行中',retry_wait:'稍后重试',completed:'整理完成',no_new_chat:'无新增聊天，正常完成',failed:'整理失败，原周期保留',cancelled:'已取消'};
 const stages={freezing:'冻结聊天范围',waiting_cross_midnight_round:'等待跨午夜回复结束',waiting_chat_submission:'等待当前发送或回复结束',waiting_provider_capacity:'等待模型容量',summarizing_chunk:'分段整理',synthesizing_proposals:'综合记忆建议',persisting_proposals:'保存审核提案',rotated:'已建立新周期',covered_by_current_epoch:'范围已由当前周期覆盖',no_new_chat:'无新增聊天',queued:'排队中',range_frozen:'范围已冻结',cancelling:'正在取消',reviewing_context:'阶段性回顾',waiting_existing_maintenance:'等待原运行结束'};
 async function list(root,id,host){return detail(root,id,host);}
 async function local(root,id,host){
  const placeholder=root.querySelector('[data-local-rotation]');
  if(host.view?.error)return;
  const data=host.view?.data??await host.api(path(id)+'/rotation');if(!root.isConnected)return;
  let row,t;
  if(placeholder?.hasAttribute('data-rotation-ready')){row=placeholder;t={input:row.querySelector('input')};}
  else {row=el('div',undefined,'permission-row rotation-task-row');const label=btn('上下文轮换',()=>host.ui.go('rotation-detail',{pid:id}),'resource-name');t=toggle(!!data.config.auto_enabled,'');row.append(label,t.label);if(placeholder)placeholder.replaceWith(row);else(root.querySelector('.permission-list')||root).append(row);}
  const status=notes(root);window.YanlanPencilSwitch?.enhance(row);t.input.setAttribute('aria-label','自动上下文轮换');
  t.input.onchange=async event=>{event.stopPropagation();const wanted=t.input.checked;t.input.disabled=true;try{const saved=await host.api(path(id)+'/rotation',{method:'PUT',body:{auto_enabled:wanted,expected_binding_revision:data.config.binding_revision}});data.config=saved.config;t.input.checked=!!saved.config.auto_enabled;status.textContent='';}catch(e){t.input.checked=!wanted;error(status,e);}finally{t.input.disabled=false;window.YanlanPencilSwitch?.enhance(row);}};
 }
 async function detail(root,id,host){
  let data=await host.api(path(id)+'/rotation');if(!root.isConnected)return;
  root.replaceChildren();root.classList.add('paper-settings');const status=notes(root),saved=el('p','','fineprint'),state=el('p','','fineprint'),progressText=el('p','','fineprint'),progress=el('progress');progress.setAttribute('aria-label','当前周期消息条数');
  root.append(state,progressText,progress);
  const form=el('form',undefined,'rotation-form');form.onsubmit=e=>e.preventDefault();
  const select=(name,label,options,value)=>{const n=window.YanlanSettings.choice(form,label,[['','未选择'],...options.map(o=>[o.id,o.title||o.name])],value||'');n.dataset.field=name;return n;};
  const conversation=select('conversation_id','绑定对话框',data.conversations.map(c=>({...c,title:c.title+' · …'+c.id.slice(-6)})),data.config.conversation_id),skill=select('skill_id','整理 Skill',data.skills,data.config.skill_id);
  const intervalRow=el('label','每新增','rotation-interval'),interval=el('input');interval.type='number';interval.inputMode='numeric';interval.min='1';interval.max='9970';interval.step='1';interval.value=String((data.config.message_interval??130)-30);interval.setAttribute('aria-label','轮换间隔（新增消息条数）');const intervalValue=el('span');intervalValue.append(interval,el('span','条轮换','fineprint'));intervalRow.append(intervalValue);form.append(intervalRow);
  const save=btn('保存设置',async()=>{
   const changed=conversation.value!==(data.config.conversation_id||'');
   if(changed&&!(await confirmBinding()))return;
   save.disabled=true;try{data=await host.api(path(id)+'/rotation',{method:'PUT',body:{conversation_id:conversation.value||null,skill_id:skill.value||null,message_interval:Number(interval.value)+30,expected_binding_revision:data.config.binding_revision}});status.textContent='已保存';paint();dirty();}catch(e){error(status,e);}finally{save.disabled=false;syncRunButton();}
  },'primary');
  let lastActive=false,runningNow=false;
  const runNow=btn('立即轮换',async()=>{
   if(runningNow)return;
   runningNow=true;syncRunButton();status.textContent='正在发起手动轮换…';
   try{
    const res=await host.api(path(id)+'/rotation/run',{method:'POST',body:{expected_conversation_id:data.config.conversation_id,expected_binding_revision:data.config.binding_revision}});
    status.textContent=res.message||(res.no_new_chat?'当前周期暂无新的聊天内容，无需轮换':'已发起手动上下文轮换');
    if(res.ok){await refreshRuns();}
   }catch(e){error(status,e);}finally{runningNow=false;syncRunButton();}
  },'quiet');
  const syncRunButton=()=>{
   const formChanged=conversation.value!==(data.config.conversation_id||'')||skill.value!==(data.config.skill_id||'')||Number(interval.value)+30!==(data.config.message_interval??130);
   const configured=Boolean(data.saved_binding?.id&&data.config.skill_id);
   runNow.disabled=runningNow||lastActive||!configured||formChanged;
  };
  const dirty=()=>{const changed=conversation.value!==(data.config.conversation_id||'')||skill.value!==(data.config.skill_id||'')||Number(interval.value)+30!==(data.config.message_interval??130);save.disabled=!changed;if(changed)status.textContent='尚未保存';syncRunButton();};conversation.onchange=skill.onchange=dirty;interval.oninput=dirty;
  async function confirmBinding(){return new Promise(resolve=>{const overlay=el('div',undefined,'rotation-confirm'),card=el('section',undefined,'rotation-confirm-card');card.setAttribute('role','dialog');card.setAttribute('aria-modal','true');card.setAttribute('aria-label','确认绑定对话框');card.append(el('h2','更换轮换对话？'),el('p','仅更换绑定，不删除旧聊天。自动整理会使用模型额度。'));const close=modal(overlay,card);const answer=v=>{close();resolve(v);};card.append(btn('取消',()=>answer(false)),btn('确认保存',()=>answer(true),'primary'));overlay.append(card);root.append(overlay);overlay.addEventListener('keydown',e=>{if(e.key==='Escape')answer(false);});card.querySelector('button')?.focus();});}
  function paint(){progressText.textContent=`${(data.observation?.new_message_count??0).toLocaleString()} / ${((data.config.message_interval??130)-30).toLocaleString()} 条新增消息`;saved.textContent=data.saved_binding?'当前对话：'+data.saved_binding.title+' · …'+data.saved_binding.short_id:'尚未绑定对话框';state.textContent=(data.config.auto_enabled?'自动轮换已开启':'自动轮换已关闭')+' · '+epochDescription(data.epoch);const o=data.observation;progress.max=(data.config.message_interval??130)-30;progress.value=Math.min(o?.new_message_count||0,progress.max);const windowSourceText=o?({'official-model-reference':'官方资料','claude-model-reference':'Claude 标准窗口','model-metadata':'提供商元数据','explicit-configuration':'手动设置','conservative-fallback':'保守预算，真实窗口未知'})[o.window_source]||'来源未知':'';technical.textContent=o?(o.source==='kiro-context-usage-percent'&&o.context_usage_percent!=null?`当前 Kiro 上下文占用 ${o.context_usage_percent}%（安全线 ${o.context_usage_threshold_percent??70}%），模型窗口 ${o.window_tokens??'未知'}（${windowSourceText}），可用输入预算 ${o.input_budget??'未知'}`:`当前约 ${o.tokens} Token（${o.source==='claude-message-usage'?'最近一次 Claude 请求输入＋输出':'服务端估算，含工具声明'}），窗口安全线 ${o.threshold} Token；模型窗口 ${o.window_tokens??'未知'}（${windowSourceText}），可用输入预算 ${o.input_budget??'未知'}`):'尚无已完成回复，暂不能估算上下文';if(o?.upstream_input_reference!=null)technical.textContent+='；上游本轮输入 '+o.upstream_input_reference+' Token（汇总参考，不作触发依据；新回复后可采集独立请求用量）';if(o?.blocked_reason==='configuration_unavailable')technical.textContent+='；整理配置暂不可用，请检查记忆、模型和 Skill 授权。';if(o?.blocked_reason==='retained_basis_at_threshold')technical.textContent+='；固定保留历史已达到触发线，为避免反复整理扣费，本周期暂停自动触发。原历史保留。';if(o?.truncated_before_trigger)technical.textContent+='；此前请求已有截断记录，整理不会假称拥有缺失内容';syncRunButton();}
  const actions=el('div',undefined,'rotation-actions');actions.append(save,runNow);form.append(actions);root.append(form);const details=window.YanlanSettings.fold(root,'运行详情'),technical=el('p','','fineprint');details.append(saved,technical);const links=el('nav',undefined,'rotation-links');links.setAttribute('aria-label','轮换记录与审核');links.append(btn('去湖泊审核'+(data.pending_count?' · '+data.pending_count:''),()=>host.ui.go('memory-lake',{pid:id})),btn('查看完整历史',()=>host.ui.go('rotation-runs',{pid:id})));root.append(links);
  const history=window.YanlanSettings.fold(root,'最近整理');paint();dirty();
  async function refreshRuns(){
   await runs(history,id,host,active=>{
    const becameIdle=lastActive&&!active;
    lastActive=active;syncRunButton();
    if(becameIdle)void host.api(path(id)+'/rotation').then(next=>{if(root.isConnected&&next.config.binding_revision===data.config.binding_revision){data=next;paint();}}).catch(e=>error(status,e));
   });
  }
  await refreshRuns();
 }
 async function runs(root,id,host,onIdle,before){
  const data=await host.api(path(id)+'/rotation/runs'+(before?'?before='+encodeURIComponent(before):''));if(!root.isConnected)return;if(!before)root.replaceChildren(el('h2','整理记录'));
  const status=notes(root);if(!data.runs.length)root.append(el('p','还没有整理记录。','fineprint'));let active=false;
  for(const r of data.runs){const d=el('details',undefined,'rotation-run'),mode=r.mode==='auto'?'自动上下文轮换':(r.mode==='manual'&&r.auto_v1)?'手动上下文轮换':r.mode==='midnight'?'旧午夜任务':'旧手动任务',title=el('summary',mode+' · '+(labels[r.status]||r.status));d.append(title,el('p',beijing(r.created_at)+' · '+(stages[r.stage]||r.stage),'fineprint'));
   const seconds=Math.max(0,Math.round((new Date(r.finished_at||Date.now())-new Date(r.created_at))/1000));d.append(el('p',(r.conversation_title||'历史对话')+' · '+(r.model||'旧版本未记录模型')+' · '+seconds+'秒','fineprint'));
   if(r.observation?.new_message_count!==undefined)d.append(el('p',r.observation.new_message_count+' / '+r.observation.new_message_interval+' 条新增消息'+(r.observation.trigger_reason==='context_window'?(r.observation.context_usage_percent!=null?` · 上下文占用 ${r.observation.context_usage_percent}% 提前整理`:' · 窗口保护提前整理'):''),'fineprint'));else if(r.observation?.message_count!==undefined)d.append(el('p',r.observation.message_count+' / '+r.observation.message_interval+' 条消息'+(r.observation.trigger_reason==='context_window'?' · 窗口保护提前整理':''),'fineprint'));else if(r.observation)d.append(el('p',r.observation.source==='kiro-context-usage-percent'&&r.observation.context_usage_percent!=null?`触发占用 ${r.observation.context_usage_percent}% · 安全线 ${r.observation.context_usage_threshold_percent??70}%`:'触发约 '+r.observation.tokens+' Token（'+(r.observation.source==='claude-message-usage'?'Claude 请求用量':'估算')+'） · 阈值 '+r.observation.threshold,'fineprint'));if(r.execution_mode)d.append(el('p',r.execution_mode==='claude-fork'?'独立 Claude Fork':r.execution_mode==='claude-rebuild'?'独立历史重建（安全 Fork 条件不足）':r.execution_mode==='kiro-rebuild'?'Kiro 独立重建维护上下文':'普通 API 独立维护上下文','fineprint'));
   d.append(el('p','提案 '+r.proposal_count+' 条 · 提案发布：'+(r.proposal_saved?'成功':'尚未完成')+' · 周期轮换：'+(r.rotation_saved?'成功':'未切换'),'fineprint'));
   if(r.error_code)d.append(el('p','失败阶段：'+(stages[r.stage]||r.stage)+' · '+(r.error_message||r.error_code),'fineprint'));for(const event of r.events||[]){d.append(el('p',beijing(event.at)+' · '+(stages[event.stage]||event.stage)+(event.error_code?' · '+event.error_code:''),'fineprint'));for(const tool of event.tools||[])d.append(el('p',tool.tool_name+' · '+tool.status+(tool.error_code?' · '+tool.error_code:''),'fineprint'));}
   const rowActions=el('div',undefined,'rotation-run-actions');
   rowActions.append(btn('查看记忆湖泊',()=>host.ui.go('memory-lake',{pid:id})));
   if(['queued','waiting','running','retry_wait'].includes(r.status)){active=true;rowActions.append(btn('取消本次整理',async()=>{try{await host.api(path(id)+'/rotation/runs/'+encodeURIComponent(r.id)+'/cancel',{method:'POST',body:{}});await runs(root,id,host,onIdle);}catch(e){error(status,e);}}));}
   if(['failed','cancelled'].includes(r.status)){const retryBtn=btn('重新轮换',async()=>{retryBtn.disabled=true;try{const res=await host.api(path(id)+'/rotation/run',{method:'POST',body:{retry_task_id:r.id}});status.textContent=res.message||'';if(res.ok)await runs(root,id,host,onIdle);}catch(e){error(status,e);}finally{retryBtn.disabled=false;}});rowActions.append(retryBtn);}
   d.append(rowActions);root.append(d);
  }
  if(active&&!before)setTimeout(()=>{if(root.isConnected)void runs(root,id,host,onIdle).catch(e=>error(status,e));},3000);onIdle?.(active);
  if(data.next_cursor){const more=btn('查看更早记录',async()=>{more.disabled=true;try{await runs(root,id,host,undefined,data.next_cursor);more.remove();}catch(e){more.disabled=false;error(status,e);}});root.append(more);}
 }
 const proposalTitle=p=>p.payload.title||p.payload.name||p.base_snapshot?.title||p.base_snapshot?.data?.name||'记忆';
 const kinds={create:['✦','新增'],append:['●','追加'],modify:['✧','修改'],delete:['◯','删除建议']};
 async function lake(root,id,host){
  root.replaceChildren();const status=notes(root),filter=window.YanlanSettings.choice(root,'提案类型',[['','全部类型'],...Object.entries(kinds).map(([key,v])=>[key,v[1]])],'');filter.setAttribute('aria-label','提案类型筛选');
  const scene=el('section',undefined,'memory-lake'),list=el('div',undefined,'lake-list');scene.setAttribute('aria-label','待审核记忆湖泊');const batches=el('nav',undefined,'lake-batches');batches.setAttribute('aria-label','湖泊分批');root.append(scene,batches,list);let items=[],cursor=null,batch=0,loadSequence=0;
  async function load(before){const sequence=++loadSequence;try{const data=await host.api(path(id)+'/memory-review?limit=40'+(filter.value?'&kind='+filter.value:'')+(before?'&before='+encodeURIComponent(before):''));if(!root.isConnected||sequence!==loadSequence)return;items=before?[...items,...data.proposals]:data.proposals;cursor=data.next_cursor;items.sort((a,b)=>window.YanlanMemoryLayout.hash(id+':lake:'+a.id)-window.YanlanMemoryLayout.hash(id+':lake:'+b.id));status.textContent='待审核 '+data.pending_count+' 条';render();}catch(e){if(sequence===loadSequence)error(status,e);}}
  function render(){scene.replaceChildren();batches.replaceChildren();list.replaceChildren();if(!items.length){scene.append(el('p','湖面很安静，还没有待审核的记忆。','lake-empty'));return;}
   const total=Math.ceil(items.length/12);batch=Math.max(0,Math.min(batch,total-1));const shown=items.slice(batch*12,(batch+1)*12),positions=window.YanlanMemoryLayout.scatter(id+':lake:v1',shown.map(p=>p.id),scene.clientWidth||320,350);
   for(const p of items){const dot=btn(kinds[p.kind][0],()=>void card(p),'lake-point lake-'+p.kind);dot.dataset.proposalId=p.id;dot.setAttribute('aria-haspopup','dialog');const xy=positions.get(p.id);dot.setAttribute('aria-label',kinds[p.kind][1]+'：'+proposalTitle(p));if(xy){dot.style.left=xy.x+'%';dot.style.top=xy.y+'%';scene.append(dot);}list.append(btn(kinds[p.kind][1]+' · '+proposalTitle(p),()=>void card(p),'row'));}if(total>1){const previous=btn('上一片湖面',()=>{batch--;render();}),next=btn('下一片湖面',()=>{batch++;render();});previous.disabled=batch===0;next.disabled=batch>=total-1;batches.append(previous,el('span',(batch+1)+' / '+total,'fineprint'),next);}if(cursor)list.append(btn('读取更多提案',()=>void load(cursor)));}
  async function card(initial){
   const overlay=el('div',undefined,'memory-card-mask lake-overlay'),paper=el('section',undefined,'memory-card lake-card');paper.setAttribute('role','dialog');paper.setAttribute('aria-modal','true');paper.setAttribute('aria-label','记忆提案');overlay.append(paper);root.append(overlay);const close=modal(overlay,paper);overlay.onclick=e=>{if(e.target===overlay)close();};let p=initial;
   function paint(){paper.replaceChildren(el('h2',kinds[p.kind][1]+' · '+proposalTitle(p)),el('p','来源伙伴：'+(p.agent_name||'当前伙伴')+' · 对话：'+(p.conversation_title||'原对话')+' · '+beijing(p.created_at),'fineprint'));
    const localStatus=notes(paper);if(p.kind!=='create')paper.append(el('h3','原始记忆'),el('pre',p.original_preview,'lake-text'));paper.append(el('h3','建议结果'),el('pre',p.result_preview,'lake-text'));
    if(p.payload.entity==='memory_relation'){
     const edit=el('details'),summary=el('summary','编辑关联提案'),request=structuredClone(p.payload.request),reason=el('input');reason.value=request.reason||'';reason.setAttribute('aria-label','关联原因');edit.append(summary,reason);
     const specs=p.payload.operation==='split'?request.parts:p.payload.operation==='merge'?[request.result]:p.payload.operation==='create_related'?[request]:[];
     const fields=specs.map((spec,index)=>{const title=el('input'),content=el('textarea');title.value=spec.title;title.setAttribute('aria-label','记忆标题 '+(index+1));content.value=spec.content;content.rows=5;content.setAttribute('aria-label','记忆正文 '+(index+1));edit.append(title,content);return{spec,title,content};});
     for(const [label,refresh]of [['保存提案',false],['重新读取当前记忆作为基准',true]])edit.append(btn(label,async()=>{try{request.reason=reason.value;for(const f of fields){f.spec.title=f.title.value;f.spec.content=f.content.value;}const r=await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id),{method:'PATCH',body:{expected_version:p.version,payload:{...p.payload,request},refresh_base:refresh}});p={...p,...r.proposal};paint();}catch(e){error(localStatus,e);}}));paper.append(edit);
    }
    else paper.append(btn('编辑提案',()=>{const label=el('label',p.kind==='append'?'待追加的文字':'建议正文'),area=el('textarea');area.value=p.payload.content||'';area.maxLength=20000;area.rows=7;area.setAttribute('aria-label','编辑提案正文');label.append(area);const title=el('input');title.value=p.payload.title||p.payload.name||p.base_snapshot?.title||p.base_snapshot?.data?.name||'';title.setAttribute('aria-label','提案名称');if(p.kind==='create')paper.append(title);const reason=el('input');reason.value=p.payload.reason||'';reason.placeholder='改变原因（观点修改时填写）';reason.setAttribute('aria-label','改变原因');paper.append(label,reason,btn('保存提案',async()=>{try{const r=await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id),{method:'PATCH',body:{expected_version:p.version,payload:{...p.payload,clear_current:p.payload.clear_current&&area.value.trim()?undefined:p.payload.clear_current,...(p.kind==='create'?{[p.payload.entity==='person'?'name':'title']:title.value}:{}),...(p.kind==='delete'?{}:{content:area.value}),...(reason.value?{reason:reason.value}:{})}}});p={...p,...r.proposal};paint();}catch(e){error(localStatus,e);}}),btn('重新读取当前记忆作为基准',async()=>{try{const r=await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id),{method:'PATCH',body:{expected_version:p.version,payload:{...p.payload,clear_current:p.payload.clear_current&&area.value.trim()?undefined:p.payload.clear_current,...(p.kind==='delete'?{}:{content:area.value}),...(reason.value?{reason:reason.value}:{})},refresh_base:true}});p={...p,...r.proposal};paint();}catch(e){error(localStatus,e);}}));}));
    const isUser=(p.base_snapshot?.section||p.payload.section)==='USER_OPINIONS'||p.payload.entity==='memory_relation'&&(p.payload.request?.section==='USER_OPINIONS'||(p.base_snapshot?.sources||[]).some(s=>s.section==='USER_OPINIONS'));let ack=null;if(isUser){const t=toggle(false,'我确认这是我明确表达或认可的观点');ack=t.input;paper.append(t.label);window.YanlanPencilSwitch?.enhance(paper);}
    for(const [label,decision]of [['通过','approve'],['拒绝','reject']]){const action=btn(label,async()=>{if(decision==='approve'&&isUser&&!ack.checked){localStatus.textContent='请本人确认观点后再通过';return;}const controls=[...paper.querySelectorAll('button')];controls.forEach(b=>b.disabled=true);try{await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id)+'/'+decision,{method:'POST',body:{expected_version:p.version,confirm_user_opinion:!!ack?.checked}});const dot=[...scene.querySelectorAll('button')].find(n=>n.dataset.proposalId===p.id);if(dot){dot.classList.add('lake-reviewed');if(!matchMedia('(prefers-reduced-motion: reduce)').matches)await new Promise(r=>setTimeout(r,280));}overlay.remove();await load();if(list.isConnected)list.querySelector('button')?.focus();}catch(e){controls.forEach(b=>b.disabled=false);error(localStatus,e);}},decision==='approve'?'primary':'quiet');paper.append(action);}
   }paint();paper.querySelector('button')?.focus();
  }
  const observer=new ResizeObserver(()=>{if(!root.isConnected){observer.disconnect();return;}const dots=[...scene.querySelectorAll('[data-proposal-id]')],positions=window.YanlanMemoryLayout.scatter(id+':lake:v1',dots.map(d=>d.dataset.proposalId),scene.clientWidth||320,350);for(const dot of dots){const p=positions.get(dot.dataset.proposalId);dot.style.left=p.x+'%';dot.style.top=p.y+'%';}});observer.observe(scene);
  filter.onchange=()=>{batch=0;void load();};await load();
 }
 window.YanlanRotation={local,list,detail,runs,lake};
})();
