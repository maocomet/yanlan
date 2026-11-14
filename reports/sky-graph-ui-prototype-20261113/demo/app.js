/* Prototype wiring: fixtures -> deterministic layout -> graph -> card. Offline only. */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const params = new URLSearchParams(location.search);
  const root = document.body;
  const LAYOUT_VERSION = "v1";
  const cacheKey = (n) => `yanlan.skyGraphPrototype.layout.${LAYOUT_VERSION}.${n}`;
  const systemReduced = matchMedia("(prefers-reduced-motion: reduce)");
  let demoReduced = params.get("rm") === "1";
  const reducedMotion = () => demoReduced || systemReduced.matches;
  const syncReduced = () => (root.dataset.reduced = String(reducedMotion()));
  syncReduced();
  systemReduced.addEventListener?.("change", syncReduced);
  if (params.get("legacy") === "1") root.dataset.legacy = "on";
  if (params.get("decor") === "0") root.dataset.decor = "off";

  let size = [25, 100, 300].includes(Number(params.get("n"))) ? Number(params.get("n")) : 25;
  let data = null; // {memories, relations, historical, historicalRelations}
  let extra = { memories: [], relations: [] };
  let positions = new Map();
  let savedCamera = null;
  let lastLayoutMs = 0;

  // ---------- small UI helpers ----------
  let toastTimer = 0;
  function toast(text) {
    const el = $("[data-toast]");
    el.textContent = text;
    el.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-on"), 3200);
  }
  const announce = (text) => ($("[data-announce]").textContent = text);
  const app = $("[data-app]");

  // ---------- graph ----------
  const graph = window.SkyGraph.create($("[data-graph]"), {
    reducedMotion,
    announce,
    onOpen: (id) => openCard(id, graph.canvas),
    onSettled: () => (root.dataset.settled = "true"),
  });

  // ---------- card ----------
  const allActive = () => data.memories.concat(extra.memories);
  const allRelations = () => data.relations.concat(extra.relations);
  function memory(id) {
    return allActive().find((m) => m.id === id) || data.historical.find((m) => m.id === id);
  }
  function relationsOf(id) {
    return allRelations()
      .concat(data.historicalRelations)
      .filter((r) => r.from_memory_id === id || r.to_memory_id === id)
      .map((r) => ({ ...r, other: memory(r.from_memory_id === id ? r.to_memory_id : r.from_memory_id) }))
      .filter((r) => r.other);
  }
  const card = window.SkyCard.create({
    memory,
    relationsOf,
    allMemories: allActive,
    toast,
    reducedMotion,
    setBackgroundInert: (on) => app.toggleAttribute("inert", on),
    onNavigate: (id) => openCard(id, null),
    onClosed: (was, opener) => {
      graph.select(null);
      if (savedCamera) graph.restoreCamera(savedCamera, true);
      savedCamera = null;
      const target = opener?.isConnected ? opener : graph.canvas;
      target.focus({ preventScroll: true });
      if (target === graph.canvas && was?.id && memory(was.id)?.lifecycle_state !== "superseded") graph.focusNode(was.id);
    },
  });
  function openCard(id, opener) {
    const m = memory(id);
    if (!m) return;
    const inGraph = m.lifecycle_state !== "superseded" && positions.has(id);
    if (!card.isOpen()) savedCamera = graph.getCamera();
    graph.select(inGraph ? id : null);
    card.openMemory(id, opener);
    // Pan only (never zoom / re-layout) so the selected node stays visible beside the sheet.
    if (inGraph) {
      const r = card.sheetRect(),
        stage = $("[data-stage]").getBoundingClientRect();
      const wide = innerWidth >= 720;
      graph.ensureVisible(id, wide ? { top: Infinity, left: innerWidth - r.width - 12 - stage.left } : { top: innerHeight - r.height - stage.top });
    }
  }

  // ---------- data + layout ----------
  function loadCache(n) {
    try {
      const raw = localStorage.getItem(cacheKey(n));
      return raw ? new Map(Object.entries(JSON.parse(raw))) : null;
    } catch {
      return null;
    }
  }
  function saveCache(n, map) {
    try {
      localStorage.setItem(cacheKey(n), JSON.stringify(Object.fromEntries(map)));
    } catch {
      /* storage unavailable (private mode): layout is deterministic anyway */
    }
  }
  function computeLayout(list, rels, pinned) {
    const t0 = performance.now();
    const out = window.SkyDemoLayout.layout(
      "sky-demo:" + LAYOUT_VERSION,
      list.map((m) => m.id),
      rels.map((r) => ({ source: r.from_memory_id, target: r.to_memory_id })),
      pinned ? { pinned } : {},
    );
    lastLayoutMs = performance.now() - t0;
    return out;
  }
  function load(n, { animate = true } = {}) {
    size = n;
    data = window.SkyDemoFixtures.get(n);
    extra = { memories: [], relations: [] };
    const list = allActive(),
      rels = allRelations();
    const cached = loadCache(n);
    let source = "computed";
    if (cached && list.every((m) => cached.has(m.id))) {
      positions = new Map(list.map((m) => [m.id, cached.get(m.id)]));
      source = "cache";
      lastLayoutMs = 0;
    } else if (cached && list.some((m) => cached.has(m.id))) {
      const pinned = new Map(list.filter((m) => cached.has(m.id)).map((m) => [m.id, cached.get(m.id)]));
      positions = computeLayout(list, rels, pinned);
      source = "incremental";
    } else positions = computeLayout(list, rels);
    saveCache(n, positions);
    root.dataset.layoutSource = source;
    root.dataset.settled = "false";
    graph.setData(list, rels, positions, { animate });
    updateCount();
    document.querySelectorAll('input[name="size"]').forEach((i) => (i.checked = Number(i.value) === n));
    $("[data-demo-size]").textContent = "· " + n + " 条";
    applySearch();
  }
  function updateCount() {
    const list = allActive();
    const drawable = allRelations().filter((r) => positions.has(r.from_memory_id) && positions.has(r.to_memory_id)).length;
    $("[data-count]").textContent = `${list.length} 条记忆 · ${drawable} 条关联 · 全部在同一张图上`;
  }

  // ---------- search (highlight, not filter: every node stays on the sky) ----------
  const searchForm = $("[data-search-form]");
  function matchesFor(q) {
    if (!q) return null;
    const s = q.toLowerCase();
    return new Set(allActive().filter((m) => (m.title + m.content + m.keywords.join(" ")).toLowerCase().includes(s)).map((m) => m.id));
  }
  function applySearch() {
    const q = searchForm.elements.query.value.trim();
    const set = matchesFor(q);
    graph.setMatches(set);
    $("[data-search-count]").textContent = set ? `找到 ${set.size} 条` : "";
  }
  $("[data-search]").onclick = (e) => {
    searchForm.hidden = !searchForm.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!searchForm.hidden));
    if (!searchForm.hidden) searchForm.elements.query.focus();
    else {
      searchForm.elements.query.value = "";
      applySearch();
    }
  };
  searchForm.elements.query.addEventListener("input", applySearch);
  searchForm.onsubmit = (e) => {
    e.preventDefault();
    openList(searchForm.elements.query.value.trim());
  };
  $("[data-clear-search]").onclick = () => {
    searchForm.elements.query.value = "";
    applySearch();
    searchForm.elements.query.focus();
  };

  // ---------- lists / footer entries ----------
  function openList(q = "") {
    const set = matchesFor(q);
    const list = allActive()
      .filter((m) => !set || set.has(m.id))
      .sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
    card.openPanel(q ? `记忆列表 · “${q}”` : "记忆列表", (body) => {
      body.innerHTML = `<p class="sky-keywords">${list.length} 条 · 与星图上的点一一对应，选择后在图上高亮并打开卡片。</p><ul class="sky-list"></ul>`;
      const ul = body.querySelector("ul");
      for (const m of list) {
        const li = document.createElement("li"),
          b = document.createElement("button");
        b.type = "button";
        b.innerHTML = `<i class="sky-dot" data-section="${m.section}"></i>`;
        b.append(m.title);
        b.onclick = () => openCard(m.id, null);
        li.append(b);
        ul.append(li);
      }
    });
  }
  $("[data-list]").onclick = () => openList();
  $("[data-proposals]").onclick = () =>
    card.openPanel("待确认的用户观点", (body, status) => {
      body.innerHTML = window.SkyDemoFixtures.proposals
        .map(
          (p) =>
            `<section class="sky-section"><h3>${p.title}</h3><p class="sky-keywords" style="white-space:pre-wrap">原内容：${p.base}\n拟修改：${p.next}\n原因：${p.reason}</p><div class="sky-form__actions"><button type="button" data-a style="border:1px solid #393d4233">确认这次修改</button><button type="button" data-a>不采纳</button></div></section>`,
        )
        .join("");
      body.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => status("演示模式：没有保存，内容保持不变。")));
    });
  $("[data-deleted]").onclick = () =>
    card.openPanel("历史记忆", (body) => {
      body.innerHTML = `<p class="sky-keywords">已删除或被取代的记忆（虚构）。不在星图上绘制。</p><ul class="sky-list"></ul>`;
      for (const m of data.historical) {
        const li = document.createElement("li"),
          b = document.createElement("button");
        b.type = "button";
        b.innerHTML = `<i class="sky-dot" data-section="${m.section}"></i>`;
        b.append(m.title + " · 已被取代 · 查看与恢复历史");
        b.onclick = () => openCard(m.id, null);
        li.append(b);
        body.querySelector("ul").append(li);
      }
    });
  $("[data-back]").onclick = () => toast("原型：正式版这里返回记忆入口。");
  $("[data-new]").onclick = () =>
    card.openPanel("留下一条记忆", (body) => {
      body.innerHTML = `<p class="sky-keywords">新增表单（分类 / 标题 / 正文 / 读取规则 / 关键词）沿用现有实现，本原型不改动，也不演示保存。</p>`;
    });

  // ---------- view controls ----------
  $("[data-zoom-in]").onclick = () => graph.zoomBy(1.35);
  $("[data-zoom-out]").onclick = () => graph.zoomBy(1 / 1.35);
  $("[data-fit]").onclick = () => graph.fit(true);

  // ---------- prototype panel ----------
  document.querySelectorAll('input[name="size"]').forEach(
    (i) =>
      (i.onchange = () => {
        if (card.isOpen()) card.close();
        load(Number(i.value));
        const u = new URL(location.href);
        u.searchParams.set("n", i.value);
        history.replaceState(null, "", u);
      }),
  );
  $("[data-replay]").onclick = () => load(size, { animate: true });
  $("[data-reduced-toggle]").checked = demoReduced;
  $("[data-reduced-toggle]").onchange = (e) => {
    demoReduced = e.currentTarget.checked;
    syncReduced();
  };
  $("[data-legacy-toggle]").checked = root.dataset.legacy === "on";
  $("[data-legacy-toggle]").onchange = (e) => (root.dataset.legacy = e.currentTarget.checked ? "on" : "off");
  $("[data-decor-toggle]").checked = root.dataset.decor !== "off";
  $("[data-decor-toggle]").onchange = (e) => (root.dataset.decor = e.currentTarget.checked ? "on" : "off");
  $("[data-clear-cache]").onclick = () => {
    for (const n of [25, 100, 300]) localStorage.removeItem(cacheKey(n));
    toast("已清除本地布局缓存（同一数据重新计算仍得到相同位置）。");
  };
  let added = 0;
  $("[data-add-node]").onclick = () => {
    added++;
    const anchor = graph.debug().selected || allActive()[(added * 7) % allActive().length].id;
    const m = {
      id: "sky-new-" + added,
      agent_id: "demo-agent",
      section: ["DAILY", "AI_OPINIONS", "USER_OPINIONS"][added % 3],
      title: "演示新增记忆 " + added,
      content: "本地临时添加，用来观察新增数据时只有新点局部布局、其他点不移动。刷新后消失。",
      keywords: [],
      read_policy: "MANUAL",
      type: "EVENT",
      version: 1,
      lifecycle_state: "active",
      important: false,
      created_at: new Date().toISOString(),
      appends: [],
      revisions: [],
    };
    extra.memories.push(m);
    extra.relations.push({ id: "rel-new-" + added, from_memory_id: anchor, to_memory_id: m.id, kind: "continues", reason: "演示新增", version: 1, created_at: m.created_at });
    const pinned = new Map(positions);
    positions = computeLayout(allActive(), allRelations(), pinned);
    graph.setData(allActive(), allRelations(), positions, { animate: true, spreadIds: new Set([m.id]) });
    updateCount();
    toast(`已在本页临时新增 1 条（局部布局 ${lastLayoutMs.toFixed(0)} ms），其他点位置不变。`);
  };

  // ---------- global keys ----------
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (card.handleEscape()) return e.preventDefault();
    const demo = $("[data-demo]");
    if (demo.open) {
      demo.open = false;
      demo.querySelector("summary").focus();
      return;
    }
    if (!searchForm.hidden && searchForm.contains(document.activeElement)) {
      $("[data-search]").click();
      $("[data-search]").focus();
    }
  });
  // Close the prototype panel when tapping elsewhere (never reacts on the graph's own drag).
  document.addEventListener("pointerdown", (e) => {
    const demo = $("[data-demo]");
    if (demo.open && !demo.contains(e.target)) demo.open = false;
  });

  load(size, { animate: params.get("animate") !== "0" });
  // When webfont subsets finish loading asynchronously, trigger a re-render so canvas text uses the loaded glyphs.
  document.fonts?.addEventListener?.("loadingdone", () => graph.setMatches(matchesFor(searchForm.elements.query.value.trim())));
  if (params.get("open")) {
    const id = params.get("open");
    const go = () => openCard(id, graph.canvas);
    if (root.dataset.settled === "true") go();
    else {
      const t = setInterval(() => {
        if (root.dataset.settled === "true") (clearInterval(t), go());
      }, 50);
    }
  }
  // Test/debug hook (prototype only).
  window.__skyDemo = {
    graph: () => graph.debug(),
    layoutMs: () => lastLayoutMs,
    layoutSource: () => root.dataset.layoutSource,
    size: () => size,
    relations: () => allRelations().map((r) => [r.from_memory_id, r.to_memory_id]),
    neighbours: (id) => graph.neighbours(id),
    openCard: (id) => openCard(id, graph.canvas),
  };
})();
