(() => {
  "use strict";
  const host = window.YanlanV03Host;
  if (!host) return;
  let embedded;
  const api = (path, options) => embedded ? embedded.api(path, options) : host.api(path, options),
    enc = encodeURIComponent;
  const esc = (v) =>
    String(v ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const field = (label, name, value = "", type = "text") =>
    `<label>${esc(label)}<input type="${type}" name="${name}" value="${esc(value)}" autocomplete="off"></label>`;
  const area = (label, name, value = "") =>
    `<label>${esc(label)}<textarea name="${name}">${esc(value)}</textarea></label>`;
  const keys = (v) =>
    String(v || "")
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  let panel = null,
    card = null,
    id = "",
    zone = "stars",
    owner = "ASSISTANT",
    pageIndex = 0,
    cardEpoch = 0,
    epoch = 0,
    busy = false,
    relations = [],
    allMemories = [],
    starPage = 0,
    memories = [],
    anchors = [],
    query = "",
    people = [];
  let oceanCleanup = null,starCleanup=null,skyCleanup=null,skyGraph=null,skyCamera=null,skyPositions=new Map();
  const base = () => `/agents/${enc(id)}`;
  function clearPrivateState() {
    epoch++;
    skyCleanup?.();skyCleanup=null;skyGraph=null;skyCamera=null;skyPositions.clear();
    starCleanup?.();starCleanup=null;
    oceanCleanup?.();
    oceanCleanup = null;
    cardEpoch++;
    panel?.remove();
    card?.remove();
    panel = null;
    card = null;
    id = "";
    memories = [];
    relations = [];
    allMemories = [];
    starPage = 0;
    anchors = [];
    query = "";
    people = [];
    busy = false;
    embedded = undefined;
    embeddedMemoryId = undefined;
  }
  function status(text, error = false) {
    const el = (card || panel)?.querySelector("[data-status]");
    if (el) {
      el.textContent = text;
      el.setAttribute("role", error ? "alert" : "status");
    }
  }
  async function write(
    fn,
    done,
  ) {
    if (busy) return;
    busy = true;
    const current = panel,
      ticket = epoch;
    const controls = [
      ...(card || panel).querySelectorAll("button,input,select,textarea"),
    ].filter((e) => !e.disabled);
    controls.forEach((e) => (e.disabled = true));
    status("保存中…");
    try {
      const result=await fn();
      if (panel === current && ticket === epoch) {
        await embedded?.changed();
        if (panel !== current || ticket !== epoch) return;
        if (done) await done();
        else if (embedded) {
          if(result?.memory?.deleted_at) await deletedMemories();
          else if(result?.memory?.id) await memoryCard(result.memory.id);
          else if(result?.memories?.length) await memoryCard(result.memories[0].id);
          else if(result?.result?.person_id) await personCard(result.result.person_id,"events");
          else if(result?.result?.data?.name&&!result.result.deleted_at) await personCard(result.result.id);
          else if(result?.result?.deleted_at) showCard("人物已删除");
          else if(embeddedMemoryId) await memoryCard(embeddedMemoryId);
        } else {
          card?.remove();
          card=null;
          await render();
        }
        status("已保存");
      }
    } catch (e) {
      if (panel === current) status(e.message || "保存失败", true);
    } finally {
      if (panel === current) busy = false;
      controls.forEach((e) => {
        if (e.isConnected) e.disabled = false;
      });
    }
  }
  async function open(agentId, options = {}) {
    if (busy) return;
    clearPrivateState();
    id = agentId;
    owner = "ASSISTANT";
    zone = ["stars", "sky", "sea"].includes(options.zone)
      ? options.zone
      : "stars";
    panel = document.createElement("section");
    panel.className = "memory-scene";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "伙伴记忆");
    document.body.append(panel);
    await render();
    if(options.historyId)await memoryHistory(options.historyId);
    else if(options.memoryId)await memoryCard(options.memoryId);
  }
  async function render() {
    if (embedded) { relations = embedded.relations(); allMemories = embedded.records(); return; }
    skyCleanup?.();skyCleanup=null;skyGraph=null;
    starCleanup?.();starCleanup=null;
    let memoryEnabled = false;
    const ticket = ++epoch,
      target = id,
      path = base();
    panel.dataset.zone = zone;
    panel.innerHTML = `<header><button type="button" data-back aria-label="返回">‹ 返回</button><h1>${{ stars: "星空", sky: "天空", sea: "海洋" }[zone]}</h1>${zone !== "portal" ? '<div class="memory-header-tools"><button type="button" data-search aria-label="搜索记忆">⌕</button><button type="button" data-new disabled aria-label="新增记忆">＋</button></div>' : "<span></span>"}</header><p data-status role="status"></p><form class="memory-search" data-memory-search ${query ? "" : "hidden"}><input name="query" type="search" aria-label="查找记忆" value="${esc(query)}" placeholder="标题、内容或关键词"><button type="submit">查找</button><button type="button" data-clear-search>清除</button></form><main data-world></main><footer class="memory-history-tools"><button type="button" data-proposals>待确认观点</button><button type="button" data-deleted-memories>历史记忆</button></footer>`;
    panel.querySelector("[data-back]").onclick = () => {
      if (busy) return;
      clearPrivateState();
    };
    panel.onkeydown = (e) => {
      if (e.key === "Escape" && !busy) {
        if (card) {
          dismissCard();
        } else clearPrivateState();
      }
      if (e.key === "Tab") {
        const root = card || panel;
        const list = [
          ...root.querySelectorAll(
            'button,summary,input,textarea,select,[tabindex="0"]',
          ),
        ].filter((el) => !el.disabled && el.offsetParent !== null);
        if (e.shiftKey && document.activeElement === list[0]) {
          e.preventDefault();
          list.at(-1)?.focus();
        } else if (!e.shiftKey && document.activeElement === list.at(-1)) {
          e.preventDefault();
          list[0]?.focus();
        }
      }
    };
    panel.querySelector("[data-back]").focus();
    panel.querySelector("[data-proposals]").onclick=()=>void opinionProposals();
    panel.querySelector("[data-deleted-memories]").onclick=()=>void deletedMemories();
    panel.querySelector("[data-search]")?.addEventListener("click", () => {
      const f = panel.querySelector("[data-memory-search]");
      f.hidden = !f.hidden;
      if (!f.hidden) f.querySelector("input").focus();
    });
    panel.querySelector("[data-memory-search]").onsubmit = (e) => {
      e.preventDefault();
      query = e.currentTarget.elements.query.value.trim();
      if(zone==="sky"&&skyGraph){applySkySearch();return;}
      starPage=0;
      void render();
    };
    panel.querySelector("[data-clear-search]").onclick = () => {
      query = "";
      if(zone==="sky"&&skyGraph){applySkySearch();return;}
      starPage=0;
      void render();
    };
    try {
      const cfg = (await api(path + "/settings")).settings;
      memoryEnabled = cfg.memory === "managed";
      let result = zone==="sky"?{memories:await loadPages(path+"/memories/page","memories",ticket)}:await api(path + "/memories?query=" + enc(query));
      let pins = await api(path + "/memories/anchors");
      const relationResult = zone==="sky"?{relations:await loadPages(path+"/memory-relations/page","relations",ticket)}:zone!=="sea"?await api(path+"/memory-relations"):{relations:[]};
      const unfiltered=query&&zone!=="sky"?(await api(path+"/memories")).memories:result.memories;
      if (
        cfg.memory === "managed" &&
        !pins.memories?.some((m) =>
          m.keywords?.includes("__yanlan_intimacy_preferences"),
        )
      ) {
        await api(path + "/settings", {
          method: "PUT",
          body: { memory: "managed", tools: cfg.tools },
        });
        result = zone==="sky"?{memories:await loadPages(path+"/memories/page","memories",ticket)}:await api(path + "/memories?query=" + enc(query));
        pins = await api(path + "/memories/anchors");
      }
      if (ticket !== epoch || target !== id) return;
      memories = result.memories || [];
      relations = relationResult.relations || [];
      allMemories = unfiltered || [];
      anchors = pins.memories || [];
      if (zone === "sea") {
        const r = await api(path + "/social/person_search", {
          method: "POST",
          body: { query },
        });
        if (ticket !== epoch) return;
        people = r.result || [];
      }
    } catch (e) {
      if (ticket === epoch) status(e.message, true);
      return;
    }
    if (ticket !== epoch || !panel) return;
    const world = panel.querySelector("[data-world]");
    if (zone === "stars") {
      const slots = [
        ["AI_PROFILE", "☾", "AI 档案"],
        ["USER_PROFILE", "✦", "猫猫档案"],
        ["ANNIVERSARIES", "✦", "纪念日"],
        [
          "INTIMACY_PROFILE",
          "✦",
          "亲密偏好 · " +
            (anchors.find((m) =>
              m.keywords.includes("__yanlan_intimacy_preferences"),
            )?.read_policy === "ALWAYS"
              ? "必读"
              : "未设为必读"),
        ],
      ];
      world.innerHTML = `<div class="memory-anchors">${slots.map(([slot, icon, label]) => `<button type="button" class="memory-anchor ${slot === "AI_PROFILE" ? "moon" : ""}" data-slot="${slot}"><span>${icon}</span><small>${label}</small></button>`).join("")}</div><p class="memory-legend">金色 · 约定　紫色 · 具体亲密记录</p><div class="memory-lights"></div>`;
      world.querySelectorAll("[data-slot]").forEach(
        (el) =>
          (el.onclick = () => {
            const m = anchors.find((m) =>
              el.dataset.slot === "INTIMACY_PROFILE"
                ? m.keywords?.includes("__yanlan_intimacy_preferences")
                : m.fixed_slot === el.dataset.slot,
            );
            if (m) void memoryCard(m.id);
            else status("请先在联系人设置启用记忆，再编辑固定资料。");
          }),
      );
      lights(
        world.querySelector(".memory-lights"),
        memories.filter(
          (m) =>
            !m.fixed_slot &&
            !m.keywords.includes("__yanlan_intimacy_preferences") &&
            ["AGREEMENTS", "INTIMACY"].includes(m.section),
        ),
      );
    } else if (zone === "sky") {
      await sky(world,ticket);
      if(ticket!==epoch)return;
    } else await ocean(world, ticket);
    if (!memoryEnabled) {
      const note = document.createElement("p");
      note.className = "memory-disabled-note";
      note.textContent = "当前记忆未启用；查看和编辑不会自动开启召回。";
      world.prepend(note);
    }
    const addButton = panel.querySelector("[data-new]");
    if (addButton) addButton.disabled = false;
    panel
      .querySelector("[data-new]")
      ?.addEventListener("click", () =>
        zone === "sea" ? personForm() : newMemory(),
      );
  }
  async function loadPages(path,key,ticket){
    const records=[],seen=new Set();let after='';
    for(let page=0;page<100;page++){
      const result=await api(path+(after?'?after='+enc(after):''));
      if(ticket!==epoch)throw Error('页面已关闭');
      for(const row of result[key]){if(!seen.has(row.id)){records.push(row);seen.add(row.id);}}
      if(!result.next_cursor)return records;
      if(result.next_cursor===after)throw Error('记忆分页未前进，请重试');after=result.next_cursor;
    }
    throw Error('记忆数量超过本页安全加载上限；未显示不完整星图');
  }
  function applySkySearch(){
    if(!skyGraph)return;const q=query.toLowerCase();
    const visible=memories.filter(m=>['DAILY','AI_OPINIONS','USER_OPINIONS'].includes(m.section));
    const hits=q?new Set(visible.filter(m=>(m.title+' '+m.content+' '+m.keywords.join(' ')).toLowerCase().includes(q)).map(m=>m.id)):null;
    skyGraph.setMatches(hits);const count=panel.querySelector('[data-sky-search-count]');if(count)count.textContent=hits?'找到 '+hits.size+' 条':'';
  }
  async function sky(world,ticket){
    world.innerHTML='<p class="sky-legend"><span class="sky-gold">● 日常</span><span class="sky-mint">● AI 观点</span><span class="sky-rose">● 猫猫观点</span></p><div class="sky-stage"><div class="sky-graph-host"></div><nav class="sky-zoom" aria-label="星图缩放"><button type="button" data-sky-zoom="1.3" aria-label="放大星图">＋</button><button type="button" data-sky-zoom="0.77" aria-label="缩小星图">−</button><button type="button" data-sky-fit>全图</button></nav><p class="sky-count" data-sky-count></p><p class="sky-empty" hidden>这里还没有记忆。</p></div><p class="sky-search-count" data-sky-search-count role="status"></p><p class="sky-sr-only" data-sky-announce aria-live="polite"></p><details class="memory-star-list"><summary>记忆列表</summary><div data-sky-list></div></details>';
    const items=memories.filter(m=>['DAILY','AI_OPINIONS','USER_OPINIONS'].includes(m.section)),ids=new Set(items.map(m=>m.id));
    const links=relations.filter(r=>ids.has(r.from_memory_id)&&ids.has(r.to_memory_id)),host=world.querySelector('.sky-graph-host');
    let worker=null,disposed=false,timer=null,cancelLayout=()=>{};const start=performance.now();
    const graph=window.YanlanSkyGraph.create(host,{initialCamera:()=>skyCamera,reducedMotion:()=>matchMedia('(prefers-reduced-motion: reduce)').matches,announce:text=>{world.querySelector('[data-sky-announce]').textContent=text;},onOpen:memoryId=>void memoryCard(memoryId),onSettled:()=>{world.dataset.skySettled='true';}});skyGraph=graph;
    skyCleanup=()=>{disposed=true;skyCamera=graph.getCamera();worker?.terminate();clearTimeout(timer);cancelLayout();graph.destroy();};
    let positions;
    try{positions=await new Promise((resolve,reject)=>{
      cancelLayout=()=>reject(Error("页面已关闭"));worker=new Worker('/shared/memory-sky-layout-worker.js');timer=setTimeout(()=>reject(Error('布局超时')),5000);
      worker.onerror=()=>reject(Error('布局不可用'));worker.onmessage=({data})=>data.error?reject(Error('布局不可用')):resolve(new Map(data.positions));
      worker.postMessage({seed:id+':sky:graph-v1',ids:[...ids],links:links.map(r=>({source:r.from_memory_id,target:r.to_memory_id})),pinned:[...skyPositions].filter(([id])=>ids.has(id))});
    });}catch{
      // Worker/CSP unavailable: deterministic O(n) placement, no prose or persistent cache.
      positions=new Map(items.map(m=>{const h=window.YanlanMemoryLayout.hash(id+':'+m.id),a=h/4294967295*Math.PI*2,r=20+Math.sqrt(h%10000)*3;return[m.id,skyPositions.get(m.id)||{x:Math.cos(a)*r,y:Math.sin(a)*r}];}));world.dataset.layoutFallback='true';
    }finally{worker?.terminate();clearTimeout(timer);}
    if(disposed||ticket!==epoch)return;skyPositions=positions;world.dataset.layoutMs=String(performance.now()-start);
    graph.setData(items,links,positions,{animate:skyCamera===null});
    world.querySelector('[data-sky-count]').textContent=items.length+' 条记忆 · '+links.length+' 条关联';world.querySelector('.sky-empty').hidden=items.length>0;
    world.querySelectorAll('[data-sky-zoom]').forEach(b=>b.onclick=()=>graph.zoomBy(Number(b.dataset.skyZoom)));world.querySelector('[data-sky-fit]').onclick=()=>graph.fit();
    const list=world.querySelector('[data-sky-list]');for(const m of items){const b=document.createElement('button');b.type='button';b.textContent=m.title;b.dataset.skyList=m.id;b.onclick=()=>{graph.focusNode(m.id);graph.ensureVisible(m.id);void memoryCard(m.id);};list.append(b);}
    applySkySearch();
    // Metadata-only diagnostics for real-browser verification; never private prose or storage.
    host._graph=graph;
  }
  function setMemoryPolicy(body,m,next){
    if(next===m.read_policy)return;
    if(next==='RECALL'&&!m.keywords.length){editMemory(body,m,next);status('RECALL 需要关键词，请填写后保存。');return;}
    void write(()=>updateMemory(m,m.content,m.title,m.keywords,next,m.type==='OPINION'?`用户将读取规则从 ${m.read_policy} 调整为 ${next}`:undefined),()=>memoryCard(m.id));
  }
  function decorateSkyCard(body,m,historical){
    const article=body.closest('.memory-card');article.classList.add('sky-paper-card');article.dataset.section=m.section;
    const meta=document.createElement('p');meta.className='sky-card-meta';meta.textContent=({DAILY:'日常',AI_OPINIONS:'AI 观点',USER_OPINIONS:'猫猫观点'}[m.section]||m.section)+' · '+new Date(m.updated_at).toLocaleDateString()+' · v'+m.version;body.prepend(meta);
    const primary=document.createElement('div');primary.className='sky-primary';for(const key of ['edit','append']){const b=body.querySelector('[data-'+key+']');if(b)primary.append(b);}body.querySelector('.memory-text').after(primary);
    const policy=body.querySelector('[data-policy]');if(policy){policy.hidden=true;const section=document.createElement('section');section.className='sky-card-section';section.innerHTML='<h3>读取规则</h3><div class="sky-policy-options" role="group" aria-label="读取规则"></div><p class="fineprint"></p>';
      for(const[value,label]of [['MANUAL','手动'],['RECALL','召回'],['ALWAYS','必读']]){const b=document.createElement('button');b.type='button';b.textContent=label;b.dataset.skyPolicy=value;b.setAttribute('aria-pressed',String(m.read_policy===value));b.onclick=()=>setMemoryPolicy(body,m,value);section.querySelector('div').append(b);}section.querySelector('p').textContent=m.keywords.join(' · ');primary.after(section);
    }
    const history=document.createElement('details');history.className='sky-card-section';history.innerHTML='<summary>版本与历史</summary>';const full=body.querySelector('[data-history]');if(full)history.append(full);const appended=document.createElement('button');appended.type='button';appended.textContent='追加历史';appended.onclick=()=>void memoryHistory(m.id,true);history.append(appended,body.querySelector('[data-revisions]'));body.append(history);
    const relation=body.querySelector('[data-relations] details');if(relation){relation.open=true;relation.classList.add('sky-card-section');const controlled=[...relation.querySelectorAll('[data-relation-manage],[data-relation-action="link"],[data-relation-action="create_related"]')];for(const b of controlled)b.hidden=true;
      if(!historical){const manage=document.createElement('button');manage.type='button';manage.textContent='管理关联';manage.dataset.manageRelations='';manage.setAttribute('aria-expanded','false');manage.onclick=()=>{const on=manage.getAttribute('aria-expanded')!=='true';manage.setAttribute('aria-expanded',String(on));controlled.forEach(b=>b.hidden=!on);};relation.append(manage);}
    }
    const organize=document.createElement('details');organize.className='sky-card-section';organize.innerHTML='<summary>整理</summary>';for(const b of body.querySelectorAll('[data-relation-action="split"],[data-relation-action="merge"]'))organize.append(b);if(organize.children.length>1)body.append(organize);
    const remove=body.querySelector('[data-delete]');if(remove){const danger=document.createElement('section');danger.className='sky-card-danger';danger.append(remove);body.append(danger);}body.querySelector('.memory-card-actions')?.remove();
  }

  function lights(root, items) {
    starCleanup?.();starCleanup=null;
    const order=items.slice().sort((a,b)=>window.YanlanMemoryLayout.hash(id+zone+a.id)-window.YanlanMemoryLayout.hash(id+zone+b.id));
    const size=12,total=Math.ceil(order.length/size);starPage=Math.max(0,Math.min(starPage,total-1));
    const shown=order.slice(starPage*size,(starPage+1)*size),width=root.clientWidth||320,height=420;
    const positions=window.YanlanMemoryLayout.scatter(id+':'+zone+':v1',shown.map(m=>m.id),width,height);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.classList.add('memory-relations');svg.setAttribute('viewBox','0 0 100 100');svg.setAttribute('preserveAspectRatio','none');svg.setAttribute('aria-hidden','true');root.append(svg);
    for(const r of relations){const a=positions.get(r.from_memory_id),b=positions.get(r.to_memory_id);if(!a||!b)continue;
      const line=document.createElementNS(svg.namespaceURI,'line');line.setAttribute('x1',a.x);line.setAttribute('y1',a.y);line.setAttribute('x2',b.x);line.setAttribute('y2',b.y);line.dataset.from=r.from_memory_id;line.dataset.to=r.to_memory_id;svg.append(line);
    }
    for(const m of shown){const p=positions.get(m.id),b=document.createElement('button');b.type='button';b.className='memory-light '+({INTIMACY:'purple',AI_OPINIONS:'mint',USER_OPINIONS:'rose'}[m.section]||'gold');b.dataset.memoryId=m.id;b.setAttribute('aria-label',m.title);b.setAttribute('aria-haspopup','dialog');b.title=m.title;b.innerHTML=zone==='stars'?'✦':'✧';b.style.left=p.x+'%';b.style.top=p.y+'%';b.onclick=()=>void memoryCard(m.id);root.append(b);}
    if(!items.length){const p=document.createElement('p');p.className='memory-empty';p.textContent=query?'没有找到记忆。':'这里还没有记忆。';root.append(p);}
    const tools=document.createElement('nav');tools.className='memory-star-navigation';tools.setAttribute('aria-label','记忆星点分批');
    for(const [label,delta]of [['上一片',-1],['下一片',1]]){if(total<2)break;const b=document.createElement('button');b.type='button';b.textContent=label;b.disabled=delta<0?starPage===0:starPage>=total-1;b.onclick=()=>{starPage+=delta;root.replaceChildren();tools.remove();list.remove();lights(root,items);};tools.append(b);}
    const list=document.createElement('details');list.className='memory-star-list';list.innerHTML='<summary>记忆列表</summary>';
    for(const m of order){const b=document.createElement('button');b.type='button';b.textContent=m.title;b.onclick=()=>void memoryCard(m.id);list.append(b);}
    root.after(tools,list);
    let lastWidth=width;const observer=new ResizeObserver(()=>{
      if(!root.isConnected){observer.disconnect();return;}const width=root.clientWidth;if(!width||Math.abs(width-lastWidth)<1)return;lastWidth=width;
      const updated=window.YanlanMemoryLayout.scatter(id+':'+zone+':v1',shown.map(m=>m.id),width,height);
      root.querySelectorAll('[data-memory-id]').forEach(b=>{const p=updated.get(b.dataset.memoryId);b.style.left=p.x+'%';b.style.top=p.y+'%';});
      svg.querySelectorAll('line').forEach(line=>{const a=updated.get(line.dataset.from),b=updated.get(line.dataset.to);line.setAttribute('x1',a.x);line.setAttribute('y1',a.y);line.setAttribute('x2',b.x);line.setAttribute('y2',b.y);});
    });observer.observe(root);starCleanup=()=>observer.disconnect();
  }
  function selectStar(memoryId){
    skyGraph?.select(memoryId);
    panel?.querySelectorAll('[data-memory-id]').forEach(n=>{n.classList.toggle('selected',n.dataset.memoryId===memoryId);n.setAttribute('aria-pressed',String(n.dataset.memoryId===memoryId));});
    panel?.querySelectorAll('.memory-relations line').forEach(n=>n.classList.toggle('selected',n.dataset.from===memoryId||n.dataset.to===memoryId));
  }
  function dismissCard() {
    if (busy || !card) return;
    const opener = card._opener;
    cardEpoch++;
    selectStar(null);
    card.remove();
    card = null;
    if(zone==="sky")for(const node of panel.children)node.inert=false;
    panel
      ?.querySelectorAll(".relationship-person.selected")
      .forEach((n) => n.classList.remove("selected"));
    (opener?.isConnected ? opener : panel?.querySelector("[data-back]"))?.focus(
      { preventScroll: true },
    );
  }
  function showCard(title, { plain = false, person = false } = {}) {
    const opener = card?._opener || document.activeElement;
    cardEpoch++;
    card?.remove();
    card = document.createElement("section");
    if (embedded) {
      const article = document.createElement("article");
      article.className = "memory-card memory-inline-card";
      const heading = document.createElement("h2");
      heading.textContent = title;
      const feedback = document.createElement("p");
      feedback.dataset.status = "";
      feedback.setAttribute("role", "status");
      const body = document.createElement("div");
      body.dataset.cardBody = "";
      article.append(heading, feedback, body);
      card.append(article);
      panel.append(card);
      return body;
    }
    card.className = "memory-card-mask";
    card._opener = opener;
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", title);
    card.innerHTML = `<article class="memory-card ${plain ? "memory-card--plain" : ""} ${person ? "memory-card--person" : ""}" tabindex="-1">${plain ? "" : `<header><h2>${esc(title)}</h2>${person ? "" : '<button type="button" data-close aria-label="关闭记忆卡片">×</button>'}</header>`}<p data-status role="status"></p><div data-card-body></div></article>`;
    panel.append(card);
    if(zone==="sky"){for(const node of panel.children)if(node!==card)node.inert=true;card.classList.add("sky-card-mask");}
    const close = dismissCard;
    card.querySelector("[data-close]")?.addEventListener("click", close);
    card.onclick = (e) => {
      if (e.target === card) close();
    };
    card.querySelector(".memory-card").focus();
    return card.querySelector("[data-card-body]");
  }
  let embeddedMemoryId;
  async function memoryCard(memoryId) {
    if (embedded) embeddedMemoryId=memoryId;
    selectStar(memoryId);
    const request = ++cardEpoch;
    const ticket = epoch;
    let m;
    try {
      m = (await api(base() + "/memories/" + enc(memoryId))).memory;
    } catch (e) {
      status(e.message, true);
      return;
    }
    if (ticket !== epoch || request !== cardEpoch) return;
    const anchor =
      m.fixed_slot ||
      (m.keywords.includes("__yanlan_intimacy_preferences")
        ? "INTIMACY_PROFILE"
        : null);
    const body = showCard(
      anchor
        ? {
            AI_PROFILE: "AI 档案",
            USER_PROFILE: "猫猫档案",
            ANNIVERSARIES: "纪念日",
            INTIMACY_PROFILE: "亲密偏好",
          }[anchor] || m.title
        : m.title,
      { plain: !!anchor },
    );
    const historical = m.lifecycle_state === "superseded" || Boolean(m.deleted_at);
    body.innerHTML = `${!anchor && !historical ? `<button type="button" class="memory-policy policy-${m.read_policy.toLowerCase()}" data-policy aria-label="读取规则：${m.read_policy}；点击切换" title="MANUAL → RECALL → ALWAYS"><span></span><small>${m.read_policy}</small></button>` : ""}<div class="memory-text" ${historical ? 'data-readonly="true"' : 'tabindex="0" role="button" aria-label="双击编辑记忆"'}></div>${(m.appends || []).map((a) => `<p class="memory-append">${esc(a.content)}</p>`).join("")}${`<details class="memory-card-actions"><summary>记录与历史</summary>${!anchor&&!historical?'<button type="button" data-edit>编辑</button><button type="button" data-append>追加</button>':''}${historical?"":`<button type="button" data-delete>${anchor ? "清空内容" : "删除记忆"}</button>`}<button type="button" data-history>完整历史</button></details>`}<div data-revisions></div><div data-relations></div>`;
    if (embedded) {
      const fold = document.createElement("details");
      fold.innerHTML = "<summary>关联记忆</summary>";
      body.querySelector("[data-relations]").append(fold);
      fold.addEventListener("toggle", async () => {
        if (!fold.open || fold.dataset.loaded) return;
        fold.dataset.loaded = "true";
        try {
          relations = await embedded.readRelations(m.id);
          if (!fold.isConnected) return;
          await relationDetails(body,m);
          body.querySelector("[data-relations] details:not([data-loaded])")?.setAttribute("open","");
          fold.remove();
        } catch (error) {delete fold.dataset.loaded; status(error.message,true);}
      });
    } else await relationDetails(body,m);
    body.querySelector("[data-history]").onclick=()=>void memoryHistory(m.id);
    const text = body.querySelector(".memory-text");
    text.textContent = m.content || (historical ? "（空）" : "双击开始记录");
    if (!historical) {
      text.ondblclick = () => editMemory(body, m);
      let touch = null;
      text.onpointerup = (e) => {
        if (e.pointerType !== "touch") return;
        const now = performance.now();
        if (
          touch &&
          now - touch.time < 350 &&
          Math.hypot(e.clientX - touch.x, e.clientY - touch.y) < 20
        ) {
          touch = null;
          editMemory(body, m);
        } else touch = { time: now, x: e.clientX, y: e.clientY };
      };
      text.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          editMemory(body, m);
        }
      };
    }
    body
      .querySelector("[data-edit]")
      ?.addEventListener("click", () => editMemory(body, m));
    for (const revision of (m.revisions || []).slice(0, 3)) {
      const el = document.createElement("details");
      el.className = "memory-revision";
      const heading = document.createElement("summary");
      const opinion = ["AI_OPINIONS", "USER_OPINIONS"].includes(m.section);
      heading.textContent = (opinion ? "观点修订" : "正文修订") + (revision.reason ? "：" + revision.reason : "");
      const detail = document.createElement("div");
      detail.style.whiteSpace = "pre-wrap";
      detail.textContent =
        (opinion ? "原观点：" : "原内容：") +
        revision.old_content +
        (opinion ? "\n新观点：" : "\n新内容：") +
        revision.new_content +
        "\n时间：" +
        revision.created_at;
      el.append(heading, detail);
      body.querySelector("[data-revisions]").append(el);
    }
    body.querySelector("[data-policy]")?.addEventListener("click", () => {
      const next = { MANUAL: "RECALL", RECALL: "ALWAYS", ALWAYS: "MANUAL" }[
        m.read_policy
      ];
      setMemoryPolicy(body,m,next);
    });
    body.querySelector("[data-append]")?.addEventListener("click", () => {
      const target = showCard("追加记忆");
      target.innerHTML = `<form>${area("补充内容", "content")}<button type="submit">保存追加</button></form>`;
      target.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const content = e.currentTarget.elements.content.value;
        void write(() =>
          api(base() + "/memories/append", {
            method: "POST",
            body: { id: m.id, content, expected_version:m.version },
          }),
        );
      };
    });
    body.querySelector("[data-delete]")?.addEventListener("click", () => {
      if (
        confirm(
          anchor
            ? "清空这份固定资料的内容？槽位会保留。"
            : "删除这条记忆？",
        )
      )
        void write(() =>
          api(base() + "/memories/" + (anchor ? "clear" : "delete"), {
            method: "POST",
            body: { id: m.id, expected_version:m.version },
          }),
          embedded && !anchor ? () => {
            // A successful delete no longer has a readable detail resource.
            embeddedMemoryId = undefined;
            showCard("记忆已删除");
          } : undefined,
        );
    });
    if(zone==='sky'&&!anchor)decorateSkyCard(body,m,historical);
  }
  const relationLabels={same_topic:'同主题',continues:'后续发展',revises:'认知修正',split_from:'拆分来源'};
  async function relationDetails(body,m){
    const root=body.querySelector('[data-relations]');
    const links=relations.filter(r=>r.from_memory_id===m.id||r.to_memory_id===m.id);
    const fold=document.createElement('details');fold.className='memory-card-actions';fold.innerHTML='<summary>关联记忆'+(links.length?' · '+links.length:'')+'</summary>';root.append(fold);
    for(const r of links){const other=r.from_memory_id===m.id?r.to_memory_id:r.from_memory_id,title=r.from_memory_id===m.id?r.to_title:r.from_title;
      const row=document.createElement('div'),b=document.createElement('button');b.type='button';b.textContent=relationLabels[r.kind]+' · '+title;b.onclick=async()=>{const target=allMemories.find(n=>n.id===other)||anchors.find(n=>n.id===other);if (!embedded && target) {zone=['DAILY','AI_OPINIONS','USER_OPINIONS'].includes(target.section)?'sky':'stars';await render();}void memoryCard(other);};row.append(b);
      if(m.lifecycle_state!=='superseded'&&r.from_state!=='superseded'&&r.to_state!=='superseded'){const remove=document.createElement('button');remove.type='button';remove.textContent='解除';remove.setAttribute('aria-label','解除与'+title+'的关联');remove.onclick=()=>void write(()=>api(base()+'/memories/link',{method:'POST',body:{operation_key:crypto.randomUUID(),reason:'用户解除关系',from_id:r.from_memory_id,to_id:r.to_memory_id,from_version:(r.from_memory_id===m.id?m.version:r.from_current_version),to_version:(r.to_memory_id===m.id?m.version:r.to_current_version),kind:r.kind,remove:true,relation_version:r.version}}));remove.dataset.relationManage='';row.append(remove);}const note=document.createElement('small');note.textContent=(r.reason||'')+' · '+new Date(r.created_at).toLocaleDateString();row.append(note);fold.append(row);
    }
    for(const [action,label]of [['link','建立关联'],['create_related','新建关联记忆'],['split','拆分'],['merge','合并']]){
      if(m.lifecycle_state==='superseded'||m.important&&action!=='link')continue;const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=()=>relationForm(m,action);b.dataset.relationAction=action;fold.append(b);
    }
    if(m.lifecycle_state==='superseded'){const note=document.createElement('p');note.textContent='已被取代 · 只读。可在完整历史中恢复版本。';root.prepend(note);}
  }
  function relationForm(m,action){
    if(m.lifecycle_state==='superseded')return;
    const body=showCard({link:'建立关联',create_related:'新建关联记忆',split:'拆分记忆',merge:'合并记忆'}[action]),available=allMemories.filter(n=>n.id!==m.id&&(!['merge'].includes(action)||n.section===m.section&&!n.important));
    const selection=available.map(n=>`<label><input type="${action==='merge'?'checkbox':'radio'}" name="target" value="${esc(n.id)}">${esc(n.title)}</label>`).join('');
    body.innerHTML=`<form class="memory-relation-form">${['link','merge'].includes(action)?'<details open><summary>选择记忆</summary>'+selection+'</details>':''}${action==='link'?'<details open><summary>关系</summary>'+Object.entries(relationLabels).map(([k,v])=>`<label><input type="radio" name="kind" value="${k}" ${k==='same_topic'?'checked':''}>${v}</label>`).join('')+'</details>':''}${action==='split'?'<div data-parts>'+[0,1].map(n=>field('标题 '+(n+1),'title'+n)+area('正文 '+(n+1),'content'+n)).join('')+'</div><button type="button" data-more-part>再加一条</button>':action!=='link'?field('标题','title')+area('正文','content'):''}${['split','merge'].includes(action)?'<label><input type="checkbox" name="retain" checked>同时保留来源为当前有效记忆</label>':''}${field('原因','reason')}<button type="submit">保存</button></form>`;
    let partCount=2;body.querySelector('[data-more-part]')?.addEventListener('click',e=>{body.querySelector('[data-parts]').insertAdjacentHTML('beforeend',field('标题 '+(partCount+1),'title'+partCount)+area('正文 '+(partCount+1),'content'+partCount));partCount++;if(partCount>=8)e.currentTarget.disabled=true;});
    if (embedded && ["link","merge"].includes(action)) {
      const options = body.querySelector("details");
      const search = document.createElement("input");
      search.type = "search";search.placeholder = "查找关联目标";
      search.setAttribute("aria-label","查找关联目标");
      const trigger = document.createElement("button");
      trigger.type = "button";trigger.textContent = "查找";
      const list = document.createElement("div");
      const original = [...options.querySelectorAll("label")];
      list.append(...original);
      options.append(search,trigger,list);
      trigger.onclick = async () => {
        if (!search.value.trim()) return;
        trigger.disabled = true;
        try {
          const found = await embedded.find(search.value.trim());
          if (!list.isConnected) return;
          const known = new Set(available.map(row => row.id));
          const picked = new Set([...list.querySelectorAll("input:checked")].map(input=>input.value));
          const rows = found.filter(row=>row.id!==m.id&&(action!=="merge"||row.section===m.section&&!row.important));
          for(const row of rows) if(!known.has(row.id)) available.push(row);
          list.replaceChildren(...available.filter(row=>picked.has(row.id)||rows.some(match=>match.id===row.id)).map(row=>{
            const label=document.createElement("label"), input=document.createElement("input");
            input.type=action==="merge"?"checkbox":"radio"; input.name="target";input.value=row.id;
            input.checked=picked.has(row.id);label.append(input,row.title);return label;
          }));
        } catch(error) {status(error.message,true);} finally {trigger.disabled=false;}
      };
    }
    const operationKey=crypto.randomUUID();
    body.querySelector('form').onsubmit=e=>{e.preventDefault();const f=e.currentTarget,args={operation_key:operationKey,reason:f.elements.reason.value},entry=(title,content)=>({title,content,keywords:m.keywords,read_policy:m.read_policy});let method=action;
      if(action==='link'){const chosen=available.find(n=>n.id===f.elements.target?.value);if(!chosen){status('请选择记忆',true);return;}Object.assign(args,{from_id:m.id,from_version:m.version,to_id:chosen.id,to_version:chosen.version,kind:f.elements.kind.value});}
      else if(action==='create_related'){method='create';Object.assign(args,entry(f.elements.title.value,f.elements.content.value),{section:m.section,related_to:[{id:m.id,expected_version:m.version,kind:'continues'}]});}
      else if(action==='split')Object.assign(args,{id:m.id,expected_version:m.version,parts:Array.from({length:partCount},(_,n)=>entry(f.elements['title'+n].value,f.elements['content'+n].value)),retain_sources:f.elements.retain.checked});
      else Object.assign(args,{sources:[{id:m.id,expected_version:m.version},...[...f.querySelectorAll('[name=target]:checked')].map(n=>{const target=available.find(m=>m.id===n.value);return{id:target.id,expected_version:target.version};})],result:entry(f.elements.title.value,f.elements.content.value),retain_sources:f.elements.retain.checked});
      void write(()=>api(base()+'/memories/'+method,{method:'POST',body:args}));
    };
  }
  async function memoryHistory(memoryId,appendOnly=false) {
    const target=showCard('记忆历史'),ticket=epoch;
    target.innerHTML='<button type="button" data-history-kind>切换版本／追加历史</button><div data-history-list></div><button type="button" data-history-more>读取历史</button><p data-status role="status"></p>';
    const list=target.querySelector('[data-history-list]'),more=target.querySelector('[data-history-more]');let cursor=null,version;
    target.querySelector('[data-history-kind]').onclick=()=>void memoryHistory(memoryId,!appendOnly);
    async function load(){
      more.disabled=true;
      try{
        const page=await api(base()+'/memories/'+enc(memoryId)+(appendOnly?'/append-history?limit=10':'/history?limit=10')+(cursor?'&before='+enc(cursor):''));
        if(ticket!==epoch||!target.isConnected)return;version=page.current_version;
        for(const h of page.items){
          if(appendOnly){const entry=document.createElement('p');entry.className='memory-history-text';entry.textContent=new Date(h.created_at).toLocaleString()+' · '+(h.currently_active?'当前有效':'历史保留')+'\n'+h.content;list.append(entry);continue;}
          const entry=document.createElement('details'),heading=document.createElement('summary');heading.textContent=({create:'创建',update:'更新正文',append:'追加',clear:'清空',delete:'删除',restore:'恢复',change_opinion:'观点修订',supersede:'被取代',relation_operation:'关联操作'}[h.operation]||h.operation)+' · '+new Date(h.created_at).toLocaleString();entry.append(heading);
          const meta=document.createElement('small');meta.textContent=(String(h.source).startsWith('user:')?'用户操作':String(h.source).startsWith('tool')?'模型工具':h.source)+' · '+({fact_update:'事实更新',correction:'文字修正',change:'观点改变',withdrawal:'观点撤回'}[h.change_kind]||'')+' '+(h.reason||'');entry.append(meta);
          for(const [side,label]of [['before','修改前'],['after','修改后']])if(h[side]){
            const text=document.createElement('p');text.className='memory-history-text';text.textContent=label+'：'+(h[side].content||'（空）')+'\n'+(h[side].appends||[]).map(a=>'[追加] '+a.content).join('\n');entry.append(text);
            if(!h.legacy&&!h[side].deleted_at){const restore=document.createElement('button');restore.type='button';restore.textContent='恢复'+label+'版本为当前记忆';restore.onclick=()=>void write(()=>api(base()+'/memories/'+enc(memoryId)+'/restore',{method:'POST',body:{history_id:h.id,side,expected_version:version,reason:'用户在历史页明确选择恢复'}}),()=>memoryCard(memoryId));entry.append(restore);}
          }
          if(h.legacy){const hint=document.createElement('small');hint.textContent='旧格式历史不完整，仅供查看，不推测缺失内容。';entry.append(hint);}
          list.append(entry);
        }
        if(!list.children.length)list.textContent='还没有历史记录。';cursor=page.next_cursor;more.hidden=!cursor;more.textContent='更早的历史';
      }catch(e){status(e.message,true);}finally{if(more.isConnected)more.disabled=false;}
    }
    more.onclick=()=>void load();await load();
  }
  async function opinionProposals(){
    const target=showCard('待确认的用户观点'),ticket=epoch;target.innerHTML='<p>读取中…</p><p data-status role="status"></p>';
    try{
      const result=await api(base()+'/memory-proposals');if(ticket!==epoch||!target.isConnected)return;
      target.replaceChildren();
      if(!result.proposals.length){target.textContent='没有待确认的观点。';return;}
      for(const p of result.proposals){const box=document.createElement('section'),data=p.before_state,request=data.request;
        const title=document.createElement('h3');title.textContent=request.title||'用户观点修改';box.append(title);
        const text=document.createElement('p');text.className='memory-history-text';text.textContent='原内容：'+(data.base_snapshot?.content||'（新增）')+'\n拟修改：'+(request.new_content??request.content??data.action)+'\n原因：'+(request.reason||'未提供')+'\n基于版本：'+(request.expected_version||'新增');box.append(text);
        for(const [action,label]of [['confirm','确认这次修改'],['reject','不采纳']]){const button=document.createElement('button');button.type='button';button.textContent=label;button.onclick=()=>void write(()=>api(base()+'/memory-proposals/'+enc(p.id)+'/'+action,{method:'POST',body:{}}),()=>opinionProposals());box.append(button);}
        target.append(box);
      }
      const note=document.createElement('p');note.dataset.status='';note.setAttribute('role','status');target.append(note);
    }catch(e){status(e.message,true);}
  }
  async function deletedMemories(){
    const target=showCard('历史记忆'),ticket=epoch;
    try{
      const result=await api(base()+'/memories?include_deleted=true');if(ticket!==epoch||!target.isConnected)return;
      target.replaceChildren();const rows=result.memories.filter(m=>m.deleted_at||m.lifecycle_state==='superseded');
      if(!rows.length)target.textContent='没有已删除或被取代的记忆。';
      for(const m of rows){const button=document.createElement('button');button.type='button';button.textContent=m.title+(m.lifecycle_state==='superseded'?' · 已被取代':'')+' · 查看与恢复历史';button.onclick=()=>void memoryHistory(m.id);target.append(button);}
    }catch(e){status(e.message,true);}
  }
  function updateMemory(m, content, title, keywords, policy, reason) {
    return api(
      `/agents/${enc(m.agent_id)}` +
        "/memories/" +
        (m.type === "OPINION" ? "change_opinion" : "update"),
      {
        method: "POST",
        body: {
          id: m.id, expected_version:m.version,
          ...(m.type === "OPINION"
            ? { new_content: content, reason, change_kind:'change' }
            : { content }),
          title,
          keywords,
          read_policy: policy,
        },
      },
    );
  }
  function editMemory(
    body,
    m,
    policy = m.keywords.includes("__yanlan_intimacy_preferences")
      ? "ALWAYS"
      : m.read_policy,
  ) {
    if(m.lifecycle_state==="superseded")return;
    const anchor =
      !!m.fixed_slot || m.keywords.includes("__yanlan_intimacy_preferences");
    body.innerHTML = anchor
      ? `<form class="anchor-editor"><textarea name="content" aria-label="记忆内容">${esc(m.content)}</textarea><div data-star-save></div></form>`
      : `<form>${field("标题", "title", m.title)}${area("记忆", "content", m.content)}${field("召回关键词（逗号分隔）", "keywords", m.keywords.join("，"))}${m.type === "OPINION" ? field("观点修订原因", "reason") : ""}<button type="submit">保存</button><button type="button" data-cancel>取消</button></form>`;
    body.querySelector("textarea").focus();
    body
      .querySelector("[data-cancel]")
      ?.addEventListener("click", () => memoryCard(m.id));
    const form = body.querySelector("form");
    const save = () =>
      write(
        () =>
          updateMemory(
            m,
            form.elements.content.value,
            form.elements.title?.value || m.title,
            anchor ? m.keywords : keys(form.elements.keywords.value),
            policy,
            form.elements.reason?.value,
          ),
        () => memoryCard(m.id),
      );
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!anchor) void save();
    };
    if (anchor)
      window.YanlanStarSave.mount(body.querySelector("[data-star-save]"), save);
  }
  function newMemory() {
    const body = showCard("留下一条记忆");
    const sections = embedded ? [["DAILY","日常"],["AI_OPINIONS","AI 观点"],["USER_OPINIONS","猫猫观点"],["AGREEMENTS","约定"],["INTIMACY","具体亲密记录"]] :
      zone === "stars"
        ? [
            ["AGREEMENTS", "约定"],
            ["INTIMACY", "具体亲密记录"],
          ]
        : [
            ["DAILY", "日常"],
            ["AI_OPINIONS", "AI 观点"],
            ["USER_OPINIONS", "猫猫观点"],
          ];
    body.innerHTML = `<form><label>分类<select name="section">${sections.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>${field("标题", "title")}${area("记忆", "content")}<label>读取规则<select name="policy"><option value="MANUAL">MANUAL · 手动读取</option><option value="RECALL">RECALL · 条件召回</option><option value="ALWAYS">ALWAYS · 必读</option></select></label>${field("召回关键词（逗号分隔）", "keywords")}<button type="submit">保存记忆</button></form>`;
    if (embedded) {
      for (const control of body.querySelectorAll("input,textarea")) {
        const label=control.closest("label");
        const labelText=label.textContent.trim();
        const span=document.createElement("span");
        span.className="memory-sr";
        span.textContent=labelText;
        label.replaceChildren(span,control);
        control.placeholder=labelText;
        control.required=control.name==="title"||control.name==="content";
      }
    }
    body.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      void write(() =>
        api(base() + "/memories/create", {
          method: "POST",
          body: {
            section: f.elements.section.value,
            title: f.elements.title.value,
            content: f.elements.content.value,
            read_policy: f.elements.policy.value,
            keywords: keys(f.elements.keywords.value),
          },
        }),
      );
    };
  }
  async function ocean(world, ticket) {
    if (ticket !== epoch) return;
    oceanCleanup?.();
    const selected = people.filter((p) => p.owner === owner),
      limit = 12;
    const shown = people
      .filter((p) => p.owner !== owner)
      .slice(0, 12)
      .concat(selected.slice(pageIndex * limit, (pageIndex + 1) * limit));
    world.innerHTML = `<div data-ocean-pager></div><div class="ocean-paging">${pageIndex ? '<button type="button" data-prev>上一页</button>' : ""}${selected.length > (pageIndex + 1) * limit ? '<button type="button" data-next>下一页</button>' : ""}</div>`;
    const viewport = world.querySelector("[data-ocean-pager]");
    oceanCleanup = window.YanlanRelationshipStars.mountPager(viewport, shown, {
      owner,
      onSelect: (p) => void personCard(p.id),
      onChange: (next) => {
        if (ticket !== epoch) return;
        owner = next;
        pageIndex = 0;
        void ocean(world, ticket).then(() =>
          world
            .querySelector(".relationship-stars:not([inert])")
            ?.focus({ preventScroll: true }),
        );
      },
    });
    if (!selected.length) {
      const note = document.createElement("p");
      note.className = "memory-empty";
      note.textContent = "还没有认识的人，点 ＋ 添加。";
      viewport.querySelector(".relationship-stars:not([inert])").append(note);
    }
    world.querySelector("[data-prev]")?.addEventListener("click", () => {
      pageIndex--;
      void ocean(world, ticket);
    });
    world.querySelector("[data-next]")?.addEventListener("click", () => {
      pageIndex++;
      void ocean(world, ticket);
    });
  }
  function personForm(person) {
    const body = showCard(person ? "编辑人物" : "认识一个人"),
      p = person?.data || {};
    body.innerHTML = `<form>${person ? "" : `<label>归属<select name="owner"><option value="ASSISTANT" ${owner === "ASSISTANT" ? "selected" : ""}>AI 社交</option><option value="USER" ${owner === "USER" ? "selected" : ""}>猫猫社交</option></select></label>`}${field("姓名", "name", p.name)}${field("别名（逗号分隔）", "aliases", (p.aliases || []).join("，"))}${area("第一印象", "first_impression", p.first_impression)}${area("当前看法", "opinion", p.opinion)}${field("认识方式", "met_how", p.met_how)}${field("联系方式（可留空）", "contact", p.contact)}<button type="submit">保存人物</button></form>`;
    body.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.currentTarget));
      data.aliases = keys(data.aliases);
      if (person) {data.id = person.id;data.expected_version=person.version;}
      void write(() =>
        api(
          base() + "/social/" + (person ? "person_update" : "person_create"),
          { method: "POST", body: data },
        ),
      );
    };
  }
  async function personCard(personId, initialTab="profile") {
    const request = ++cardEpoch;
    const ticket = epoch;
    let p;
    try {
      p = (
        await api(base() + "/social/person_get", {
          method: "POST",
          body: { id: personId },
        })
      ).result;
    } catch (e) {
      status(e.message, true);
      return;
    }
    if (ticket !== epoch || request !== cardEpoch) return;
    const body = showCard(p.data.name, { person: true });
    body.innerHTML =
      '<div data-person-view tabindex="0" aria-label="右滑或右箭头查看事件，左滑返回资料"></div>';
    const show = (tab) => {
      const view = body.querySelector("[data-person-view]");
      if (tab === "profile") {
        view.innerHTML =
          Object.entries({
            name: "姓名",
            aliases: "别名",
            first_impression: "第一印象",
            opinion: "当前看法",
            met_how: "认识方式",
            contact: "联系方式",
          })
            .map(
              ([key, label]) =>
                `<p><small>${label}</small><span>${esc(Array.isArray(p.data[key]) ? p.data[key].join("、") : p.data[key] || "未填写")}</span></p>`,
            )
            .join("") +
          '<button type="button" data-edit>编辑人物</button><button type="button" data-delete>删除人物</button>';
        view.querySelector("[data-edit]").onclick = () => personForm(p);
        view.querySelector("[data-delete]").onclick = () => {
          if (confirm("删除这个人物？其事件将退出召回。"))
            void write(() =>
              api(base() + "/social/person_delete", {
                method: "POST",
                body: { id: p.id, expected_version:p.version },
              }),
            );
        };
      } else {
        view.innerHTML =
          '<button type="button" data-new-event>＋ 添加事件</button>';
        view.querySelector("[data-new-event]").onclick = () => eventForm(p.id);
        for (const event of p.events || []) {
          const el = document.createElement("button");
          el.type = "button";
          el.className = "ocean-event";
          el.textContent = event.title + "\n" + event.content;
          el.onclick = () => eventForm(p.id, event);
          view.append(el);
        }
      }
    };
    body
      .querySelectorAll("[data-tab]")
      .forEach((b) => (b.onclick = () => show(b.dataset.tab)));
    body.onkeydown = (e) => {
      if (e.target.closest("input,textarea,button")) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        show("events");
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        show("profile");
      }
    };
    let drag = null, suppressClick = false;
    body.addEventListener("click", e => {if(suppressClick){e.preventDefault();e.stopImmediatePropagation();suppressClick=false;}}, true);
    body.style.touchAction = "pan-y";
    body.onpointerdown = (e) => {
      if (e.button !== 0 || e.target.closest("input,textarea,select")) return;
      drag = {id:e.pointerId,x:e.clientX,y:e.clientY,horizontal:false};
    };
    body.onpointermove = (e) => {
      if (drag?.id !== e.pointerId) return;
      const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
      if (!drag.horizontal && Math.abs(dy)>12 && Math.abs(dy)>Math.abs(dx)) {drag=null;return;}
      if (!drag.horizontal && Math.abs(dx)>10 && Math.abs(dx)>Math.abs(dy)*1.4) {
        drag.horizontal=true;
        body.setPointerCapture(e.pointerId);
      }
    };
    body.onpointerup = (e) => {
      if (drag?.id !== e.pointerId) return;
      const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
      drag=null;
      if (Math.abs(dx)<Math.abs(dy)*1.4) return;
      if (Math.abs(dx)>45) {suppressClick=true;setTimeout(()=>{suppressClick=false;},350);}
      if (dx>45) show("events");
      else if (dx < -45) show("profile");
    };
    body.onpointercancel = () => {drag=null;};
    body.onlostpointercapture = (e) => {if (e.target === body) drag=null;};
    if (embedded) {
      const region = document.createElement("nav");
      for (const [tab,label] of [["profile","人物资料"],["events","人物事件"]]) {
        const control = document.createElement("button");
        control.type = "button";control.textContent = label;
        control.onclick = () => show(tab);
        region.append(control);
      }
      body.prepend(region);
    }
    show(initialTab);
  }
  function eventForm(personId, event) {
    const body = showCard(event ? "编辑事件" : "记录事件");
    body.innerHTML = `<form>${field("事件标题", "title", event?.title)}${area("内容", "content", event?.content)}${field("召回关键词", "keywords", (event?.keywords || []).join("，"))}${event ? "" : field("发生时间 Unix 毫秒（可留空）", "occurred_at", "", "number")}<button type="submit">保存事件</button>${event ? '<button type="button" data-delete>删除事件</button>' : ""}</form>`;
    body.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const f = e.currentTarget,
        data = {
          title: f.elements.title.value,
          content: f.elements.content.value,
          keywords: keys(f.elements.keywords.value),
          ...(event
            ? { id: event.id, expected_version:event.version }
            : {
                person_id: personId,
                ...(f.elements.occurred_at.value
                  ? { occurred_at: Number(f.elements.occurred_at.value) }
                  : {}),
              }),
        };
      void write(() =>
        api(base() + "/social/" + (event ? "event_update" : "event_create"), {
          method: "POST",
          body: data,
        }),
      );
    };
    body.querySelector("[data-delete]")?.addEventListener("click", () => {
      if (confirm("删除这条人物事件？"))
        void write(() =>
          api(base() + "/social/event_delete", {
            method: "POST",
            body: { id: event.id, expected_version:event.version },
          }),
        );
    });
  }
  function mountInline(agentId, entry, root, options) {
    clearPrivateState();
    embedded = options;
    id=agentId;
    zone="field";
    panel=document.createElement("div");
    const feedback=document.createElement("p");
    feedback.dataset.status="";
    feedback.setAttribute("role","status");
    panel.append(feedback);
    root.append(panel);
    const target = panel;
    relations=options.relations();
    allMemories=options.records();
    options.signal.addEventListener("abort",()=>{
      if (panel===target) clearPrivateState();
    },{once:true});
    if (entry.action==="proposals") void opinionProposals();
    else if (entry.action==="history") void deletedMemories();
    else if (entry.action==="new-person") personForm();
    else if (entry.action==="versions") void memoryHistory(entry.id);
    else if (entry.kind==="person") void personCard(entry.id);
    else if (entry.kind==="form") newMemory();
    else void memoryCard(entry.id);
  }
  window.YanlanMemoryScene = Object.freeze({ open, clearPrivateState, mountInline });
})();
