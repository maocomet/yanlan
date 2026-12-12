(() => {
  'use strict';
  let privateEpoch=0;
  const labels={mixed_events:'多事情混杂',stale_review:'旧记忆复查',too_long:'过长',possible_conflict:'疑似矛盾',possible_duplicate:'可能重复'},states={pending:'待处理',handled:'已完成',kept:'保留原样',expired:'已过期'};
  const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;},button=(text,fn,cls)=>{const b=el('button',text,cls);b.type='button';b.onclick=fn;return b;};
  const base=id=>'/agents/'+encodeURIComponent(id),date=v=>v?new Date(v).toLocaleString():'—';
  async function settings(root,id,host){
    const screenEpoch=privateEpoch;
    const section=el('details',undefined,'paper-fold memory-check-settings'),heading=el('summary','自动整理记忆'),body=el('div',undefined,'paper-fold-body');section.append(heading,body);root.append(section);
    const status=el('p',undefined,'fineprint inline-status');status.setAttribute('role','status');body.append(status);
    let data;try{data=await host.api(base(id)+'/memory-checks');}catch(e){status.textContent=e.message;return;}if(!root.isConnected||screenEpoch!==privateEpoch)return;
    const form=el('form',undefined,'form memory-check-form');body.append(form);const markDirty=e=>{e.stopPropagation();status.textContent='尚未保存';};form.addEventListener('change',markDirty);form.addEventListener('input',markDirty);
    const toggleItem=el('div',undefined,'memory-toggle-item');
    const enabled=el('label','每日整理');enabled.className='switch';const toggle=el('input');toggle.type='checkbox';toggle.name='enabled';enabled.append(toggle);
    toggleItem.append(enabled,el('p','每天零点重新抽选。昨天未处理的记忆可以再次入选。','fineprint'));
    form.append(toggleItem);
    const schedule=el('div',undefined,'memory-check-schedule');
    const next=el('p',undefined,'memory-check-next');
    const queue=button('',()=>host.ui.go('memory-todos',{pid:id}),'quiet');
    schedule.append(next,queue);toggleItem.after(schedule);
    const samples=window.YanlanSettings.fold(form,'每日抽样',true);
    const fields=[['old_quota','旧记忆复查',0,4],['long_quota','长记忆筛查',0,5],['daily_cap','当日新增待办',1,10],['active_cap','未完成待办',1,10],['request_limit','每日请求次数',1,3]];
    const notes=['创建超过 14 天，直接进入待办','超过 850 字，由整理员读取全文'];
    const preferences=window.YanlanSettings.fold(form,'时区与用量');
    const zone=el('label','整理时区'),input=el('input');input.name='timezone';input.autocomplete='off';zone.append(input);preferences.append(zone);
    const grid=el('div',undefined,'recall-limits');preferences.append(grid);
    fields.forEach(([name,title,min,max],index)=>{
      const field=el('input');field.type='number';field.name=name;field.min=min;field.max=max;field.inputMode='numeric';
      if(index<2){
        const row=el('label',undefined,'memory-sample-row');
        const caption=el('span');caption.append(el('strong',title),el('small',notes[index]));
        const quantity=el('span',undefined,'memory-sample-count');quantity.append(field,el('span','条'));
        row.append(caption,quantity);samples.append(row);
      }else{const label=el('label',title);label.append(field);grid.append(label);}
    });
    const random=el('div',undefined,'memory-sample-row'),caption=el('span');
    caption.append(el('strong','随机筛查'),el('small','从当天其余记忆中抽选'));random.append(caption,el('span','最多 5 条'));samples.append(random);
    const actions=el('div',undefined,'actions memory-actions');
    const save=el('button','保存整理设置','primary');save.type='submit';
    actions.append(save,button('整理员模型 ›',()=>host.ui.go('function-models'),'quiet'));
    form.append(actions,status);
    const summary=el('dl',undefined,'memory-check-summary');preferences.append(summary);
    const history=window.YanlanSettings.fold(body,'整理记录');
    function paint(){toggle.checked=data.config.enabled;input.value=data.config.timezone;for(const [name]of fields)form.elements[name].value=name==='old_quota'?Math.min(4,data.config[name]):data.config[name];window.YanlanPencilSwitch?.enhance(form);window.YanlanPencilSwitch?.sync(toggle);const active=data.counts.filter(x=>['pending','deferred'].includes(x.status)).reduce((n,x)=>n+x.count,0);summary.replaceChildren();
      const workerLabel={ready:'就绪',checkup_unavailable:'等待恢复',database_encoding_unsupported:'数据库编码不兼容',configured_not_checked:'等待权限验证',restricted_roles_required:'权限不足'}[data.worker_state]||'未配置';
      const when=data.config.next_due_at?new Intl.DateTimeFormat('zh-CN',{timeZone:data.config.timezone,month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(data.config.next_due_at)):null;
      next.textContent=data.config.enabled?(when?'下次整理　'+when:'等待排程'):'每日整理已关闭';
      queue.textContent='查看今日星图（待处理 '+active+'）';
      const facts=[['整理员模型',data.inspector?.model||'未配置'],['执行器',workerLabel]];
      for(const [title,value] of facts){const row=el('div');row.append(el('dt',title),el('dd',value));summary.append(row);}
      history.replaceChildren();if(!data.runs.length)history.append(el('p','还没有体检记录。','fineprint'));for(const r of data.runs){const item=el('details',undefined,'paper-fold memory-run-fold'),s=el('summary',r.target_day+' · '+({completed:'已完成',partial:'部分检查',paused:'积压满额，已暂停',running:'检查中',queued:'等待检查',failed:'失败',uncertain:'请求结果未知，不自动重试',cancelled:'已取消',retry_wait:'等待恢复',skipped:'已跳过'}[r.status]||r.status)),foldBody=el('div',undefined,'paper-fold-body');foldBody.append(el('p',(r.error_code?r.error_code+' · ':'')+'推进 '+r.cursor+'/'+r.candidate_count+' · 请求 '+r.requests,'fineprint'));item.append(s,foldBody);history.append(item);}}
    let busy=false;form.onsubmit=async e=>{e.preventDefault();if(busy)return;busy=true;save.disabled=true;const body={version:data.config.version,enabled:toggle.checked,timezone:input.value.trim(),pair_quota:data.config.pair_quota,token_limit:data.config.token_limit,output_limit:data.config.output_limit};for(const[name]of fields)body[name]=Number(form.elements[name].value);try{data=await host.api(base(id)+'/memory-checks',{method:'PUT',body});if(root.isConnected&&screenEpoch===privateEpoch){paint();status.textContent='已保存';}}catch(error){status.textContent=error.message;if(error.status===409)status.textContent+='，请重新打开设置核对最新版本。';}finally{busy=false;save.disabled=false;}};paint();
  }
  async function todos(root,id,host){
    const screenEpoch=privateEpoch;
    let ticket=0, listRequest=0, items=[];
    const notice=el('p',undefined,'fineprint');
    notice.setAttribute('role','status');
    const canvas=el('div',undefined,'memory-todo-stars');
    canvas.setAttribute('role','group');
    canvas.setAttribute('aria-label','今日记忆待办星图');
    root.replaceChildren(notice,canvas);
    const mounted=()=>canvas.isConnected&&screenEpoch===privateEpoch;
    async function open(id,opener){
      const request=++ticket;notice.textContent='读取中…';let detail;try{detail=await host.api(base(hostId)+'/memory-todos/'+encodeURIComponent(id));}catch(e){notice.textContent=e.message;return;}if(!root.isConnected||request!==ticket||screenEpoch!==privateEpoch)return;notice.textContent='';
      const mask=el('section',undefined,'memory-todo-mask'),paper=el('article',undefined,'memory-card memory-todo-card');mask.setAttribute('role','dialog');mask.setAttribute('aria-modal','true');mask.setAttribute('aria-label','记忆待办详情');paper.tabIndex=-1;mask.append(paper);root.append(mask);
      const close=()=>{mask.remove();opener?.focus();};mask.onclick=e=>{if(e.target===mask)close();};mask.onkeydown=e=>{if(host.inlineTodo)return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();}if(e.key==='Tab'){const ns=[...paper.querySelectorAll('button,input,textarea')].filter(n=>!n.disabled),first=ns[0],last=ns.at(-1);if(!first)return;if(e.shiftKey&&(document.activeElement===first||document.activeElement===paper)){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}};
      const t=detail.todo;paper.append(el('h2',t.memory_refs.map(r=>r.title).join('、')||'记忆待办'),el('p',t.kinds.map(k=>labels[k]||k).join('、')+' · '+states[t.status]+' · '+date(t.checked_at),'fineprint'));
      if(detail.needs_revalidation)paper.append(el('p','历史依据已失效，正文与旧证据已隐藏。','fineprint'));
      const evidence=el('div',undefined,'memory-todo-evidence');if(t.evidence.older_than_days)evidence.append(el('p','创建已超过 '+t.evidence.older_than_days+' 天；仅表示可复核，不代表已失效。'));if(t.evidence.unicode_characters)evidence.append(el('p','正文与有效补充共 '+t.evidence.unicode_characters+' 字符；850 是软参考。'));if(t.evidence.basis)evidence.append(el('p',t.evidence.basis));for(const q of t.evidence.excerpts||[])evidence.append(el('blockquote',q.excerpt));if(t.evidence.uncertainty)evidence.append(el('p','仍待复核，不裁定哪条正确。','fineprint'));paper.append(evidence);
      for(const ref of t.memory_refs){const current=detail.current_memories.find(m=>m.id===ref.id),row=el('div',undefined,'memory-todo-reference');row.append(el('p',ref.title),el('small','检查版本 '+ref.version+' · 当前 '+(current?.version??'不可访问')));if(current){row.append(el('small',current.deleted?' · 已删除':current.lifecycle_state==='superseded'?' · 已被取代':!current.content_available?' · 版本已变化':''));row.append(button(current.content_available?'查看记忆':'查看历史',async()=>{close();const zone=['DAILY','AI_OPINIONS','USER_OPINIONS'].includes(current.section)?'sky':'stars';if (host.inlineTodo) {await host.reference(ref.id,!current.content_available);return;} await window.YanlanMemoryScene.open(hostId,{zone,...(current.content_available?{memoryId:ref.id}:{historyId:ref.id})});}));}paper.append(row);}
      const feedback=el('p',undefined,'fineprint');feedback.setAttribute('role','status');paper.append(feedback);
      if(['pending','deferred'].includes(t.status)){
        const reason=el('textarea');reason.rows=2;reason.maxLength=2000;reason.setAttribute('aria-label','待办处理理由');reason.placeholder='理由';paper.append(reason);
        const actions=el('div',undefined,'memory-todo-actions');paper.append(actions);let busy=false;const operationKey=crypto.randomUUID();
        for(const[outcome,title]of[['kept','保留原样'],['handled','已完成'],['expired','标记过期']]){if(outcome==='kept'&&detail.needs_revalidation||outcome==='handled'&&(detail.current_memories.length!==t.memory_refs.length||detail.current_memories.some(m=>m.deleted||m.lifecycle_state!=='active')))continue;actions.append(button(title,async()=>{if(busy)return;if(!reason.value.trim()){feedback.textContent='请填写处理理由';reason.focus();return;}busy=true;const controls=[...paper.querySelectorAll('button')];controls.forEach(b=>b.disabled=true);try{await host.api(base(hostId)+'/memory-todos/'+encodeURIComponent(id)+'/resolve',{method:'POST',body:{expected_version:t.version,outcome,reason:reason.value.trim(),operation_key:operationKey,memory_versions:detail.current_memories.map(m=>({id:m.id,version:m.version}))}});if (host.inlineTodo) {await host.changed();if(root.isConnected)await open(id,null);mask.remove();return;} close();await load();canvas.querySelector('[data-todo-id="'+id+'"]')?.focus();}catch(e){feedback.textContent=e.message;}finally{busy=false;controls.forEach(b=>b.disabled=false);}}));}
      }
      if (!host.inlineTodo) {paper.append(button('返回待办',close));paper.focus();}
    }
    const hostId=id;
    if(host.inlineTodo){await open(host.inlineTodo,null);return;}
    function positionStars(){
      const points=window.YanlanMemoryLayout.scatter(id+':todos:v1',items.map(t=>t.id),canvas.clientWidth||350,canvas.clientHeight||380);
      for(const star of canvas.children){
        const point=points.get(star.dataset.todoId);
        star.style.left=point.x+'%';
        star.style.top=point.y+'%';
      }
    }
    async function load(){
      const request=++listRequest;
      try{
        const data=await host.api(base(id)+'/memory-todos/today');
        if(!mounted()||request!==listRequest)return;
        items=data.items;
        const existing=new Map([...canvas.children].map(star=>[star.dataset.todoId,star]));
        for(const t of items){
          let star=existing.get(t.id);
          if(!star){
            star=button('',()=>void open(t.id,star),'memory-todo-star');
            star.dataset.todoId=t.id;
            star.setAttribute('aria-haspopup','dialog');
            canvas.append(star);
          }
          existing.delete(t.id);
          const done=['handled','kept','expired'].includes(t.status);
          star.dataset.status=t.status;
          star.classList.toggle('is-done',done);
          star.textContent=done?'★':'☆';
          star.setAttribute('aria-label',[states[t.status],...t.titles].join(' · '));
        }
        for(const star of existing.values())star.remove();
        positionStars();
        notice.textContent=items.length?'':'今天还没有记忆待办。';
      }catch(error){if(mounted()&&request===listRequest)notice.textContent=error.message;}
    }
    const observer=new ResizeObserver(positionStars);
    observer.observe(canvas);
    function refresh(){
      if(!mounted()){
        observer.disconnect();
        clearInterval(timer);
        document.removeEventListener('visibilitychange',refresh);
      }else if(!document.hidden&&!root.querySelector('.memory-todo-mask'))void load();
    }
    const timer=setInterval(refresh,15000);
    document.addEventListener('visibilitychange',refresh);
    await load();
  }
  window.YanlanMemoryChecks={settings,todos,closeTop(){const mask=document.querySelector('.memory-todo-mask');if(!mask)return false;mask.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true;},clearPrivateState(){privateEpoch++;document.querySelectorAll('.memory-todo-mask').forEach(m=>m.remove());}};
})();
