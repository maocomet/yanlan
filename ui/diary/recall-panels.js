/* Ephemeral, generation-scoped panels. Never persist memory payloads or fetch on render. */
(() => {
  'use strict';
  let host,epoch=0;
  const labels={AI_PROFILE:'AI档案',USER_PROFILE:'猫猫档案',ANNIVERSARIES:'纪念日',AGREEMENTS:'约定',INTIMACY:'亲密关系',AI_OPINIONS:'AI观点',USER_OPINIONS:'用户观点',DAILY:'日常事件',SOCIAL_PERSON:'人物资料',SOCIAL_EVENT:'人物事件'};
  const modes=new Map(),cache=new Map(),pending=new Set();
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
    for(const article of document.querySelectorAll('.message.assistant')){
      const s=scope(article);if(!s)continue;
      const k=key(s),waitingKey=[s.cid,'waiting','waiting-'+s.cid].join(':');
      if(s.gid&&!modes.has(k)&&modes.has(waitingKey)){modes.set(k,modes.get(waitingKey));modes.delete(waitingKey);}
      if(!modes.has(k)&&s.pending)modes.set(k,'thought');
      let mode=modes.get(k)??null;const parts=setup(article,s);if(!parts)continue;
      if(mode==='thought'&&!s.pending&&!s.reasoning){mode=null;modes.set(k,null);}
      if(parts.body.dataset.panel!==String(mode||''))show(article,s,mode,!parts.shell.hidden);
      const saved=cache.get(k);
      if(mode==='recall'&&saved&&parts.body._memoryElement._cached!==saved){parts.shell.style.height=parts.shell.getBoundingClientRect().height+'px';memoryContent(parts.body._memoryElement,saved);parts.body._memoryElement._cached=saved;host.animate(parts.shell,true,false);}
      parts.thought.hidden=!s.pending&&!s.reasoning;
      parts.thought.setAttribute('aria-busy',String(s.pending));
      parts.thought.setAttribute('aria-expanded',String(mode==='thought'));parts.recall.setAttribute('aria-expanded',String(mode==='recall'));
    }
  }
  function memoryContent(root,view){
    root.replaceChildren();
    const memory=view.memory;
    const messages={disabled:'该轮未启用记忆',empty:'该轮没有注入记忆',unavailable:'该轮没有可读取的历史记忆快照',incompatible:'历史记忆快照格式暂不兼容'};
    if(memory.status!=='available'){root.append(element('p',messages[memory.status]||'该轮记忆暂不可读取'));return;}
    root.append(element('small','该轮冻结的记忆；不重新运行当前召回。'));
    if(memory.truncated)root.append(element('p','当时的记忆注入有截断，以下按保存的实际片段显示。'));
    for(const policy of ['ALWAYS','RECALL']){
      const rows=memory.items.filter(item=>item.policy===policy);if(!rows.length)continue;
      root.append(element('h4',policy==='ALWAYS'?'ALWAYS · 常驻记忆':'RECALL · 关键词召回'));
      for(const item of rows){const section=element('section');section.className='recall-item';section.append(element('strong',item.title||'历史记忆 '+item.id));
        const meta=[labels[item.section]||item.section,item.matched_keyword?'匹配：'+item.matched_keyword:'',item.memory_version?'版本 '+item.memory_version:''].filter(Boolean).join(' · ');
        if(meta)section.append(element('small',meta));const content=element('p',item.content);content.className='recall-text';section.append(content);root.append(section);
      }
    }
    if(memory.partial_reference){root.append(element('h4','RECALL · 实际截断片段'));const text=element('p',memory.partial_reference);text.className='recall-text';root.append(text);}
    if(memory.legacy_metadata)root.append(element('small','部分历史记录未保存标题或分类；未从当前资料补写。'));
  }
  async function load(article,s,parts){
    const root=parts.body._memoryElement,ticket=epoch;
    article._recallController?.abort();const controller=new AbortController();article._recallController=controller;pending.add(controller);
    root.replaceChildren(element('p','正在读取该轮回忆…'));root.setAttribute('aria-busy','true');
    if(modes.get(key(s))==='recall')host.animate(parts.shell,true,false);
    try{
      if(!s.gid){root.replaceChildren(element('p',s.pending?'该轮生成尚未建立，请稍后重试':'这条历史回复没有可关联的 Generation'));return;}
      // Older installed APKs cache GET responses without respecting no-store. Do not
      // place private snapshots into that path; the web app remains fully supported.
      if(window.YanlanNative) {root.replaceChildren(element('p','当前原生客户端尚未提供安全的回忆读取能力，请使用网页版查看。'));return;}
      const result=cache.get(key(s))||await host.api('/conversations/'+encodeURIComponent(s.cid)+'/generations/'+encodeURIComponent(s.gid)+'/memory-snapshot',{signal:controller.signal});
      if(ticket!==epoch)return;
      if(result.generation_id!==s.gid||result.conversation_id!==s.cid||result.agent_id!==s.agentId)throw new Error('快照归属不匹配');
      if(cache.size>=20)cache.delete(cache.keys().next().value);cache.set(key(s),result);
      if(!article.isConnected){refresh();return;}
      parts.shell.style.height=parts.shell.getBoundingClientRect().height+'px';memoryContent(root,result);root._cached=result;
    }catch{
      if(ticket!==epoch||!article.isConnected||controller.signal.aborted)return;
      root.replaceChildren(element('p',navigator.onLine?'回忆读取失败，请重试':'网络已断开，暂时无法读取这轮回忆'));
      const retry=element('button','重试');retry.type='button';retry.className='quiet';retry.onclick=()=>load(article,s,parts);root.append(retry);
    }finally{
      pending.delete(controller);if(ticket===epoch&&article.isConnected){root.setAttribute('aria-busy','false');if(modes.get(key(s))==='recall')host.animate(parts.shell,true,false);}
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
    get active(){return !!host;},configure(value){host=value;refresh();},refresh,
    clearPrivateState(){epoch++;for(const c of pending)c.abort();pending.clear();modes.clear();cache.clear();for(const el of document.querySelectorAll('.recall-content'))el.replaceChildren();host=null;},
  };
})();
