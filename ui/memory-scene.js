(() => {
  "use strict";
  const host = window.YanlanV03Host;
  if (!host) return;
  const api = host.api,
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
    memories = [],
    anchors = [],
    query = "",
    people = [];
  let oceanCleanup = null;
  const base = () => `/agents/${enc(id)}`;
  function clearPrivateState() {
    epoch++;
    oceanCleanup?.();
    oceanCleanup = null;
    cardEpoch++;
    panel?.remove();
    card?.remove();
    panel = null;
    card = null;
    id = "";
    memories = [];
    anchors = [];
    query = "";
    people = [];
    busy = false;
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
    done = async () => {
      card?.remove();
      card = null;
      await render();
    },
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
      await fn();
      if (panel === current && ticket === epoch) {
        await done();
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
  }
  async function render() {
    let memoryEnabled = false;
    const ticket = ++epoch,
      target = id,
      path = base();
    panel.dataset.zone = zone;
    panel.innerHTML = `<header><button type="button" data-back aria-label="返回">‹ 返回</button><h1>${{ stars: "星空", sky: "天空", sea: "海洋" }[zone]}</h1>${zone !== "portal" ? '<div class="memory-header-tools"><button type="button" data-search aria-label="搜索记忆">⌕</button><button type="button" data-new disabled aria-label="新增记忆">＋</button></div>' : "<span></span>"}</header><p data-status role="status"></p><form class="memory-search" data-memory-search ${query ? "" : "hidden"}><input name="query" type="search" aria-label="查找记忆" value="${esc(query)}" placeholder="标题、内容或关键词"><button type="submit">查找</button><button type="button" data-clear-search>清除</button></form><main data-world></main><footer class="memory-history-tools"><button type="button" data-proposals>待确认观点</button><button type="button" data-deleted-memories>已删除记忆</button></footer>`;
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
            'button,input,textarea,select,[tabindex="0"]',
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
      void render();
    };
    panel.querySelector("[data-clear-search]").onclick = () => {
      query = "";
      void render();
    };
    try {
      const cfg = (await api(path + "/settings")).settings;
      memoryEnabled = cfg.memory === "managed";
      let result = await api(path + "/memories?query=" + enc(query));
      let pins = await api(path + "/memories/anchors");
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
        result = await api(path + "/memories?query=" + enc(query));
        pins = await api(path + "/memories/anchors");
      }
      if (ticket !== epoch || target !== id) return;
      memories = result.memories || [];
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
      world.innerHTML =
        '<p class="memory-legend">金色 · 日常　薄荷色 · AI 观点　玫瑰色 · 猫猫观点</p><div class="memory-lights"></div>';
      lights(
        world.querySelector(".memory-lights"),
        memories.filter((m) =>
          ["DAILY", "AI_OPINIONS", "USER_OPINIONS"].includes(m.section),
        ),
      );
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
  function lights(root, items) {
    for (const m of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className =
        "memory-light " +
        ({ INTIMACY: "purple", AI_OPINIONS: "mint", USER_OPINIONS: "rose" }[
          m.section
        ] || "gold");
      b.dataset.memoryId = m.id;
      b.setAttribute("aria-label", m.title);
      b.title = m.title;
      b.innerHTML = zone === "stars" ? "✦" : "•";
      b.style.setProperty(
        "--light-shift",
        (m.id.charCodeAt(m.id.length - 1) % 9) - 4 + "px",
      );
      b.onclick = () => memoryCard(m.id);
      root.append(b);
    }
    if (!items.length)
      root.innerHTML =
        '<p class="memory-empty">这里还没有记忆。点右上角 ＋，留下一点光。</p>';
  }
  function dismissCard() {
    if (busy || !card) return;
    const opener = card._opener;
    card.remove();
    card = null;
    panel
      ?.querySelectorAll(".relationship-person.selected")
      .forEach((n) => n.classList.remove("selected"));
    (opener?.isConnected ? opener : panel?.querySelector("[data-back]"))?.focus(
      { preventScroll: true },
    );
  }
  function showCard(title, { plain = false, person = false } = {}) {
    const opener = document.activeElement;
    cardEpoch++;
    card?.remove();
    card = document.createElement("section");
    card.className = "memory-card-mask";
    card._opener = opener;
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", title);
    card.innerHTML = `<article class="memory-card ${plain ? "memory-card--plain" : ""} ${person ? "memory-card--person" : ""}" tabindex="-1">${plain ? "" : `<header><h2>${esc(title)}</h2>${person ? "" : '<button type="button" data-close aria-label="关闭记忆卡片">×</button>'}</header>`}<p data-status role="status"></p><div data-card-body></div></article>`;
    panel.append(card);
    const close = dismissCard;
    card.querySelector("[data-close]")?.addEventListener("click", close);
    card.onclick = (e) => {
      if (e.target === card) close();
    };
    card.querySelector(".memory-card").focus();
    return card.querySelector("[data-card-body]");
  }
  async function memoryCard(memoryId) {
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
    body.innerHTML = `${!anchor ? `<button type="button" class="memory-policy policy-${m.read_policy.toLowerCase()}" data-policy aria-label="读取规则：${m.read_policy}；点击切换" title="MANUAL → RECALL → ALWAYS"><span></span><small>${m.read_policy}</small></button>` : ""}<div class="memory-text" tabindex="0" role="button" aria-label="双击编辑记忆"></div>${(m.appends || []).map((a) => `<p class="memory-append">${esc(a.content)}</p>`).join("")}${`<details class="memory-card-actions"><summary>记录与历史</summary>${!anchor?'<button type="button" data-edit>编辑</button><button type="button" data-append>追加</button>':''}<button type="button" data-delete>${anchor ? "清空内容" : "删除记忆"}</button><button type="button" data-history>完整历史</button></details>`}<div data-revisions></div>`;
    body.querySelector("[data-history]").onclick=()=>void memoryHistory(m.id);
    const text = body.querySelector(".memory-text");
    text.textContent = m.content || "双击开始记录";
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
      if (next === "RECALL" && !m.keywords.length) {
        editMemory(body, m, next);
        status("RECALL 需要关键词，请填写后保存。");
        return;
      }
      void write(
        () =>
          updateMemory(
            m,
            m.content,
            m.title,
            m.keywords,
            next,
            m.type === "OPINION"
              ? `用户将读取规则从 ${m.read_policy} 调整为 ${next}`
              : undefined,
          ),
        () => memoryCard(m.id),
      );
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
        );
    });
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
          const entry=document.createElement('details'),heading=document.createElement('summary');heading.textContent=({create:'创建',update:'更新正文',append:'追加',clear:'清空',delete:'删除',restore:'恢复',change_opinion:'观点修订'}[h.operation]||h.operation)+' · '+new Date(h.created_at).toLocaleString();entry.append(heading);
          const meta=document.createElement('small');meta.textContent=(String(h.source).startsWith('user:')?'用户操作':String(h.source).startsWith('tool')?'模型工具':h.source)+' · '+({fact_update:'事实更新',correction:'文字修正',change:'观点改变',withdrawal:'观点撤回'}[h.change_kind]||'')+' '+(h.reason||'');entry.append(meta);
          for(const [side,label]of [['before','修改前'],['after','修改后']])if(h[side]){
            const text=document.createElement('p');text.className='memory-history-text';text.textContent=label+'：'+(h[side].content||'（空）')+'\n'+(h[side].appends||[]).map(a=>'[追加] '+a.content).join('\n');entry.append(text);
            if(!h.legacy&&!h[side].deleted_at){const restore=document.createElement('button');restore.type='button';restore.textContent='恢复'+label+'版本';restore.onclick=()=>void write(()=>api(base()+'/memories/'+enc(memoryId)+'/restore',{method:'POST',body:{history_id:h.id,side,expected_version:version,reason:'用户在历史页明确选择恢复'}}),()=>memoryCard(memoryId));entry.append(restore);}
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
    const target=showCard('已删除记忆'),ticket=epoch;
    try{
      const result=await api(base()+'/memories?include_deleted=true');if(ticket!==epoch||!target.isConnected)return;
      target.replaceChildren();const rows=result.memories.filter(m=>m.deleted_at);
      if(!rows.length)target.textContent='没有已删除的记忆。';
      for(const m of rows){const button=document.createElement('button');button.type='button';button.textContent=m.title+' · 查看与恢复历史';button.onclick=()=>void memoryHistory(m.id);target.append(button);}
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
    const sections =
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
  async function personCard(personId) {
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
    show("profile");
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
  window.YanlanMemoryScene = Object.freeze({ open, clearPrivateState });
})();
