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
    zone = "portal",
    owner = "ASSISTANT",
    view = "graph",
    pageIndex = 0,
    cardEpoch = 0,
    epoch = 0,
    busy = false,
    memories = [],
    anchors = [],
    query = "",
    people = [];
  const base = () => `/agents/${enc(id)}`;
  function clearPrivateState() {
    epoch++;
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
    zone = ["stars","sky","sea"].includes(options.zone) ? options.zone : "portal";
    panel = document.createElement("section");
    panel.className = "memory-scene";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "记忆世界");
    document.body.append(panel);
    await render();
  }
  async function navigate(next) {
    if (busy) return;
    card?.remove();
    card = null;
    zone = next;
    query = "";
    pageIndex = 0;
    await render();
  }
  async function render() {
    let memoryEnabled = false;
    const ticket = ++epoch,
      target = id,
      path = base();
    panel.dataset.zone = zone;
    panel.innerHTML = `<header><button type="button" data-back aria-label="返回">‹ 返回</button><h1>${{ portal: "记忆世界", stars: "星空", sky: "天空", sea: "海洋" }[zone]}</h1>${zone !== "portal" ? '<div class="memory-header-tools"><button type="button" data-search aria-label="搜索记忆">⌕</button><button type="button" data-new disabled aria-label="新增记忆">＋</button></div>' : "<span></span>"}</header><p data-status role="status"></p><form class="memory-search" data-memory-search ${query ? "" : "hidden"}><input name="query" type="search" aria-label="查找记忆" value="${esc(query)}" placeholder="标题、内容或关键词"><button type="submit">查找</button><button type="button" data-clear-search>清除</button></form><main data-world></main>`;
    panel.querySelector("[data-back]").onclick = () => {
      if (busy) return;
      if (zone === "portal") clearPrivateState();
      else void navigate("portal");
    };
    panel.onkeydown = (e) => {
      if (e.key === "Escape" && !busy) {
        if (card) {
          card.remove();
          card = null;
        } else if (zone === "portal") clearPrivateState();
        else void navigate("portal");
      }
      if (e.key === "Tab") {
        const root = card || panel;
        const list = [
          ...root.querySelectorAll("button,input,textarea,select"),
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
    if (zone === "portal") {
      world.innerHTML =
        '<div class="memory-portal"><button type="button" class="realm realm-stars" data-zone="stars"><span>星空<small>档案 · 约定 · 亲密</small></span></button><button type="button" class="realm realm-sky" data-zone="sky"><span>天空<small>日常 · 观点</small></span></button><button type="button" class="realm realm-sea" data-zone="sea"><span>海洋<small>AI 社交 · 猫猫社交</small></span></button><svg class="memory-river" viewBox="0 0 100 160" preserveAspectRatio="none" aria-hidden="true"><path class="river-bank" d="M0 61 Q24 35 46 61 T100 50 M46 61 Q30 89 57 112 T50 160"/><path class="river-current" d="M0 61 Q24 35 46 61 T100 50 M46 61 Q30 89 57 112 T50 160"/></svg></div>';
      world
        .querySelectorAll("[data-zone]")
        .forEach((el) => (el.onclick = () => navigate(el.dataset.zone)));
    } else if (zone === "stars") {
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
  function showCard(title) {
    cardEpoch++;
    card?.remove();
    card = document.createElement("section");
    card.className = "memory-card-mask";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", title);
    card.innerHTML = `<article class="memory-card"><header><h2>${esc(title)}</h2><button type="button" data-close aria-label="关闭记忆卡片">×</button></header><p data-status role="status"></p><div data-card-body></div></article>`;
    panel.append(card);
    card.querySelector("[data-close]").onclick = () => {
      if (!busy) {
        card.remove();
        card = null;
      }
    };
    card.querySelector("[data-close]").focus();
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
    );
    body.innerHTML = `${!anchor ? `<button type="button" class="memory-policy policy-${m.read_policy.toLowerCase()}" data-policy aria-label="读取规则：${m.read_policy}；点击切换" title="MANUAL → RECALL → ALWAYS"><span></span><small>${m.read_policy}</small></button>` : ""}<div class="memory-text" tabindex="0" role="button" aria-label="双击编辑记忆"></div>${(m.appends || []).map((a) => `<p class="memory-append">${esc(a.content)}</p>`).join("")}<div class="memory-card-actions"><button type="button" data-edit>编辑</button><button type="button" data-append>追加</button><details><summary aria-label="更多操作">⋯</summary><button type="button" data-delete>${m.fixed_slot ? "清空内容" : "删除记忆"}</button></details></div><div data-revisions></div>`;
    const text = body.querySelector(".memory-text");
    text.textContent = m.content || "双击开始记录";
    text.ondblclick = () => editMemory(body, m);
    text.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        editMemory(body, m);
      }
    };
    body.querySelector("[data-edit]").onclick = () => editMemory(body, m);
    for (const revision of (m.revisions || []).slice(0, 3)) {
      const el = document.createElement("details");
      el.className = "memory-revision";
      const heading = document.createElement("summary");
      heading.textContent = "观点修订：" + revision.reason;
      const detail = document.createElement("div");
      detail.style.whiteSpace = "pre-wrap";
      detail.textContent =
        "原观点：" +
        revision.old_content +
        "\n新观点：" +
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
    body.querySelector("[data-append]").onclick = () => {
      const target = showCard("追加记忆");
      target.innerHTML = `<form>${area("补充内容", "content")}<button type="submit">保存追加</button></form>`;
      target.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const content = e.currentTarget.elements.content.value;
        void write(() =>
          api(base() + "/memories/append", {
            method: "POST",
            body: { id: m.id, content },
          }),
        );
      };
    };
    body.querySelector("[data-delete]").onclick = () => {
      if (
        confirm(
          m.fixed_slot
            ? "清空这份固定资料的内容？槽位会保留。"
            : "删除这条记忆？",
        )
      )
        void write(() =>
          api(base() + "/memories/" + (m.fixed_slot ? "clear" : "delete"), {
            method: "POST",
            body: { id: m.id },
          }),
        );
    };
  }
  function updateMemory(m, content, title, keywords, policy, reason) {
    return api(
      `/agents/${enc(m.agent_id)}` +
        "/memories/" +
        (m.type === "OPINION" ? "change_opinion" : "update"),
      {
        method: "POST",
        body: {
          id: m.id,
          ...(m.type === "OPINION"
            ? { new_content: content, reason }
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
    body.innerHTML = `<form>${m.fixed_slot || m.keywords.includes("__yanlan_intimacy_preferences") ? "" : field("标题", "title", m.title)}${area("记忆", "content", m.content)}${m.fixed_slot || m.keywords.includes("__yanlan_intimacy_preferences") ? "" : field("召回关键词（逗号分隔）", "keywords", m.keywords.join("，"))}${m.type === "OPINION" ? field("观点修订原因", "reason") : ""}<button type="submit">保存</button><button type="button" data-cancel>取消</button></form>`;
    body.querySelector("textarea").focus();
    body.querySelector("[data-cancel]").onclick = () => memoryCard(m.id);
    body.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      void write(
        () =>
          updateMemory(
            m,
            f.elements.content.value,
            f.elements.title?.value || m.title,
            m.fixed_slot || m.keywords.includes("__yanlan_intimacy_preferences")
              ? m.keywords
              : keys(f.elements.keywords.value),
            policy,
            f.elements.reason?.value,
          ),
        () => memoryCard(m.id),
      );
    };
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
    const selected = people.filter((p) => p.owner === owner),
      limit = innerWidth < 600 ? 6 : 12,
      visible = selected.slice(pageIndex * limit, pageIndex * limit + limit);
    const agent = host.agents().find((a) => a.id === id);
    world.innerHTML = `<nav class="ocean-nav"><button type="button" data-owner="ASSISTANT" aria-pressed="${owner === "ASSISTANT"}">AI 社交</button><button type="button" data-owner="USER" aria-pressed="${owner === "USER"}">猫猫社交</button><button type="button" data-view>${view === "graph" ? "列表" : "关系图"}</button></nav><div class="ocean-graph" data-graph></div><div class="ocean-paging">${pageIndex ? '<button type="button" data-prev>上一页</button>' : ""}${selected.length > (pageIndex + 1) * limit ? '<button type="button" data-next>下一页</button>' : ""}</div>`;
    world.querySelectorAll("[data-owner]").forEach(
      (b) =>
        (b.onclick = () => {
          owner = b.dataset.owner;
          pageIndex = 0;
          void ocean(world, ticket);
        }),
    );
    world.querySelector("[data-view]").onclick = () => {
      view = view === "graph" ? "list" : "graph";
      void ocean(world, ticket);
    };
    world.querySelector("[data-prev]")?.addEventListener("click", () => {
      pageIndex--;
      void ocean(world, ticket);
    });
    world.querySelector("[data-next]")?.addEventListener("click", () => {
      pageIndex++;
      void ocean(world, ticket);
    });
    const graph = world.querySelector("[data-graph]");
    graph.classList.toggle("ocean-list", view === "list");
    if (!selected.length) {
      graph.innerHTML =
        '<p class="memory-empty">还没有认识的人，点 ＋ 添加。</p>';
      return;
    }
    if (view === "graph") {
      graph.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"></svg><span class="ocean-center">${esc(owner === "USER" ? "猫猫" : agent?.name || "AI")}</span>`;
      for (const [index, p] of visible.entries()) {
        const angle = (index / visible.length) * Math.PI * 2 - Math.PI / 2,
          x = 50 + Math.cos(angle) * 35,
          y = 50 + Math.sin(angle) * 36;
        const line = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "line",
        );
        for (const [key, value] of Object.entries({
          x1: 50,
          y1: 50,
          x2: x,
          y2: y,
        }))
          line.setAttribute(key, value);
        graph.querySelector("svg").append(line);
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ocean-person";
        b.dataset.person = p.id;
        b.style.left = x + "%";
        b.style.top = y + "%";
        b.textContent = p.data.name;
        b.onclick = () => personCard(p.id);
        graph.append(b);
      }
    } else
      for (const p of selected) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "ocean-person-row";
        b.textContent = p.data.name;
        b.onclick = () => personCard(p.id);
        graph.append(b);
      }
  }
  function personForm(person) {
    const body = showCard(person ? "编辑人物" : "认识一个人"),
      p = person?.data || {};
    body.innerHTML = `<form>${person ? "" : `<label>归属<select name="owner"><option value="ASSISTANT" ${owner === "ASSISTANT" ? "selected" : ""}>AI 社交</option><option value="USER" ${owner === "USER" ? "selected" : ""}>猫猫社交</option></select></label>`}${field("姓名", "name", p.name)}${field("别名（逗号分隔）", "aliases", (p.aliases || []).join("，"))}${area("第一印象", "first_impression", p.first_impression)}${area("当前看法", "opinion", p.opinion)}${field("认识方式", "met_how", p.met_how)}${field("联系方式（可留空）", "contact", p.contact)}<button type="submit">保存人物</button></form>`;
    body.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.currentTarget));
      data.aliases = keys(data.aliases);
      if (person) data.id = person.id;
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
    const body = showCard(p.data.name);
    body.innerHTML =
      '<nav class="person-tabs"><button type="button" data-tab="profile">资料</button><button type="button" data-tab="events">事件 ›</button></nav><div data-person-view></div>';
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
                body: { id: p.id },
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
    let startX = 0;
    body.onpointerdown = (e) => {
      if (!e.target.closest("input,textarea,button")) startX = e.clientX;
    };
    body.onpointerup = (e) => {
      if (e.target.closest("input,textarea,button")) return;
      const dx = e.clientX - startX;
      if (dx > 50) show("events");
      else if (dx < -50) show("profile");
    };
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
            ? { id: event.id }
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
            body: { id: event.id },
          }),
        );
    });
  }
  window.YanlanMemoryScene = Object.freeze({ open, clearPrivateState });
})();
