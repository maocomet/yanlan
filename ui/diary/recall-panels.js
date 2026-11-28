/* Ephemeral, generation-scoped panels. Never persist memory payloads or fetch on render. */
(() => {
  'use strict';
  let host,epoch=0;
  const labels={AI_PROFILE:'AI档案',USER_PROFILE:'猫猫档案',ANNIVERSARIES:'纪念日',AGREEMENTS:'约定',INTIMACY:'亲密关系',AI_OPINIONS:'AI观点',USER_OPINIONS:'用户观点',DAILY:'日常事件',SOCIAL_PERSON:'人物资料',SOCIAL_EVENT:'人物事件'};
  const modes=new Map(),cache=new Map(),inflight=new Map(),pending=new Set();
  const reduced=()=>matchMedia('(prefers-reduced-motion: reduce)').matches||document.documentElement.dataset.reduced==='true';
  function scope(article){return host?.scope(article);}
  function key(s){return s.gid?[s.cid,s.gid].join(':'):[s.cid,'waiting',s.mid].join(':');}
  function element(tag,text){const el=document.createElement(tag);if(text!==undefined)el.textContent=text;return el;}
  function setup(article,s){
    const head=article.querySelector('.message-head');if(!head)return;
    let shell=article.querySelector('.thought-shell');
    if(!shell){shell=element('div');shell.className='thought-shell';shell.hidden=true;shell.inert=true;shell.id='panel-'+s.mid;shell.innerHTML='<div class="thought"></div>';head.after(shell);}
    let body=shell.querySelector('.thought');
    if(!body._reasoningElement){
      const reasoning=element('div');reasoning.className='reasoning-content';
      while(body.firstChild)reasoning.append(body.firstChild);
      body.append(reasoning);body._reasoningElement=reasoning;
      const memory=element('div');memory.className='recall-content';memory.hidden=true;memory.setAttribute('role','region');memory.setAttribute('aria-label','该轮记忆快照');memory.append(element('p','点击回忆读取该轮冻结的记忆。'));body.append(memory);body._memoryElement=memory;
    }
    let thought=head.querySelector('[data-action=thought]');
    if(!thought){thought=element('button','它在想…');thought.type='button';thought.className='thought-trigger';thought.dataset.action='thought';head.append(thought);}
    const thoughtFocused=document.activeElement===thought;
    let recall=head.querySelector('[data-action=recall]');
    if(!recall){recall=element('button','回忆');recall.type='button';recall.className='recall-trigger';recall.dataset.action='recall';head.insertBefore(recall,thought);}
    thought.hidden=!s.pending&&!s.reasoning;if(thought.hidden&&thoughtFocused)recall.focus({preventScroll:true});
    for(const b of [thought,recall])b.setAttribute('aria-controls',shell.id);
    return {shell,body,thought,recall};
  }
  function show(article,s,mode,animate){
    const parts=setup(article,s);if(!parts)return;
    const {shell,body,thought,recall}=parts;
    const start=shell.hidden?0:shell.getBoundingClientRect().height;
    shell.getAnimations().forEach(a=>a.cancel());shell.style.height=start+'px';
    body._scrolls??={};body._scrolls[body.dataset.panel||'thought']=body.scrollTop;
    body._reasoningElement.hidden=mode!=='thought';body._memoryElement.hidden=mode!=='recall';
    body.dataset.panel=mode||'';body.scrollTop=body._scrolls[mode]||0;
    thought.setAttribute('aria-expanded',String(mode==='thought'));recall.setAttribute('aria-expanded',String(mode==='recall'));
    if(animate){host.animate(shell,!!mode,false);const content=mode==='thought'?body._reasoningElement:body._memoryElement;
      if(mode&&!reduced())content.animate([{opacity:.3,transform:'translateY(2px)'},{opacity:1,transform:'translateY(0)'}],{duration:180,easing:'ease-out'});
    }else{shell.hidden=!mode;shell.inert=!mode;shell.style.height=mode?'auto':'0px';shell.style.opacity=mode?'1':'0';shell.setAttribute('aria-hidden',String(!mode));}
  }
  function refresh(){
    if(!host)return;
    refreshArticles(document.querySelectorAll('.message.assistant:not(.reading-invitation-message)'));
  }
  function refreshArticles(articles){
    if(!host)return;
    for(const article of articles){
      if(!article?.matches('.message.assistant:not(.reading-invitation-message)'))continue;
      const s=scope(article);if(!s)continue;
      const k=key(s),waitingKey=[s.cid,'waiting','waiting-'+s.cid].join(':');
      if(s.gid&&!modes.has(k)&&modes.has(waitingKey)){modes.set(k,modes.get(waitingKey));modes.delete(waitingKey);}
      if(!modes.has(k)&&s.pending)modes.set(k,'thought');
      let mode=modes.get(k)??null;const parts=setup(article,s);if(!parts)continue;
      if(mode==='thought'&&!s.pending&&!s.reasoning){mode=null;modes.set(k,null);}
      if(parts.body.dataset.panel!==String(mode||''))show(article,s,mode,!parts.shell.hidden);
      const saved=cache.get(k);
      if(mode==='recall'&&saved&&parts.body._memoryElement._cached!==saved){parts.shell.style.height=parts.shell.getBoundingClientRect().height+'px';memoryContent(parts.body._memoryElement,saved,s);parts.body._memoryElement._cached=saved;host.animate(parts.shell,true,false);}
      parts.thought.hidden=!s.pending&&!s.reasoning;
      parts.thought.setAttribute('aria-busy',String(s.pending));
      parts.thought.setAttribute('aria-expanded',String(mode==='thought'));parts.recall.setAttribute('aria-expanded',String(mode==='recall'));
    }
  }
  const shadowLabels={reviewer_budget_consent_required:'输出预算待重新授权',reviewer_output_exhausted:'审核总输出额度不足（可能包含思考）',reviewer_output_limit:'审核正文过长',expired:'影子记录已过期',not_ready:'该轮尚未完成',queued:'排队中',running:'审核中',selected:'审核完成',empty:'审核完成 · 未选中',no_candidates:'没有候选',rules_only_no_consent:'未授权审核 · 仅规则对照',reviewer_daily_limit:'达到每日上限',embedding_not_authorized:'向量未授权',reviewer_model_unavailable:'审核模型不可用',configuration_changed:'配置已变化',reviewer_source_changed:'该轮来源已变更或失效',reviewer_rate_limit:'提供商限流',reviewer_invalid_json:'审核返回格式无效',reviewer_invalid_schema:'审核返回结构无效',reviewer_invalid_ids:'审核返回了未提供的编号',reviewer_stream_interrupted:'审核连接中断',reviewer_provider_failed:'审核上游异常',reviewer_provider_overloaded:'审核上游过载',reviewer_context_limit:'审核模型窗口不足',execution_uncertain_no_retry:'执行状态未知',queue_expired_no_retry:'排队已过期'};
  function memoryContent(root,view,s){
    root.replaceChildren();
    const memory=view.memory;
    const messages={loading:'正在检索与审核…',disabled:'该轮未启用记忆',empty:'该轮没有新增召回',truncated:'本轮召回已截断',unavailable:'该轮快照不可用',incompatible:'历史快照暂不兼容'};
    function row(parent,item,side){
      const line=element(item.viewable?'button':'div');line.className='recall-item';
      if(item.viewable){line.type='button';line.onclick=()=>void detail(item,side,s);}
      line.append(element('span',item.title||labels[item.section]||'历史记忆'));
      const label=labels[item.section];if(label&&label!==item.title)line.append(element('small',label));
      if(item.dependencies?.length)line.append(element('small','关联人物：'+item.dependencies.map(d=>d.title||d.id).join('、')));
      parent.append(line);
    }
    const always=memory.items.filter(i=>i.policy==='ALWAYS');
    if(always.length){const fixed=element('details');fixed.className='paper-fold recall-fixed';fixed.append(element('summary','本会话初始化 / 固定资料'));for(const item of always)row(fixed,item,'actual');root.append(fixed);}
    const grid=element('div');grid.className=view.shadow?'recall-compare':'recall-single';root.append(grid);
    const actual=element('section');actual.setAttribute('aria-label','实际召回');actual.append(element('h4',view.shadow?'实际召回':'本轮正式召回'));grid.append(actual);
    // Label comes from this Generation's frozen algorithm, never the current setting.
    if(view.actual_algorithm)actual.append(element('small',({classic_keyword:'经典关键词','recall-v1':'新召回 V1','hybrid-v1':'历史混合召回'}[view.actual_algorithm]||view.actual_algorithm)));
    const items=memory.items.filter(i=>i.policy==='RECALL');for(const item of items)row(actual,item,'actual');
    if(!items.length)actual.append(element('p',messages[memory.status]||'该轮没有新增召回'));
    if(!view.shadow)return;
    const shadow=element('section');shadow.setAttribute('aria-label','测试召回');shadow.append(element('h4','测试召回'),element('small','新 V1 · 影子'));grid.append(shadow);
    const test=view.shadow,reason=test.reason||test.status;
    shadow.append(element('p',shadowLabels[reason]||({failed:'审核失败',skipped:'已跳过',uncertain:'执行状态未知',completed:'测试已完成'}[test.status])||'本轮测试不可用'));
    if(test.vector_status&&!['complete','available'].includes(test.vector_status))shadow.append(element('small','向量证据不完整'));
    if(test.partial_source_evidence)shadow.append(element('small','部分早期上下文已安全忽略'));
    for(const item of test.selected)row(shadow,item,'shadow');
  }
  function decorateCacheNote(root,view){
    if(!view._offlineCached)return;
    const note=element('small','离线缓存');note.className='fineprint recall-cache-note';root.prepend(note);
  }
  async function detail(item,side,s){
    if(!s?.gid)return;
    const nativeRecall=window.YanlanNative?.recall;
    if(window.YanlanNative&&!nativeRecall?.detail){host.notice?.('当前原生客户端尚未提供安全的回忆读取能力，请使用网页版查看。');return;}
    const dk=[s.cid,s.gid,side,item.id].join(':'),ticket=epoch,controller=new AbortController();pending.add(controller);
    const run=nativeRecall?.detail
      ? (async()=>{
          const res=await nativeRecall.detail({conversationId:s.cid,generationId:s.gid,side,memoryId:item.id,signal:controller.signal});
          if(!res?.ok){
            if(res?.offline)throw new Error('当前离线，这条记忆详情尚未保存在本机加密缓存中');
            if(res?.status===401||res?.status===403)throw new Error('会话已失效，请重新验证后查看');
            throw new Error('记忆已变更 / 不可查看');
          }
          return res.data;
        })()
      : host.api('/conversations/'+encodeURIComponent(s.cid)+'/generations/'+encodeURIComponent(s.gid)+'/memory-compare/'+side+'/'+encodeURIComponent(item.id),{signal:controller.signal});
    try{
      const result=await run;
      if(ticket!==epoch||!host||host.isCurrent&&!host.isCurrent(s.cid))return;
      const mask=element('section');mask.className='recall-detail-mask';const card=element('article');card.className='memory-card recall-detail-card';card.tabIndex=-1;card.setAttribute('role','dialog');card.setAttribute('aria-modal','true');card.setAttribute('aria-label','记忆详情');
      card.append(element('h3',result.memory.title||labels[result.memory.section]||'记忆'),element('p',result.memory.content||''));
      if(Array.isArray(result.dependencies)&&result.dependencies.length){
        const rel=element('div');rel.className='recall-dependencies';
        for(const dep of result.dependencies)rel.append(element('h4','关联人物：'+(dep.title||dep.id)),element('p',dep.content||''));
        card.append(rel);
      }
      mask.append(card);document.body.append(mask);const previous=document.activeElement;
      const close=()=>{mask.remove();previous?.focus?.({preventScroll:true});};mask.onclick=e=>{if(e.target===mask)close();};mask.onkeydown=e=>{if(e.key==='Escape')close();if(e.key==='Tab'){e.preventDefault();card.focus();}};card.focus();
    }catch(error){if(ticket===epoch&&!controller.signal.aborted)host.notice?.(error?.code==='LOCAL_LOCKED'?'本地资料已锁定，请解锁后查看':error.message||'记忆已变更 / 不可查看');}
    finally{pending.delete(controller);void dk;}
  }
  async function load(article,s,parts){
    const root=parts.body._memoryElement,ticket=epoch,k=key(s);
    if(!s.gid){root.replaceChildren(element('p',s.pending?'该轮生成尚未建立，请稍后重试':'这条历史回复没有可关联的 Generation'));return;}
    const nativeRecall=window.YanlanNative?.recall;
    if(window.YanlanNative&&!nativeRecall?.compare){root.replaceChildren(element('p','当前原生客户端尚未提供安全的回忆读取能力，请使用网页版查看。'));return;}
    article._recallController?.abort();const controller=new AbortController();article._recallController=controller;pending.add(controller);
    if(!root._cached)root.replaceChildren(element('p','正在读取该轮回忆…'));root.setAttribute('aria-busy','true');
    if(modes.get(k)==='recall')host.animate(parts.shell,true,false);
    try{
      let promise=inflight.get(k);
      if(!promise){
        promise=(async()=>{
          if(nativeRecall?.compare){
            const res=await nativeRecall.compare({conversationId:s.cid,generationId:s.gid,signal:controller.signal});
            if(!res?.ok){
              if(res?.offline)throw Object.assign(new Error('当前离线，这轮回忆尚未保存在本机加密缓存中'),{kind:'offline'});
              if(res?.status===401||res?.status===403)throw Object.assign(new Error('会话已失效，请重新验证后查看'),{kind:'auth'});
              throw new Error('回忆读取失败');
            }
            return {...res.data,_offlineCached:!!res.offlineCached};
          }
          return await host.api('/conversations/'+encodeURIComponent(s.cid)+'/generations/'+encodeURIComponent(s.gid)+'/memory-compare',{signal:controller.signal});
        })().finally(()=>{if(inflight.get(k)===promise)inflight.delete(k);});
        inflight.set(k,promise);
      }
      const result=await promise;
      if(ticket!==epoch)return;
      if(result.generation_id!==s.gid||result.conversation_id!==s.cid||result.agent_id!==s.agentId)throw new Error('快照归属不匹配');
      if(cache.size>=20)cache.delete(cache.keys().next().value);cache.set(k,result);
      if(!article.isConnected){refresh();return;}
      parts.shell.style.height=parts.shell.getBoundingClientRect().height+'px';memoryContent(root,result,s);decorateCacheNote(root,result);root._cached=result;
      if(result.memory?.status==='loading'||['not_ready','queued','running'].includes(result.shadow?.status)){clearTimeout(article._recallTimer);article._recallTimer=setTimeout(()=>{if(ticket===epoch&&article.isConnected&&modes.get(k)==='recall')void load(article,s,parts);},2500);}
    }catch(error){
      if(ticket!==epoch||!article.isConnected||controller.signal.aborted)return;
      const locked=error?.code==='LOCAL_LOCKED'||error?.message==='LOCAL_LOCKED';
      const msg=locked?'本地资料已锁定，请解锁后查看这轮回忆':error?.kind==='offline'?error.message:error?.kind==='auth'?error.message:navigator.onLine?'回忆读取失败，请重试':'网络已断开，暂时无法读取这轮回忆';
      root.replaceChildren(element('p',msg));
      if(!locked&&error?.kind!=='auth'){const retry=element('button','重试');retry.type='button';retry.className='quiet';retry.onclick=()=>load(article,s,parts);root.append(retry);}
    }finally{
      pending.delete(controller);if(ticket===epoch&&article.isConnected){root.setAttribute('aria-busy','false');if(modes.get(k)==='recall')host.animate(parts.shell,true,false);}
    }
  }
  document.addEventListener('click',event=>{
    const button=event.target.closest?.('.message.assistant [data-action=thought],.message.assistant [data-action=recall]');
    if(!host||!button)return;const article=button.closest('article'),s=scope(article);if(!s)return;
    event.preventDefault();event.stopImmediatePropagation();
    const k=key(s),selected=button.dataset.action,mode=modes.get(k)===selected?null:selected;
    if(modes.size>500)modes.clear();modes.set(k,mode);show(article,s,mode,true);
    if(mode==='recall')void load(article,s,setup(article,s));
  },true);
  window.YanlanRecallPanels={
    get active(){return !!host;},configure(value){host=value;refresh();},refresh,refreshArticles,
    clearPrivateState(){epoch++;document.querySelectorAll('.recall-detail-mask').forEach(n=>n.remove());document.querySelectorAll('article').forEach(n=>clearTimeout(n._recallTimer));for(const c of pending)c.abort();pending.clear();inflight.clear();modes.clear();cache.clear();for(const el of document.querySelectorAll('.recall-content'))el.replaceChildren();host=null;},
  };
})();
