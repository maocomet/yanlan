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
 const beijing=value=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
 const labels={queued:'等待整理',waiting:'等待安全边界',running:'整理进行中',retry_wait:'稍后重试',completed:'整理完成',no_new_chat:'无新增聊天，正常完成',failed:'整理失败，原周期保留',cancelled:'已取消'};
 const stages={freezing:'冻结聊天范围',waiting_cross_midnight_round:'等待跨午夜回复结束',waiting_provider_capacity:'等待模型容量',summarizing_chunk:'分段整理',synthesizing_proposals:'综合记忆建议',persisting_proposals:'保存审核提案',rotated:'已建立新周期',covered_by_current_epoch:'范围已由当前周期覆盖',no_new_chat:'无新增聊天',queued:'排队中',range_frozen:'范围已冻结',cancelling:'正在取消'};
 async function list(root,id,host){
  root.replaceChildren(el('p','读取定时任务…','fineprint'));const data=await host.api(path(id)+'/rotation');if(!root.isConnected)return;
  root.replaceChildren();const status=notes(root),row=el('div',undefined,'row rotation-task-row');row.append(btn('日夜轮换',()=>host.ui.go('rotation-detail',{pid:id}),'row-main'));
  const t=toggle(data.config.enabled,'午夜自动轮换');row.append(t.label);root.append(row,el('p','只对选定的一个聊天框生效。关闭自动仍可手动整理。','fineprint'));
  t.input.onchange=async()=>{const next=t.input.checked;t.input.disabled=true;try{await host.api(path(id)+'/rotation',{method:'PUT',body:{enabled:next}});if(status.isConnected)status.textContent=next?'已开启，北京时间每日 00:00 执行':'已关闭自动；已开始的整理可在详情单独取消';}catch(e){t.input.checked=!next;error(status,e);}finally{t.input.disabled=false;window.YanlanPencilSwitch?.sync(t.input);}};
  window.YanlanPencilSwitch?.enhance(root);
 }
 function select(label,items,value){const wrap=el('label',label),s=el('select');s.setAttribute('aria-label',label);const blank=el('option','请选择');blank.value='';s.append(blank);for(const item of items){const o=el('option',item.title||item.name);o.value=item.id;o.selected=item.id===value;s.append(o);}wrap.append(s);return{wrap,input:s};}
 async function detail(root,id,host){
  root.replaceChildren(el('p','读取轮换设置…','fineprint'));const data=await host.api(path(id)+'/rotation');if(!root.isConnected)return;
  root.replaceChildren(el('p','北京时间每日 00:00（Asia/Shanghai）。先整理并保存待审核建议，成功后才轮换上下文；聊天框和原始记录保持不变。','fineprint'));
  const status=notes(root),form=el('form',undefined,'form rotation-form'),conv=select('绑定对话框',data.conversations,data.config.conversation_id),skill=select('整理 Skill',data.skills,data.config.skill_id);form.append(conv.wrap,skill.wrap);
  if(data.conversations_cursor){let cursor=data.conversations_cursor;const more=btn('读取更早的聊天',async()=>{more.disabled=true;try{const result=await host.api('/conversations?agent_id='+encodeURIComponent(id)+'&limit=200&cursor='+encodeURIComponent(cursor));for(const c of result.conversations){if(c.deleted_at||data.conversations.some(v=>v.id===c.id))continue;data.conversations.push(c);const option=el('option',c.title||'未命名聊天');option.value=c.id;conv.input.append(option);}cursor=result.next_cursor;if(!cursor)more.remove();}catch(e){error(status,e);}finally{more.disabled=false;}});conv.wrap.append(more);}
  for(const [key,title,defaultKey]of [['midnight_prompt','午夜整理提示词','midnight'],['manual_prompt','手动整理提示词','manual']]){
   const disclosure=el('details'),summary=el('summary',title),label=el('label',title),area=el('textarea');area.value=data.config[key];area.name=key;area.rows=7;area.maxLength=12000;area.setAttribute('aria-label',title);label.append(area);disclosure.append(summary,label,btn('恢复默认',()=>{area.value=data.defaults[defaultKey];status.textContent='已填入默认值，保存后生效';}));form.append(disclosure);
  }
  const save=el('button','保存设置','primary');save.type='submit';form.append(save);root.append(form);
  form.onsubmit=async e=>{e.preventDefault();save.disabled=true;try{const saved=await host.api(path(id)+'/rotation',{method:'PUT',body:{conversation_id:conv.input.value||null,skill_id:skill.input.value||null,midnight_prompt:form.elements.midnight_prompt.value,manual_prompt:form.elements.manual_prompt.value}});data.config=saved.config;if(status.isConnected)status.textContent='设置已保存；提示词修改只影响之后的任务';}catch(e){error(status,e);}finally{if(save.isConnected)save.disabled=false;}};
  root.append(el('p',data.epoch?'当前周期开始：'+beijing(data.epoch.created_at)+' · 固定历史 '+data.epoch.basis_message_count+' 条':'尚未轮换：仍使用现有聊天上下文','fineprint'));
  const history=el('section');
  const run=btn('立即整理并轮换',()=>{
   const overlay=el('div',undefined,'rotation-confirm'),card=el('section',undefined,'rotation-confirm-card');card.setAttribute('role','dialog');card.setAttribute('aria-modal','true');card.setAttribute('aria-label','确认手动整理');
   const selected=data.conversations.find(c=>c.id===data.config.conversation_id)?.title||'尚未绑定对话';card.append(el('h2','整理「'+selected+'」？'),el('p','这会使用当前伙伴的模型额度，先生成待审核记忆建议，成功后在原聊天框建立新上下文周期。不会自动通过提案，也不表示今天结束。'));
   const cancel=btn('暂不整理',()=>overlay.remove()),confirm=btn('确认整理',async()=>{confirm.disabled=true;try{await host.api(path(id)+'/rotation/run',{method:'POST',body:{confirm_cost:true}});overlay.remove();run.disabled=true;await runs(history,id,host,active=>{run.disabled=active;});}catch(e){confirm.disabled=false;error(status,e);overlay.remove();}},'primary');card.append(cancel,confirm);overlay.append(card);root.append(overlay);modal(overlay,card);cancel.focus();
  },'primary');root.append(run,btn('去湖泊审核'+(data.pending_count?' · '+data.pending_count:''),()=>host.ui.go('memory-lake',{pid:id})),btn('查看全部记录',()=>host.ui.go('rotation-runs',{pid:id})),history);run.disabled=true;await runs(history,id,host,active=>{if(run.isConnected)run.disabled=active;});
 }
 async function runs(root,id,host,onIdle){
  const data=await host.api(path(id)+'/rotation/runs');if(!root.isConnected)return;root.replaceChildren(el('h2','最近整理'));
  const status=notes(root);if(!data.runs.length)root.append(el('p','还没有整理记录。','fineprint'));let active=false;
  for(const r of data.runs){const d=el('details',undefined,'rotation-run'),title=el('summary',(r.mode==='midnight'?'午夜':'手动')+' · '+(labels[r.status]||r.status));d.append(title,el('p',beijing(r.created_at)+' · '+(stages[r.stage]||r.stage),'fineprint'),el('p','提案保存：'+(r.proposal_saved?'成功':'尚未完成')+' · 周期轮换：'+(r.rotation_saved?'成功':'未切换'),'fineprint'));
   if(r.error_code)d.append(el('p','失败阶段：'+(stages[r.stage]||r.stage)+' · '+r.error_code,'fineprint'));for(const event of r.events||[])d.append(el('p',beijing(event.at)+' · '+(stages[event.stage]||event.stage),'fineprint'));
   if(['queued','waiting','running','retry_wait'].includes(r.status)){active=true;d.append(btn('取消本次整理',async()=>{try{await host.api(path(id)+'/rotation/runs/'+encodeURIComponent(r.id)+'/cancel',{method:'POST',body:{}});await runs(root,id,host,onIdle);}catch(e){error(status,e);}}));}root.append(d);
  }
  if(active)setTimeout(()=>{if(root.isConnected)void runs(root,id,host,onIdle).catch(e=>error(status,e));},3000);onIdle?.(active);
  if(data.next_cursor){let cursor=data.next_cursor;const more=btn('查看更早记录',async()=>{more.disabled=true;try{const older=await host.api(path(id)+'/rotation/runs?before='+encodeURIComponent(cursor));for(const r of older.runs)more.before(el('p',(labels[r.status]||r.status)+' · '+beijing(r.created_at)+' · '+(stages[r.stage]||r.stage),'fineprint'));cursor=older.next_cursor;if(!cursor)more.remove();}catch(e){error(status,e);}finally{more.disabled=false;}});root.append(more);}
 }
 const proposalTitle=p=>p.payload.title||p.payload.name||p.base_snapshot?.title||p.base_snapshot?.data?.name||'记忆';
 const kinds={create:['✦','新增'],append:['●','追加'],modify:['✧','修改'],delete:['◯','删除建议']};
 function position(id){let a=2166136261;for(const c of id)a=Math.imul(a^c.charCodeAt(0),16777619)>>>0;return{x:8+(a%850)/10,y:12+((a>>>10)%720)/10};}
 async function lake(root,id,host){
  root.replaceChildren();const status=notes(root),filter=el('select');filter.setAttribute('aria-label','提案类型筛选');for(const [value,label]of [['','全部类型'],...Object.entries(kinds).map(([key,v])=>[key,v[1]])]){const o=el('option',label);o.value=value;filter.append(o);}root.append(filter);
  const scene=el('section',undefined,'memory-lake'),list=el('div',undefined,'lake-list');scene.setAttribute('aria-label','待审核记忆湖泊');root.append(scene,list);let items=[],cursor=null;const slots=new Map();
  async function load(before){try{const data=await host.api(path(id)+'/memory-review?limit=40'+(filter.value?'&kind='+filter.value:'')+(before?'&before='+encodeURIComponent(before):''));if(!root.isConnected)return;items=before?[...items,...data.proposals]:data.proposals;cursor=data.next_cursor;for(const p of items)if(!slots.has(p.id))slots.set(p.id,slots.size);status.textContent='待审核 '+data.pending_count+' 条';render();}catch(e){error(status,e);}}
  function render(){scene.replaceChildren();list.replaceChildren();if(!items.length){scene.append(el('p','湖面很安静，还没有待审核的记忆。','lake-empty'));return;}
   for(const p of items){const xy=position(p.id),dot=btn(kinds[p.kind][0],()=>void card(p),'lake-point lake-'+p.kind);dot.dataset.proposalId=p.id;dot.style.left=xy.x+'%';dot.style.top=xy.y+'%';dot.setAttribute('aria-label',kinds[p.kind][1]+'：'+proposalTitle(p));if(slots.get(p.id)<12){const slot=slots.get(p.id),jitter=xy;dot.style.left=(17+(slot%3)*33+(jitter.x%7-3))+'%';dot.style.top=(15+Math.floor(slot/3)*22+(jitter.y%5-2))+'%';scene.append(dot);}list.append(btn(kinds[p.kind][1]+' · '+proposalTitle(p),()=>void card(p),'row'));}if(cursor)list.append(btn('再看一批',()=>void load(cursor)));}
  async function card(initial){
   const overlay=el('div',undefined,'memory-card-mask lake-overlay'),paper=el('section',undefined,'memory-card lake-card');paper.setAttribute('role','dialog');paper.setAttribute('aria-modal','true');paper.setAttribute('aria-label','记忆提案');overlay.append(paper);root.append(overlay);const close=modal(overlay,paper);overlay.onclick=e=>{if(e.target===overlay)close();};let p=initial;
   function paint(){paper.replaceChildren(el('h2',kinds[p.kind][1]+' · '+proposalTitle(p)),el('p','来源伙伴：'+(p.agent_name||'当前伙伴')+' · 对话：'+(p.conversation_title||'原对话')+' · '+beijing(p.created_at),'fineprint'));
    const localStatus=notes(paper);if(p.kind!=='create')paper.append(el('h3','原始记忆'),el('pre',p.original_preview,'lake-text'));paper.append(el('h3','建议结果'),el('pre',p.result_preview,'lake-text'));
    paper.append(btn('编辑提案',()=>{const label=el('label',p.kind==='append'?'待追加的文字':'建议正文'),area=el('textarea');area.value=p.payload.content||'';area.maxLength=20000;area.rows=7;area.setAttribute('aria-label','编辑提案正文');label.append(area);const title=el('input');title.value=p.payload.title||p.payload.name||p.base_snapshot?.title||p.base_snapshot?.data?.name||'';title.setAttribute('aria-label','提案名称');if(p.kind==='create')paper.append(title);const reason=el('input');reason.value=p.payload.reason||'';reason.placeholder='改变原因（观点修改时填写）';reason.setAttribute('aria-label','改变原因');paper.append(label,reason,btn('保存提案',async()=>{try{const r=await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id),{method:'PATCH',body:{expected_version:p.version,payload:{...p.payload,...(p.kind==='create'?{[p.payload.entity==='person'?'name':'title']:title.value}:{}),...(p.kind==='delete'?{}:{content:area.value}),...(reason.value?{reason:reason.value}:{})}}});p={...p,...r.proposal};paint();}catch(e){error(localStatus,e);}}),btn('重新读取当前记忆作为基准',async()=>{try{const r=await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id),{method:'PATCH',body:{expected_version:p.version,payload:{...p.payload,...(p.kind==='delete'?{}:{content:area.value}),...(reason.value?{reason:reason.value}:{})},refresh_base:true}});p={...p,...r.proposal};paint();}catch(e){error(localStatus,e);}}));}));
    const isUser=(p.base_snapshot?.section||p.payload.section)==='USER_OPINIONS';let ack=null;if(isUser){const t=toggle(false,'我确认这是我明确表达或认可的观点');ack=t.input;paper.append(t.label);window.YanlanPencilSwitch?.enhance(paper);}
    for(const [label,decision]of [['通过','approve'],['拒绝','reject']]){const action=btn(label,async()=>{if(decision==='approve'&&isUser&&!ack.checked){localStatus.textContent='请本人确认观点后再通过';return;}action.disabled=true;try{await host.api(path(id)+'/memory-review/'+encodeURIComponent(p.id)+'/'+decision,{method:'POST',body:{expected_version:p.version,confirm_user_opinion:!!ack?.checked}});const dot=[...scene.querySelectorAll('button')].find(n=>n.dataset.proposalId===p.id);if(dot){dot.classList.add('lake-reviewed');if(!matchMedia('(prefers-reduced-motion: reduce)').matches)await new Promise(r=>setTimeout(r,280));}overlay.remove();await load();}catch(e){action.disabled=false;error(localStatus,e);}},decision==='approve'?'primary':'quiet');paper.append(action);}
   }paint();paper.querySelector('button')?.focus();
  }
  filter.onchange=()=>void load();await load();
 }
 window.YanlanRotation={list,detail,runs,lake};
})();
