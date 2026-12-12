import { bindValue } from '../bindings.js';
import { button, choiceField, element, scrub, segmented, toggle } from '../controls.js';
import { star } from './constants.js';

const categories={DAILY:'日常',AI_OPINIONS:'AI 观点',USER_OPINIONS:'猫猫观点',AGREEMENTS:'约定',INTIMACY:'具体亲密记录'};
const coreTitles={AI_PROFILE:'AI 档案',USER_PROFILE:'猫猫档案',ANNIVERSARIES:'纪念日',INTIMACY_PROFILE:'亲密偏好'};
const todoTitles={stale_review:'旧记忆复查',too_long:'长记忆筛查',possible_duplicate:'可能重复',possible_conflict:'可能矛盾',mixed_events:'多事情混杂'};
const labels={proposals:'待确认观点',history:'历史记忆', 'new-person':'新增社交人物'};
const fields={old_quota:['旧记忆复查',0,4,'条'],long_quota:['长记忆筛查',0,5,'条'],
  daily_cap:['当日新增待办',1,10,'条'],active_cap:['未完成待办',1,10,'条'],request_limit:['每日请求次数',1,3,'次']};
const checkKeys=['version','enabled','timezone','old_quota','long_quota','pair_quota','daily_cap','active_cap','request_limit','token_limit','output_limit'];
const enc=encodeURIComponent;
const text=(value)=>element('p','memory-copy',value);
const hash=value=>{
  let number=2166136261;
  for (const char of value) number=Math.imul(number^char.charCodeAt(0),16777619);
  return number>>>0;
};
const flat=(value,fields)=>Object.fromEntries(fields.map(key=>[key,value[key]]));
const note=(root,message,role='status')=>{
  const node=element('p','memory-meta',message);
  node.setAttribute('role',role);
  root.append(node);
  return node;
};

export function createMemoryBusiness(live,pid,{globalModels,legacy,signal}) {
  const lifetime=new AbortController();
  signal.addEventListener('abort',()=>lifetime.abort(),{once:true});
  const base='/agents/'+enc(pid);
  const meta=new Map(), revealed=new Map(), revealedPeople=new Map();
  let config, loading, cursor, links=[], review=[], people=[], fixed=[];
  let busy=false, writes=0, dirty=false, directoryCategory='', directoryQuery='';
  let calls=0, drawn=0;
  function position(id,prefix='memory') {
    const a=hash(pid+':'+prefix+':'+id),b=hash(id+'|'+pid);
    const angle=a/4294967296*Math.PI*2;
    const r=2.72+6.05*Math.sqrt(b/4294967296);
    return {x:star.x+r*Math.cos(angle),z:star.z+r*Math.sin(angle),time:(a%997)/996,weight:.14+(b%100)*.006};
  }
  function summary(row) {
    const slot=row.fixed_slot||(row.keywords?.includes('__yanlan_intimacy_preferences')?'INTIMACY_PROFILE':null);
    return {id:row.id,section:row.section,title:row.title,read_policy:row.read_policy,keywords:row.keywords??[],
      important:row.important,version:row.version,slot,state:row.lifecycle_state,deleted_at:row.deleted_at,
      date:row.created_at};
  }
  function point(row) {
    const created=Date.parse(row.date);
    return {...row,...position(row.id),label:(row.slot&&coreTitles[row.slot])||row.title,kind:row.slot?'core':'memory',
      category:row.slot?'核心记忆':categories[row.section]??row.section,
      ...(Number.isFinite(created)&&{time:Math.max(0,Math.min(1,(created-Date.UTC(2026,2,1))/(245*86400000)))})};
  }
  async function api(path,{method='GET',body,signal}={}) {
    const context=AbortSignal.any([lifetime.signal,...signal?[signal]:[]]);
    context.throwIfAborted();
    calls++;
    const data=await live.api(path,{method,body,signal:context});
    context.throwIfAborted();
    return data;
  }
  async function first({preserve=false}={}) {
    loading?.abort();
    const controller=loading=new AbortController(),request={signal:controller.signal};
    const [page,anchors,relations,todos,persons]=await Promise.all([
      api(base+'/memories/page',request),api(base+'/memories/anchors',request),
      api(base+'/memory-relations/page',request),api(base+'/memory-todos/today',request),
      api(base+'/social/person_search',{...request,method:'POST',body:{query:''}}),
    ]);
    controller.signal.throwIfAborted();

    if (!preserve) {meta.clear();revealed.clear();revealedPeople.clear();}
    for (const row of page.memories) meta.set(row.id,summary(row));
    fixed=anchors.memories.map(summary);
    for (const row of fixed) meta.set(row.id,row);
    if (!preserve) cursor=page.next_cursor;
    links=relations.relations.slice(0,300);
    review=(todos.items).map((row,i)=>({id:row.id,kind:'todo',label:row.titles.join('、'),
      category:(row.kinds??[]).map(kind=>todoTitles[kind]??kind).join(' · '),done:!['pending','deferred'].includes(row.status),
      ...position(row.id,'todo'),altitude:1.16+(i%5)*.47,phase:i*1.93}));
    people=(persons.result).map(row=>({id:row.id,kind:'person',label:row.data.name,keywords:row.data.aliases??[],
      category:row.owner==='USER'?'猫猫社交':'AI 社交',...position(row.id,'person')}));
    for (const id of revealedPeople.keys()) if (!people.some(row=>row.id===id)) revealedPeople.delete(id);
  }
  async function next(signal) {
    if (!cursor) return;
    const begin=cursor;
    const page=await api(base+'/memories/page?after='+enc(begin),{signal});
    if (begin!==cursor) return;
    for (const row of page.memories) meta.set(row.id,summary(row));
    cursor=page.next_cursor;
  }
  function sample() {
    const core=fixed.map(point);
    const memories=[];
    const included=new Set();
    const cap=96;
    for (const row of revealed.values()) {
      if (!row.slot&&!row.deleted_at&&row.state!=='superseded') {memories.push(point(row));included.add(row.id);}
    }
    for (const row of meta.values()) {
      if (memories.length>=cap) break;
      if (!row.slot&&!row.deleted_at&&row.state!=='superseded'&&!included.has(row.id)) memories.push(point(row));
    }
    drawn=memories.length;
    const drawnPeople=[...new Map([...revealedPeople,...people.map(row=>[row.id,row])]).values()].slice(0,36);
    return {memories,core,reviews:review,people:drawnPeople,
      relationships:links.map(link=>[link.from_memory_id,link.to_memory_id,link.reason])};
  }
  async function find(query,signal) {
    const result=await api(base+'/memories?query='+enc(query),{signal});
    return result.memories.map(summary);
  }
  async function search(query,signal) {
    const rows=await find(query,signal);
    const needle=query.toLocaleLowerCase();
    return [...rows.map(point),...people.filter(p=>[p.label,...p.keywords].some(value=>value.toLocaleLowerCase().includes(needle)))];
  }
  async function changed() {
    dirty=false;
    // Keep the loaded index and cursor. Only the bounded first page and the
    // shared visual metadata can change as a side effect of a mutation.
    try {
      await first({preserve:true});
    } catch(error) {
      business.refreshError?.(error);
    }
    business.change?.();
  }
  function reveal(entry) {
    if (entry.kind==='person') {
      revealedPeople.set(entry.id,entry);
      if (revealedPeople.size>12) revealedPeople.delete(revealedPeople.keys().next().value);
      return;
    }
    revealed.delete(entry.id);
    revealed.set(entry.id,summary({...entry,fixed_slot:entry.slot,created_at:entry.date,lifecycle_state:entry.state}));
    while (revealed.size>12) revealed.delete(revealed.keys().next().value);
  }
  function directory(root,points,{open,form}) {
    const filters=element('div','memory-directory-filters');
    const input=element('input');
    input.type='search'; input.placeholder='筛选已加载光点';input.value=directoryQuery;
    input.setAttribute('aria-label','筛选光点');
    const select=element('select');
    select.setAttribute('aria-label','光点分类');
    const choices=[['','全部'],['core','核心记忆'],...Object.entries(categories),['person','海洋 · 社交人物'],['todo','每日待办'],['setting','恒星设置']];
    for (const [value,label] of choices) {const option=element('option','',label);option.value=value;select.append(option);}
    select.value=directoryCategory;
    filters.append(input,select);
    const actions=element('div','memory-directory-actions');
    for (const [action,label] of Object.entries(labels)) {
      const control=button('',label);
      control.onclick=()=>form(action);
      actions.append(control);
    }
    const list=element('div');
    const more=button('','读取下一页');
    const status=note(root,'');
    root.prepend(filters,actions,list,more);
    let shown=45;
    function paint() {
      const candidates=new Map([...points,...Array.from(meta.values(),point),...people].map(entry=>[entry.id,entry]));
      const needle=directoryQuery.toLocaleLowerCase();
      const selected=[...candidates.values()].sort((a,b)=>Number(b.kind==='setting')-Number(a.kind==='setting')).filter(entry=>
        (!directoryCategory||[entry.kind,entry.section].includes(directoryCategory))&&
        (!needle||[entry.label,entry.category,...entry.keywords??[]].some(value=>value?.toLocaleLowerCase().includes(needle))));
      list.replaceChildren(...selected.slice(0,shown).map(entry=>{
        const control=button('',entry.label+(entry.kind==='todo'?' · '+entry.category:''));
        control.dataset.entry=entry.id;
        control.onclick=()=>open(points.find(point=>point.id===entry.id)??entry);
        return control;
      }));
      more.hidden=selected.length<=shown&&!cursor;
      more.textContent=selected.length>shown?'显示更多 · 已读取 '+meta.size:'读取下一页 · 已读取 '+meta.size;
      more.dataset.local=String(selected.length>shown);
      if (!selected.length) list.textContent='当前分组没有匹配光点。';
    }
    more.onclick=async()=>{
      more.disabled=true;
      try {if (more.dataset.local!=='true') await next();shown+=45;paint();}
      catch(error) {status.textContent=error.message;}
      finally {more.disabled=false;}
    };
    input.oninput=()=>{directoryQuery=input.value.trim();shown=45;paint();};
    select.onchange=()=>{directoryCategory=select.value;shown=45;paint();};
    paint();
  }

  function globalLink() {
    const control=button('physics-action','全局功能模型 ›');
    control.onclick=()=>globalModels();
    return control;
  }
  function configCard(root,key,signal) {
    const feedback=note(root,'读取中…');
    const draft=element('form','memory-config-form');
    root.prepend(draft);
    const path=base+(key==='recall'?'/memory-recall-reviewer':'/memory-checks');
    const request=(options={})=>api(path,{...options,signal});
    async function render() {
      let data=await request();
      signal.throwIfAborted();
      config=data.config;
      draft.replaceChildren();
      const binding=field=>bindValue(()=>config[field],value=>{
        config[field]=value;
        dirty=true;
        feedback.textContent='尚未保存';
      });
      if (key==='recall') {
        draft.append(segmented('召回方式',[['classic','经典关键词'],['v1','新召回 V1']],binding('formal_mode'),signal),
          toggle('影子对照',bindValue(()=>config.mode==='shadow',value=>{
            config.mode=value?'shadow':'off';dirty=true;feedback.textContent='尚未保存';
          }),signal),globalLink());
        const status={ready:'审核就绪',off:'影子对照关闭',model_unconfigured:'审核模型未配置',model_unavailable:'审核模型不可用'};
        feedback.textContent=(status[data.state]??data.state)+(data.embedding_state==='model_unconfigured'?' · Embedding 未配置':'');
      } else if (key==='runs') {
        const model=data.inspector?.model??'未配置';
        draft.append(text('整理员 · '+model),text('执行器 · '+({ready:'就绪',checkup_unavailable:'等待恢复',
          not_configured:'尚未配置',restricted_roles_required:'权限不足'}[data.worker_state]??data.worker_state)),globalLink());
        for (const run of data.runs) {
          const fold=element('details','memory-fold');
          fold.append(element('summary','',run.target_day+' · '+({completed:'已完成',failed:'异常'}[run.status]??run.status)),
            text('候选 '+run.candidate_count+' · 已检查 '+run.cursor+' · 请求 '+run.requests+' · 保留 Token '+run.reserved_tokens),
            ...(run.error_code?[text('异常 · '+run.error_code)]:[]));
          draft.append(fold);
        }
        if (!data.runs.length) draft.append(text('暂无整理记录'));
        feedback.textContent='';
        return;
      } else if (key==='review') {
        draft.append(toggle('每日整理',binding('enabled'),signal));
        const when=config.next_due_at;
        draft.append(text(!config.enabled?'每日整理已关闭':when?'下次整理 '+new Intl.DateTimeFormat('zh-CN',{timeZone:config.timezone,dateStyle:'short',timeStyle:'short'}).format(new Date(when)):'等待排程'));
        const active=data.counts.filter(row=>['pending','deferred'].includes(row.status)).reduce((total,row)=>total+row.count,0);
        draft.append(text('未完成待办 '+active+' 条 · '+(data.worker_state==='ready'?'执行器就绪':'执行器等待恢复')));
        const fold=element('details','memory-fold');fold.open=true;
        fold.append(element('summary','','每日抽样'));
        draft.append(fold);
        for (const id of ['old_quota','long_quota']) quota(fold,id);
        fold.append(text('超过 14 天的旧记忆可复查。超过 850 字的长记忆需读取全文。随机筛查从当天其余记忆中抽选，最多 5 条。'));
        feedback.textContent='';
      } else {
        for (const id of ['daily_cap','active_cap','request_limit']) quota(draft,id);
        const zones=Array.from(new Set(['UTC','Asia/Shanghai',config.timezone,...(Intl.supportedValuesOf?.('timeZone')??[])]));
        const picker=choiceField(draft,'整理时区',zones.map(value=>[value,value]),config.timezone);
        picker.addEventListener('change',()=>{config.timezone=picker.value;dirty=true;feedback.textContent='尚未保存';},{signal});
        feedback.textContent='';
      }
      const save=button('anchored-primary','保存设置');
      save.type='submit';
      draft.append(save);
      draft.onsubmit=async event=>{
        event.preventDefault();
        if (busy) return;
        busy=true;save.disabled=true;
        try {
          const body=key==='recall'?{...flat(config,['version','mode','formal_mode']),retrieval_version:data.retrieval_version}:flat(config,checkKeys);
          await request({method:'PUT',body});
          dirty=false;await render();feedback.textContent='已保存';
        } catch(error) {
          feedback.textContent=error.message;
          if (error.status===409) refreshButton.hidden=false;
        } finally {busy=false;save.disabled=false;}
      };
      function quota(parent,id) {
        const [label,min,max,unit]=fields[id];
        const show=bindValue(()=>Math.min(max,config[id]),value=>{
          config[id]=value;dirty=true;feedback.textContent='尚未保存';
        });
        if (id==='old_quota'&&config[id]>max) {
          parent.append(text('旧配置上限为 5，界面可将其改到 0–4 条。'));
        }
        parent.append(scrub(label,show,signal,{min,max,step:1,unit,pixelsPerStep:10}));
      }
    }
    const refreshButton=button('physics-action',key==='runs'?'刷新记录':'刷新设置');
    root.append(refreshButton);
    function retry() {
      if (dirty&&!confirm('放弃未保存的修改并重新读取？')) return;
      dirty=false;
      void render().catch(error=>{if (!signal.aborted) feedback.textContent=error.message;});
    }
    refreshButton.onclick=retry;
    retry();
  }

  function card(entry,signal,options) {
    const root=element('div','memory-business'+(entry.kind==='form'&&!entry.action?' memory-editor':''));
    dirty=false;
    root.addEventListener('input',e=>{if (e.target.closest('form')||e.target.closest('.memory-todo-card')) dirty=true;},{signal});
    root.addEventListener('change',e=>{if (e.target.closest('form')) dirty=true;},{signal});
    const host={api:async (path,req={})=>{
      const mutation=req.method&&req.method!=='GET'&& !path.endsWith('/person_search');
      if (mutation) writes++;
      try {
        const result=await api(path,{...req,signal});
        if (mutation) {
          for (const row of result.memories??(result.memory?[result.memory]:[])) {
            if (row.agent_id!==pid) continue;
            const summaryRow=summary(row);
            if (summaryRow.deleted_at||summaryRow.state==='superseded') {
              meta.delete(row.id);
              revealed.delete(row.id);
            } else {
              meta.set(row.id,summaryRow);
              if (revealed.has(row.id)||path.endsWith('/create')) reveal(point(summaryRow));
            }
          }
          if (req.body?.retain_sources===false) {
            for (const source of req.body.sources??[req.body]) {
              meta.delete(source.id);
              revealed.delete(source.id);
            }
          }
        }
        return result;
      } finally {if (mutation) writes--;}
    },changed,
      signal,find:q=>find(q,signal),records:()=>[...meta.values()],relations:()=>links,
      readRelations:async id=>{
        const response=await api(base+'/memory-relations',{signal});
        return response.relations.filter(row=>row.from_memory_id===id||row.to_memory_id===id);
      },
      ui:{go:page=>{if (page==='function-models') globalModels();}},
    };
    function later(action) {
      requestAnimationFrame(()=>{
        if (!signal.aborted) Promise.resolve().then(action).catch(error=>{if (!signal.aborted) note(root,error.message,'alert');});
      });
    }
    if (entry.kind==='setting') {
      if (entry.id==='diagnostics') later(async ()=>{
        await window.YanlanDiaryResources.memorySettings(root,pid,{...host,diagnosticsOnly:true});
        root.append(globalLink());
      });
      else later(()=>configCard(root,entry.id,signal));
    } else if (entry.kind==='todo') {
      const load=()=>window.YanlanMemoryChecks.todos(root,pid,{...host,inlineTodo:entry.id,
        reference:async (id,historical)=>{
          root.replaceChildren();
          const back=button('physics-action','返回待办详情');
          back.onclick=()=>void load();
          const outlet=element('div','');
          root.append(back,outlet);
          window.YanlanMemoryScene.mountInline(pid,{id,kind:'memory',action:historical?'versions':undefined},outlet,host);
        }});
      later(load);
    } else later(()=>window.YanlanMemoryScene.mountInline(pid,entry,root,{
      ...host,changed:async ()=>{
        await changed();
        if (entry.kind==='form'&&!entry.action) options.close();
      },
    }));
    return root;
  }
  const business={sample,reveal,search,directory,card,load:first,labels,
    canClose:()=>!busy&&!writes&&(!dirty||confirm('放弃未保存的修改？')),
    dispose:()=>lifetime.abort(),legacy,
    get stats(){return {calls,records:meta.size,drawn};},
  };
  return business;
}
