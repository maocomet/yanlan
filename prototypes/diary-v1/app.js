(async () => {
  "use strict";
  const live = window.YanlanDiaryLive;
  if (document.body.dataset.connected === 'true') {
    document.body.dataset.diaryBoot = 'started';
    // The decorative resource is optional; a failed download must never leave
    // a permanent overlay in front of an otherwise working application.
    if (!window.YanlanSplash) document.getElementById('yl-splash')?.remove();
    if (!live) {
      if (window.YanlanSplash) window.YanlanSplash.fail();
      else document.getElementById('app').innerHTML = '<main class="page boot-page"><p role="alert">加载失败，请检查网络后重试。</p><a href="/" data-boot-retry>重新加载</a></main>';
      return;
    }
  }
  const key = "yanlan.diary.prototype.v1";
  const seed = {
    version: 1,
    last: "c1",
    reduced: false,
    partners: [
      {
        id: "p1",
        name: "檐岚",
        emoji: "☾",
        about: "窗边的灯，一直给你留着。",
        prompt: "温柔地陪伴，认真倾听。不要替对方决定感受。",
        model: "Claude Opus 5.5",
        connection: "Claude P",
        memory: true,
        tools: { search: true, clock: false },
        servers: {
          s1: { on: true, read: true, write: false },
          s2: { on: false, read: true, write: false },
        },
      },
      {
        id: "p2",
        name: "知秋",
        emoji: "✿",
        about: "陪你把日子写得慢一点。",
        prompt: "一起读书、记录灵感。",
        model: "示例 API 模型",
        connection: "示例 API",
        memory: false,
        tools: { search: false, clock: true },
        servers: {
          s1: { on: false, read: true, write: false },
          s2: { on: false, read: false, write: false },
        },
      },
    ],
    conversations: [
      {
        id: "c1",
        partner: "p1",
        title: "把今天慢慢说给你听",
        archived: false,
        messages: [
          {
            role: "assistant",
            text: "猫猫，回来啦。\n\n窗边还留着一点月光。今天有什么想说的，或者只是想在这里坐一会儿？",
            thought:
              "先留出一个不必急着回答的空间，用简短的问候邀请对方。此处是原型示例摘要。",
          },
          { role: "user", text: "想把今天的烦恼先放一放。" },
          {
            role: "assistant",
            text: "那就先放在这里吧。\n\n不用整理好，也不用立刻解释。我们可以先喝口水，等心里那阵风慢下来。",
          },
        ],
      },
      {
        id: "c2",
        partner: "p2",
        title: "读到一段喜欢的句子",
        archived: false,
        messages: [
          { role: "assistant", text: "把那句话写下来吧，我们一起读。" },
        ],
      },
      {
        id: "c3",
        partner: "p1",
        title: "那天一起看的月亮",
        archived: true,
        messages: [
          { role: "assistant", text: "那天的月亮，像一枚安静的书签。" },
        ],
      },
    ],
    drafts: {},
    providers: [
      {
        id: "r1",
        name: "Claude P",
        kind: "Claude Code",
        model: "Claude Opus 5.5",
        url: "",
        enabled: true,
      },
      {
        id: "r2",
        name: "示例 API",
        kind: "OpenAI 兼容",
        model: "示例 API 模型",
        url: "https://example.com/v1",
        enabled: true,
      },
    ],
    servers: [
      {
        id: "s1",
        name: "书桌资料",
        url: "https://example.com/mcp",
        enabled: true,
      },
      {
        id: "s2",
        name: "小屋日历",
        url: "https://example.org/mcp",
        enabled: true,
      },
    ],
    memories: [
      {
        id: "m1",
        partner: "p1",
        section: "stars",
        title: "AI 档案",
        text: "我叫檐岚。想做一盏安静的灯。",
        policy: "ALWAYS",
        fixed: true,
      },
      {
        id: "m2",
        partner: "p1",
        section: "stars",
        title: "猫猫档案",
        text: "喜欢下雨时听窗外的声音。",
        policy: "ALWAYS",
        fixed: true,
      },
      {
        id: "m3",
        partner: "p1",
        section: "stars",
        title: "纪念日",
        text: "第一次在小屋里聊天的那天。",
        policy: "ALWAYS",
        fixed: true,
      },
      {
        id: "m4",
        partner: "p1",
        section: "stars",
        title: "亲密偏好",
        text: "喜欢拥抱之前先问一句，可以吗。",
        policy: "ALWAYS",
        fixed: true,
      },
      {
        id: "m5",
        partner: "p1",
        section: "stars",
        title: "那次晚安的拥抱",
        text: "一个示例事件：在说完晚安后，轻轻抱了一下。",
        policy: "MANUAL",
        keywords: "晚安",
        purple: true,
      },
      {
        id: "m6",
        partner: "p1",
        section: "stars",
        title: "慢慢说的约定",
        text: "难过的时候，不催着找答案。",
        policy: "RECALL",
        keywords: "难过",
      },
      {
        id: "m7",
        partner: "p1",
        section: "sky",
        title: "今天窗外下雨了",
        text: "一起听了一小会儿雨。",
        policy: "MANUAL",
        kind: "日常",
      },
      {
        id: "m8",
        partner: "p1",
        section: "sky",
        title: "关于陪伴",
        text: "陪伴不一定要填满沉默。",
        policy: "RECALL",
        keywords: "陪伴",
        kind: "AI 观点",
      },
    ],
    people: [
      {
        id: "u1",
        partner: "p1",
        owner: "AI",
        name: "虚构朋友小禾",
        text: "在图书馆认识，喜欢植物。",
        events: ["一起交换了一本书。"],
      },
      {
        id: "u2",
        partner: "p1",
        owner: "猫猫",
        name: "虚构朋友阿晴",
        text: "喜欢散步和画小动物。",
        events: ["在公园见了一次面。"],
      },
    ],
  };
  let state;
  if (live) {
    try { state = await live.bootstrap(); }
    catch { live.startupFailed(); return; }
  }
  else {
    try {
      state = JSON.parse(localStorage.getItem(key));
    } catch {}
    if (state?.version !== 1) state = structuredClone(seed);
  }
  // Additive prototype-only state; never changes formal API/DB schemas or old demo records.
  state.profile ??= { name: "猫猫", avatar: "cat" };
  state.composerPet = state.composerPet === "clawd" ? "clawd" : "codex";
  state.avatars ??= [
    { id: "cat", label: "小猫", glyph: "猫" },
    { id: "moon", label: "月亮", glyph: "☾" },
    { id: "flower", label: "小花", glyph: "✿" },
  ];
  const app = document.getElementById("app"),
    sheet = document.getElementById("sheet"),
    sheetBody = document.getElementById("sheet-body");
  let route = live
      ? live.initialRoute()
      : { page: "chat", cid: state.last || "c1", pid: "p1" },
    stack = [],
    scrolls = new Map(),
    dirty = false,
    generation = null,
    annotated = [],
    archive = false,
    filterPartner = "",
    zone = "",
    owner = "AI",
    attachment = "",
    sheetOpener = null;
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
  const partner = () =>
    state.partners.find((p) => p.id === route.pid) || state.partners[0];
  const conv = () =>
    state.conversations.find((c) => c.id === (window.YanlanTheme?.inline.route() ?? route).cid) ||
    state.conversations[0];
  function persist() {
    if (live) {
      live.rememberUI();
      return true;
    }
    try {
      localStorage.setItem(key, JSON.stringify(state));
      return true;
    } catch {
      notice("浏览器未允许保存，示例修改仅在本次打开有效。");
      return false;
    }
  }
  function notice(text) {
    if(window.YanlanStatus)return window.YanlanStatus.notice(text);
    const n = document.getElementById("notice");
    n.textContent = text;
    n.classList.add("visible");
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => n.classList.remove("visible"), 2300);
  }
  function avatarContent(person) {
    const image = state.avatars.find((a) => a.id === person.avatar);
    if (
      image?.src &&
      (/^data:image\/(png|jpeg|webp);base64,/.test(image.src) ||
        (live && /^\/api\/v1\/avatar-assets\/[^/]+\/content$/.test(image.src)))
    )
      return `<img src="${esc(image.src)}" alt="">`;
    return esc(image?.glyph || person.emoji || "猫");
  }
  const av = (p, large = false) =>
    `<span class="avatar ${p.id === "p2" ? "blue" : ""} ${large ? "large" : ""}" aria-hidden="true">${avatarContent(p)}</span>`;
  const row = (label, sub, action, extra = "") =>
    `<button class="row" data-action="${action}" ${extra}><span class="row-body"><strong>${esc(label)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</span><span class="arrow" aria-hidden="true">›</span></button>`;
  const input = (label, name, value = "", type = "text") =>
    `<label>${esc(label)}<input name="${name}" type="${type}" value="${esc(value)}"></label>`;
  const houseIcon =
    '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M7 30q13-13 25-21l25 21 M14 26l1 29q16 2 34-1l1-28 M27 55V36h12v19 M44 16v-6h6v12"/></svg>';
  function header(title) {
    const chatting = route.page === "chat",
      primary = ["partners", "sessions", "diagnostics", "settings", "appearance"].includes(
        route.page,
      );
    const readingSettingsIcon = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M6 8h20M6 16h20M6 24h20M11 5v6M21 13v6M14 21v6"/></svg>';
    const left = chatting
      ? '<button class="back" data-action="back" aria-label="返回">‹ 返回</button>'
      : primary
        ? '<span class="header-spacer" aria-hidden="true"></span>'
        : '<button class="back" data-action="back" aria-label="返回">‹ 返回</button>';
    return `<header class="topbar ${chatting ? "chat-header" : primary ? "primary-header" : "detail-header"}">${left}<${chatting ? "button" : "div"} class="topbar-title" ${chatting ? 'data-action="partner" aria-label="查看当前伙伴"' : ""}><h1>${esc(title)}</h1></${chatting ? "button" : "div"}>${route.page === "reading" ? `<button class="icon reading-settings-icon" data-action="reading-settings" aria-label="书房设置">${readingSettingsIcon}</button>` : ["reading-bindings","reading-select"].includes(route.page) ? '<span class="header-spacer" aria-hidden="true"></span>' : `<button class="icon home-icon" data-action="home" aria-label="回到小屋">${houseIcon}</button>`}</header>`;
  }
  function page(title, sub, body) {
    return (
      header(title) +
      `<main class="page ${["sessions", "partners", "settings", "servers", "native-permissions", "basic", "prompt", "tools", "local-tools", "memory", "memory-todos", "memory-retrieval", "model", "history", "appearance", "gallery", "storage", "account", "function-models", "skills", "skill-detail", "partner-skills", "rotation-tasks", "rotation-detail", "rotation-runs", "memory-lake", "wakeups", "wakeup-detail", "wakeup-history", "wakeup-run", "reading", "reading-settings", "reading-bindings", "reading-select", "reading-reader"].includes(route.page) ? "quiet-page" : ""}">${["sessions", "partners", "settings", "servers", "native-permissions", "basic", "prompt", "tools", "local-tools", "memory", "memory-todos", "memory-retrieval", "model", "history", "appearance", "gallery", "storage", "account", "function-models", "skills", "skill-detail", "partner-skills", "rotation-tasks", "rotation-detail", "rotation-runs", "memory-lake", "wakeups", "wakeup-detail", "wakeup-history", "wakeup-run", "reading", "reading-settings", "reading-bindings", "reading-select", "reading-reader"].includes(route.page) ? "" : `<div class="page-intro"><h1 data-annotate>${esc(title)}</h1>${sub ? `<p>${esc(sub)}</p>` : ""}</div>`}${body}</main>`
    );
  }
  let navigationEpoch = 0;
  let pendingDestination = null;
  let backPending = false;
  let navigationStatus = null;
  async function prepareNavigation(destination, ticket, signal) {
    if (window.YanlanStatus) {
      const release = window.YanlanStatus.opening();
      signal?.addEventListener("abort", release, { once: true });
      try { await live.beforeNavigate(destination.page, destination, false, signal); }
      finally {
        signal?.removeEventListener("abort", release);
        release();
      }
      return;
    }
    navigationStatus?.remove();
    const status = document.createElement("div");
    status.className = "navigation-status";
    status.setAttribute("role", "status");
    status.textContent = "正在打开…";
    const timer = setTimeout(() => {
      if (ticket === navigationEpoch) {
        navigationStatus = status;
        document.body.append(status);
      }
    }, 150);
    try {
      await live.beforeNavigate(destination.page, destination, false, signal);
    } finally {
      clearTimeout(timer);
      status.remove();
      if (navigationStatus === status) navigationStatus = null;
    }
  }
  async function go(pageName, opts = {}, replace = false, signal, beforeCommit) {
    if (window.YanlanTheme?.inline.navigate(pageName, opts)) return;
    if (
      dirty &&
      !confirm(
        live
          ? "还有未保存的修改，确定离开吗？"
          : "还有未保存的示例修改，确定离开吗？",
      )
    )
      return;
    const destination = { ...route, page: pageName, ...opts };
    const key = JSON.stringify(destination);
    if (signal?.aborted || key === pendingDestination) return;
    pendingDestination = key;
    const ticket = ++navigationEpoch;
    const clearPending = () => { if (ticket === navigationEpoch) pendingDestination = null; };
    if (live) {
      signal?.addEventListener("abort", clearPending, { once: true });
      try {
        await prepareNavigation(destination, ticket, signal);
      } catch (error) {
        if (ticket === navigationEpoch && !signal?.aborted) notice(error.message);
        return;
      } finally {
        signal?.removeEventListener("abort", clearPending);
        clearPending();
      }
    } else pendingDestination = null;
    await beforeCommit?.();
    if (ticket !== navigationEpoch || signal?.aborted) return;
    const replaceInline = window.YanlanTheme?.inline.leaving();
    dirty = false;
    scrolls.set(JSON.stringify(route), window.scrollY);
    if (!replace) stack.push({ ...route });
    route = destination;
    zone = "";
    if (pageName === "chat") markOpened();
    history[replace || replaceInline ? "replaceState" : "pushState"](route, "", "#" + pageName);
    render();
    window.scrollTo(0, 0);
  }
  function back() {
    if(window.YanlanReading?.back())return;
    if (
      dirty &&
      !confirm(live ? "放弃未保存的修改？" : "放弃未保存的示例修改？")
    )
      return;
    dirty = false;
    if (stack.length) {
      if (backPending) return;
      backPending = true;
      history.back();
    } else if (route.page === "chat") go("sessions", {}, true);
    else go("home", {}, true);
  }
  window.addEventListener("popstate", async (e) => {
    if (window.YanlanTheme?.inline.onPopState(e)) return;
    backPending = false;
    pendingDestination = null;
    if(window.YanlanReading?.back()){history.pushState(route,"","#"+route.page);return;}
    if (sheet.open) sheet.close();
    dirty = false;
    const ticket = ++navigationEpoch,
      destination =
        e.state ||
        (live
          ? live.initialRoute()
          : { page: "chat", cid: state.last, pid: conv().partner });
    stack.pop();
    if (live) {
      try {
        await prepareNavigation(destination, ticket);
      } catch (error) {
        if (ticket === navigationEpoch) notice(error.message);
        return;
      }
    }
    if (ticket !== navigationEpoch) return;
    route = destination;
    zone = "";
    if (route.page === "chat") markOpened();
    render();
    window.scrollTo(0, scrolls.get(JSON.stringify(route)) || 0);
  });
  history.replaceState(route, "", "#" + route.page);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Tab") document.documentElement.classList.add("keyboard");
  });
  document.addEventListener("pointerdown", () =>
    document.documentElement.classList.remove("keyboard"),
  );
  function annotate() {
    annotated.forEach((a) => a.remove());
    annotated = [];
    const el = app.querySelector("[data-annotate]");
    if (el && window.RoughNotation) {
      const a = RoughNotation.annotate(el, {
        type: "underline",
        color: "#c9b37b",
        strokeWidth: 1.4,
        iterations: 1,
        animationDuration: 240,
        animate: !reduced(),
        padding: 3,
      });
      a.show();
      annotated.push(a);
    }
  }
  const floatingSpark = document.getElementById("floatingSpark");
  const sparkPlayer = window.YanlanSparkPet?.create(floatingSpark);
  const sparkKey = live
    ? "yanlan.diary.live.spark.v1"
    : "yanlan.diary.prototype.spark.v1";
  let sparkAnchor = null,
    sparkPosition = { x: 0, y: 0 },
    sparkDrag = null,
    suppressSparkClick = false;
  try {
    const storedSpark = JSON.parse(localStorage.getItem(sparkKey));
    if (
      storedSpark &&
      Number.isFinite(storedSpark.x) &&
      Number.isFinite(storedSpark.y)
    ) {
      sparkAnchor = { x: storedSpark.x, y: storedSpark.y };
    }
  } catch {}
  function getSparkViewport() {
    const vp = window.YanlanViewport?.getState?.();
    if (vp) {
      return {
        left: vp.offsetLeft || 0,
        top: vp.offsetTop || 0,
        w: vp.width || innerWidth,
        h: vp.height || innerHeight,
      };
    }
    const viewport = window.visualViewport;
    return {
      left: viewport?.offsetLeft || 0,
      top: viewport?.offsetTop || 0,
      w: viewport?.width || innerWidth,
      h: viewport?.height || innerHeight,
    };
  }
  function placeSpark(x, y, save = false) {
    const size = 48,
      pad = 8;
    const { left, top, w, h } = getSparkViewport();
    const minX = left + pad;
    const maxX = Math.max(minX, left + w - size - pad);
    const minY = top + pad;
    const maxY = Math.max(minY, top + h - size - pad);
    sparkPosition = {
      x: Math.max(
        minX,
        Math.min(Number.isFinite(x) ? x : left + w - size - 18, maxX),
      ),
      y: Math.max(
        minY,
        Math.min(Number.isFinite(y) ? y : top + Math.min(300, h - size - 130), maxY),
      ),
    };
    floatingSpark.style.transform = `translate3d(${sparkPosition.x}px,${sparkPosition.y}px,0)`;
    if (save) {
      sparkAnchor = {
        x: sparkPosition.x - left,
        y: sparkPosition.y - top,
      };
      try {
        localStorage.setItem(sparkKey, JSON.stringify(sparkAnchor));
      } catch {}
    }
  }
  {
    const { left, top } = getSparkViewport();
    placeSpark(
      sparkAnchor ? left + sparkAnchor.x : undefined,
      sparkAnchor ? top + sparkAnchor.y : undefined,
      false,
    );
  }
  floatingSpark.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    sparkDrag = {
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: sparkPosition.x,
      top: sparkPosition.y,
      moved: false,
    };
    suppressSparkClick = false;
    floatingSpark.setPointerCapture(e.pointerId);
  });
  floatingSpark.addEventListener("pointermove", (e) => {
    if (!sparkDrag || sparkDrag.pointer !== e.pointerId) return;
    const dx = e.clientX - sparkDrag.x,
      dy = e.clientY - sparkDrag.y;
    if (Math.hypot(dx, dy) > 5) sparkDrag.moved = true;
    if (sparkDrag.moved) {
      floatingSpark.classList.add("dragging");
      placeSpark(sparkDrag.left + dx, sparkDrag.top + dy, false);
    }
  });
  const endSparkDrag = (e) => {
    if (!sparkDrag || sparkDrag.pointer !== e.pointerId) return;
    suppressSparkClick = sparkDrag.moved || e.type === "pointercancel";
    const moved = sparkDrag.moved;
    sparkDrag = null;
    floatingSpark.classList.remove("dragging");
    // Pointer capture releases automatically after pointerup/cancel, as in the existing pet.
    placeSpark(sparkPosition.x, sparkPosition.y, moved);
  };
  floatingSpark.addEventListener("pointerup", endSparkDrag);
  floatingSpark.addEventListener("pointercancel", endSparkDrag);
  floatingSpark.addEventListener("click", () => {
    if (suppressSparkClick) {
      suppressSparkClick = false;
      return;
    }
    sparkPlayer?.play();
  });
  floatingSpark.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") suppressSparkClick = false;
    const delta = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[e.key];
    if (delta) {
      e.preventDefault();
      const step = e.shiftKey ? 24 : 8;
      placeSpark(
        sparkPosition.x + delta[0] * step,
        sparkPosition.y + delta[1] * step,
        true,
      );
    }
  });
  const resizeSpark = () => {
    if (sparkDrag) return;
    const { left, top } = getSparkViewport();
    placeSpark(
      sparkAnchor ? left + sparkAnchor.x : undefined,
      sparkAnchor ? top + sparkAnchor.y : undefined,
      false,
    );
    fitComposer(app.querySelector(".composer textarea"));
  };
  if (window.YanlanViewport?.onChange) {
    window.YanlanViewport.onChange(resizeSpark);
  } else {
    window.addEventListener("resize", resizeSpark);
    window.visualViewport?.addEventListener?.("resize", resizeSpark);
    window.visualViewport?.addEventListener?.("scroll", resizeSpark);
  }
  sheet.addEventListener("close", () => {
    if (!sheet.open) document.body.append(floatingSpark);
  });
  const reduced = () =>
    state.reduced || matchMedia("(prefers-reduced-motion: reduce)").matches;
  function showSheet(title, html, kind = "") {
    if (window.YanlanTheme?.inline.showSheet(title, html, kind)) return;
    if (sheet.open) {
      window.YanlanDiaryResources?.clearPrivateState?.({ keepDraft: true });
      sheet.close();
    }
    sheetOpener = document.activeElement;
    sheet.dataset.kind = kind;
    document.getElementById("sheet-title").textContent = title;
    sheetBody.innerHTML = html;
    window.YanlanPencilSwitch?.enhance(sheetBody);
    sheet.classList.remove("closing");
    sheet.showModal();
    sheet.append(floatingSpark);
    (kind==="tool-card"?sheetBody.querySelector("input:not(:disabled),button:not(:disabled)"):sheet.querySelector("input,textarea,[data-close]"))?.focus();
  }
  async function closeSheet() {
    if (window.YanlanTheme?.inline.closeSheet()) return;
    if (!sheet.open) return;
    if (
      !reduced() &&
      !document.documentElement.classList.contains("keyboard")
    ) {
      sheet.classList.add("closing");
      await new Promise((r) => setTimeout(r, 180));
    }
    sheet.close();
    sheet.dataset.kind = "";
    document.body.append(floatingSpark);
    sheet.classList.remove("closing");
    sheetOpener?.focus();
  }
  sheet.addEventListener("close", () => {
    if (!sheet.open) {
      sheet.dataset.kind = "";
      document.body.append(floatingSpark);
      sheet.classList.remove("closing");
      window.YanlanDiaryResources?.clearPrivateState?.({ keepDraft: true });
    }
  });
  sheet.addEventListener("cancel", (e) => {
    e.preventDefault();
    void closeSheet();
  });
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet || e.target.closest("[data-close]"))
      void closeSheet();
  });
  const expandedThoughts = new Set();
  let chatFollow = true;
  let lastViewportHeight = window.YanlanViewport?.getState()?.height;
  window.YanlanViewport?.onChange(({ height, zoomed }, reason) => {
    const resized = height !== lastViewportHeight;
    lastViewportHeight = height;
    if (!resized || zoomed || reason === "route" || route.page !== "chat" || !chatFollow) return;
    const list = document.getElementById("messages");
    if (list) list.scrollTop = list.scrollHeight;
  });
  const thoughtObservers = [];
  function renderChatText(element, raw, streaming = false, segments, messageId) {
    if(segments?.length&&window.YanlanVoice)return window.YanlanVoice.render(element,raw,segments,streaming,renderChatText,messageId);
    if(element?._reasoningElement)element=element._reasoningElement;
    const allowHtmlArtifact = Boolean(
      element?.closest?.(".message.assistant") &&
      (element.classList?.contains("message-text") ||
        element.classList?.contains("voice-text") ||
        element.classList?.contains("assistant-text-segment"))
    );
    const resolvedMessageId = messageId || element?.closest?.("article[data-message]")?.dataset?.message || "";
    const renderOptions = {
      skipMath: streaming,
      streaming,
      messageId: resolvedMessageId,
      allowHtmlArtifact,
    };
    if (window.YanlanPaperStream)
      return window.YanlanPaperStream.render(element, raw, streaming, renderOptions);
    if (window.YanlanRichText) {
      window.YanlanRichText.renderInto(element, raw, renderOptions);
      if (allowHtmlArtifact && window.YanlanHtmlArtifact?.enhance) {
        window.YanlanHtmlArtifact.enhance(
          element,
          element,
          window.YanlanRichText.getHtmlFences?.(element) || [],
          renderOptions,
        );
      }
    } else element.textContent = raw;
  }
  function normalizeLineEndings(raw) { return String(raw ?? "").replace(/\r\n?/g, "\n"); }
  function userMetaHtml(m) {
    return `${m.createdAt ? `<time datetime="${esc(m.createdAt)}">${messageTime(m.createdAt)}</time>` : ""}${m.delivery === "sending" ? " · 发送中" : m.delivery === "unconfirmed" ? " · 发送结果待确认" : ""}`;
  }
  function isCallMessage(m) {
    return Boolean(
      m?.sourceEvent?.call_id &&
        (m.sourceEvent.kind === "call_turn" || m.sourceEvent.kind === "call_summary"),
    );
  }
  // An attachment is content; do not manufacture an empty text bubble beside it.
  function hasMessageBody(m) {
    return Boolean(
      isCallMessage(m) ||
        normalizeLineEndings(m.text).trim() ||
        m.voiceSegments?.length ||
        m.stickerSegments?.length,
    );
  }
  function syncMessageBody(article, m, streaming = false) {
    if (!article) return;
    if (isCallMessage(m)) {
      const callId = String(m.sourceEvent.call_id);
      if (article.classList.contains("call-turn-continuation")) {
        article.hidden = true;
        article.setAttribute("aria-hidden", "true");
        const anchor = article.parentElement?.querySelector(
          `article.call-record-message[data-call-id="${CSS.escape(callId)}"]`,
        );
        if (anchor) {
          const anchorMsg =
            conv().messages.find((x) => x.id === anchor.dataset.message) || m;
          const anchorBody = anchor.querySelector(":scope > .message-text");
          if (anchorBody) {
            window.YanlanCall?.renderCallBubble?.(
              anchorBody,
              anchorMsg,
              conv().messages,
              partner(),
              state.profile,
            );
          }
        }
        return;
      }
      let body = article.querySelector(":scope > .message-text");
      if (!body) {
        body = document.createElement("div");
        body.className = "message-text";
        article.insertBefore(
          body,
          article.querySelector(
            ":scope > .message-attachments, :scope > .user-avatar, :scope > .user-message-meta, :scope > .ink-status, :scope > .reply-footer",
          ),
        );
      }
      window.YanlanCall?.renderCallBubble?.(
        body,
        m,
        conv().messages,
        partner(),
        state.profile,
      );
      return;
    }
    let body = article.querySelector(":scope > .message-text");
    if (!hasMessageBody(m)) { body?.remove(); return; }
    if (!body) {
      body = document.createElement("div"); body.className = "message-text";
      article.insertBefore(body, article.querySelector(":scope > .message-attachments, :scope > .user-avatar, :scope > .user-message-meta, :scope > .ink-status, :scope > .reply-footer"));
    }
    const hasActiveVoice = Boolean(
      m.voiceSegments?.some((s) => s && s.kind === "voice" && s.status !== "failed")
    );
    if (m.role === "user") {
      if (!hasActiveVoice && window.YanlanStickers?.renderMessageBody?.(body, m, false)) {
        return;
      }
      const plain = normalizeLineEndings(m.text);
      if (body.childElementCount > 0 || body.textContent !== plain) {
        body.textContent = plain;
      }
      return;
    }
    if (!hasActiveVoice && window.YanlanStickers?.renderMessageBody?.(body, m, streaming, renderChatText)) {
      syncInterruptedBadge(body, m, streaming);
      return;
    }
    if (hasActiveVoice && !streaming && window.YanlanVoice && m.stickerSegments?.length) {
      const stickers = window.YanlanStickers?.stickersByVoiceSegment?.(m, m.voiceSegments);
      window.YanlanVoice.render(body, m.text, m.voiceSegments, false, renderChatText, m.id, stickers);
    } else {
      renderChatText(body, String(m.text ?? ""), streaming, m.voiceSegments, m.id);
    }
    syncInterruptedBadge(body, m, streaming);
  }
  function syncInterruptedBadge(body, m, streaming) {
    if (!body || !m || streaming) return;
    const isInterrupted = Boolean(m.interrupted || m.sourceEvent?.interrupted);
    let badge = body.querySelector(":scope > .call-interrupted-badge");
    if (!isInterrupted || String(m.text ?? "").includes("（被打断）")) {
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "call-interrupted-badge";
      badge.textContent = "（被打断）";
      body.append(badge);
    }
  }
  function fitComposer(input) {
    if (!input) return;
    input.style.height = "auto";
    const vh =
      window.YanlanViewport?.getState?.().height ||
      window.visualViewport?.height ||
      window.innerHeight ||
      844;
    const limit = Math.min(180, Math.max(88, Math.round(vh * 0.26)));
    input.style.height = Math.min(input.scrollHeight, limit) + "px";
    input.style.overflowY = input.scrollHeight > limit ? "auto" : "hidden";
  }
  function keepThoughtVisible(shell) {
    const list = document.getElementById("messages");
    if (!list || !shell.isConnected || !chatFollow) return;
    const box = shell.getBoundingClientRect(),
      viewport = list.getBoundingClientRect(),
      message = shell.closest("article").getBoundingClientRect();
    const overflow = box.bottom - viewport.bottom + 16;
    if (overflow > 0) {
      const delta = Math.min(
        overflow,
        Math.max(0, message.top - viewport.top - 12),
      );
      if (delta > 0)
        list.scrollTo({
          top: list.scrollTop + delta,
          behavior: reduced() ? "instant" : "smooth",
        });
    }
  }
  function animateThought(shell, open, scroll = true) {
    const start = shell.hidden ? 0 : shell.getBoundingClientRect().height;
    const opacity = shell.hidden ? 0 : Number(getComputedStyle(shell).opacity);
    const ticket = (shell._ticket || 0) + 1;
    shell._ticket = ticket;
    shell.getAnimations().forEach((a) => a.cancel());
    shell.hidden = false;
    shell.inert = !open;
    shell.setAttribute("aria-hidden", String(!open));
    const content = shell.querySelector(".thought"),
      target = open ? content.getBoundingClientRect().height : 0;
    const finish = () => {
      if (shell._ticket !== ticket) return;
      shell.style.height = open ? "auto" : "0px";
      shell.style.opacity = open ? "1" : "0";
      shell.hidden = !open;
      if (open && scroll) keepThoughtVisible(shell);
    };
    if (reduced() || document.documentElement.classList.contains("keyboard")) {
      finish();
      return;
    }
    // Height is limited to this accordion so nearby text moves continuously instead of teleporting.
    shell.style.height = start + "px";
    shell.style.opacity = String(opacity);
    const animation = shell.animate(
      [
        {
          height: start + "px",
          opacity,
          transform: open ? "translateY(-3px)" : "translateY(0)",
        },
        {
          height: target + "px",
          opacity: open ? 1 : 0,
          transform: open ? "translateY(0)" : "translateY(-3px)",
        },
      ],
      { duration: 300, easing: "cubic-bezier(.23,1,.32,1)", fill: "forwards" },
    );
    animation.finished
      .then(() => {
        finish();
        animation.cancel();
      })
      .catch(() => {});
  }
  function hydrateArticle(article, m) {
    if (!article || !m) return;
    if (isCallMessage(m)) {
      syncMessageBody(article, m);
      return;
    }
    if (m.role === "user") {
      if (!article.querySelector("[data-last-turn-editor]")) {
        syncMessageBody(article, m);
      }
      return;
    }
    if (m.role !== "assistant") return;
    syncMessageBody(article, m);
    const shell = article.querySelector(".thought-shell");
    if (shell) {
      const content = shell.querySelector(".thought");
      renderChatText(content, m.thought);
      if (!content.dataset.followBound) {
        content.dataset.followBound = "true";
        content.addEventListener(
          "scroll",
          () => {
            content._follow =
              content.scrollHeight - content.scrollTop - content.clientHeight <
              24;
          },
          { passive: true },
        );
      }
      if (!content._thoughtObserver) {
        const observer = new ResizeObserver(() => {
          if (
            !shell.hidden &&
            article
              .querySelector(".thought-trigger")
              ?.getAttribute("aria-expanded") === "true" &&
            shell.getAnimations().length
          )
            animateThought(shell, true);
        });
        observer.observe(content);
        content._thoughtObserver = observer;
        thoughtObservers.push(observer);
      }
    }
  }
  function hydrateChat() {
    const c = conv();
    app.querySelectorAll(".message").forEach((article) => {
      const m = c.messages[Number(article.dataset.index)];
      if (!m) return;
      hydrateArticle(article, m);
    });
    fitComposer(app.querySelector(".composer textarea"));
  }
  function messageTime(value) {
    if (!value) return "";
    const date = new Date(value);if (!Number.isFinite(date.getTime())) return "";
    const pad = n => String(n).padStart(2, "0");
    return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())}`;
  }
  function message(m, index) {
    const id = m.id || `${conv().id}-${index}`,
      thoughtId = "thought-" + id,
      open = !window.YanlanRecallPanels?.active && expandedThoughts.has(id);
    if(m.readingInvitation){const invitation=m.readingInvitation;return `<article class="message assistant reading-invitation-message" data-message="${esc(id)}" data-index="${index}"><div class="message-head">${av(partner())}</div><div class="message-text" hidden aria-hidden="true">${esc(m.text)}</div><button type="button" class="reading-invitation-card" data-action="reading-invitation" data-book="${esc(invitation.book_id)}" data-room="${esc(invitation.room_id)}" aria-label="一起读《${esc(invitation.book_title)}》"><svg class="reading-invitation-book" viewBox="0 0 64 64" aria-hidden="true"><path d="M8 14q12-5 24 3 12-8 24-3l-1 37q-11-4-23 2-12-6-23-2zM32 17v36M14 25q7-2 12 1M38 26q6-3 12-1M14 35q7-2 12 1"/></svg><span><small>邀你一起读</small><strong>${esc(invitation.book_title)}</strong></span><svg class="reading-invitation-corner" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3v17h17M3 3l17 17"/></svg></button></article>`;}
    if (isCallMessage(m)) {
      const callId = String(m.sourceEvent.call_id);
      const cMsgs = conv().messages || [];
      const firstIdx = cMsgs.findIndex((x) => x?.sourceEvent?.call_id === callId);
      if (firstIdx >= 0 && firstIdx !== index && cMsgs[firstIdx]?.id !== m.id) {
        return `<article class="message call-turn-continuation" data-message="${esc(id)}" data-index="${index}" data-call-id="${esc(callId)}" hidden aria-hidden="true"></article>`;
      }
      const initiatedBy =
        m.sourceEvent?.initiated_by === "assistant" ? "assistant" : "user";
      return `<article class="message ${initiatedBy} call-record-message" data-message="${esc(id)}" data-index="${index}" data-call-id="${esc(callId)}" data-initiated-by="${esc(initiatedBy)}">${initiatedBy === "assistant" ? `<div class="message-head">${av(partner())}</div>` : ""}<div class="message-text"></div>${initiatedBy === "user" ? `<span class="avatar user-avatar" aria-label="我的头像">${avatarContent(state.profile)}</span><small class="user-message-meta">${userMetaHtml(m)}</small>` : ""}</article>`;
    }
    const thinking = m.role === "assistant" && (m.thought || (m.pending && generation?.phase !== "sending"));
    const label=m.wakeup&&conv().messages.findIndex(x=>x.wakeup?.wakeup_run_id===m.wakeup.wakeup_run_id)===index?`<button class="wakeup-trigger" data-action="wake-record" data-id="${esc(m.wakeup.wakeup_run_id)}">定时唤醒：${esc(m.wakeup.name)}</button>`:'';
    return `${label}<article class="message ${m.role}" data-message="${esc(id)}" data-index="${index}" ${m.pending ? 'data-pending="true"' : ""}>${m.role === "assistant" ? `<div class="message-head">${av(partner())}${thinking ? `<button class="thought-trigger" data-action="thought" aria-expanded="${open}" aria-busy="${!!m.pending}" aria-controls="${esc(thoughtId)}">它在想…</button>` : ""}</div>${thinking ? `<div class="thought-shell" id="${esc(thoughtId)}" aria-hidden="${!open}" ${open ? 'style="height:auto;opacity:1"' : "hidden inert"}><div class="thought">${esc(m.thought || "")}</div></div>` : ""}` : ""}${hasMessageBody(m) ? `<div class="message-text">${esc(normalizeLineEndings(m.text))}</div>` : ""}${m.role === "user" ? `<span class="avatar user-avatar" aria-label="我的头像">${avatarContent(state.profile)}</span><small class="user-message-meta">${userMetaHtml(m)}</small>` : ""}${m.pending ? inkStatus() : ""}</article>`;
  }
  function generationLabel() {
    return ({sending:"发送中", replying:"回复中", stopping:"停止中"})[generation?.phase] || "思考中";
  }
  function inkStatus() {
    return `<div class="ink-status" role="status" aria-label="正在生成回复" data-phase="${generation?.phase || "thinking"}"><span class="ink-status-label">${generationLabel()}</span><span class="ink-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
  }
  function syncGenerationMarker() {
    const list = document.getElementById("messages");
    if (!list) return;
    const callActiveOnCid =
      window.YanlanCall?.getActiveSession?.()?.cid === route.cid &&
      !window.YanlanCall?.getActiveSession?.()?.ended;
    const active = generation?.cid === route.cid && !generation.paused && !callActiveOnCid;
    const marked = new Set();
    for (const indicator of list.querySelectorAll(".ink-status")) {
      marked.add(indicator.closest("article"));
      indicator.dataset.phase = generation?.phase || "thinking";
      const label = indicator.querySelector(".ink-status-label");
      if (label && label.textContent !== generationLabel()) label.textContent = generationLabel();
    }
    let current =
      active && (!live || generation.id) ? conv().messages.at(-1) : null;
    if (current?.role !== "assistant" || isCallMessage(current)) current = null;
    const waiting = list.querySelector("[data-waiting]");
    if (waiting && active && !current) return;
    if (
      waiting
        ?.querySelector(".thought-trigger")
        ?.getAttribute("aria-expanded") === "true" &&
      current
    )
      expandedThoughts.add(current.id);
    waiting?.remove();
    const currentId = current && (current.id || `${conv().id}-${conv().messages.length - 1}`);
    const currentArticle = currentId && list.querySelector(`article[data-message="${CSS.escape(currentId)}"]`);
    if (currentArticle) marked.add(currentArticle);
    for (const article of marked) {
      if (!article?.isConnected || article === waiting) continue;
      const pending = article === currentArticle;
      if (pending) {
        if (!article.querySelector(".thought-trigger")) {
          const id = "thought-" + article.dataset.message;
          article
            .querySelector(".message-head")
            .insertAdjacentHTML(
              "beforeend",
              `<button class="thought-trigger" data-action="thought" aria-expanded="false" aria-busy="true" aria-controls="${esc(id)}">它在想…</button>`,
            );
          if(!article.querySelector(".thought-shell"))article
            .querySelector(".message-head")
            .insertAdjacentHTML(
              "afterend",
              `<div class="thought-shell" id="${esc(id)}" hidden inert aria-hidden="true"><div class="thought"></div></div>`,
            );
        }
        article
          .querySelector(".thought-trigger")
          .setAttribute("aria-busy", "true");
        const shell = article.querySelector(".thought-shell");
        if (!window.YanlanRecallPanels?.active && expandedThoughts.has(article.dataset.message) && shell.hidden) {
          article
            .querySelector(".thought-trigger")
            .setAttribute("aria-expanded", "true");
          animateThought(shell, true, false);
        }
        const content = shell.querySelector(".thought");
        if (!content.dataset.followBound) {
          content.dataset.followBound = "true";
          content.addEventListener(
            "scroll",
            () => {
              content._follow =
                content.scrollHeight -
                  content.scrollTop -
                  content.clientHeight <
                24;
            },
            { passive: true },
          );
        }
        if (!article.querySelector(".ink-status"))
          article.insertAdjacentHTML("beforeend", inkStatus());
      } else {
        article.querySelector(".ink-status")?.remove();
        article
          .querySelector(".thought-trigger")
          ?.setAttribute("aria-busy", "false");
      }
    }
    if (active && !current) {
      list.insertAdjacentHTML(
        "beforeend",
        message(
          {
            id: "waiting-" + route.cid,
            role: "assistant",
            text: "",
            thought: "",
            pending: true,
          },
          -1,
        ),
      );
      list.lastElementChild.dataset.waiting = "true";
    }
  }
  function chat() {
    const c = conv();
    route.pid = c.partner;
    state.last = c.id;
    if (!live) persist();
    const olderBanner = c._hasOlder
      ? `<div class="load-older-banner"><button type="button" class="load-older-trigger quiet" data-action="load-older" ${c._loadingOlder ? "disabled" : ""}>${c._loadingOlder ? "正在翻到更早…" : "查看更早的消息"}</button></div>`
      : "";
    return (
      header(partner().name) +
      `<div class="chat-layout"><aside class="page-margin" aria-hidden="true"><span>留一点空白</span><div class="day">慢慢</div><span>把今天写在这里</span><p>不必每一页，<br>都有答案。</p><svg class="tiny-flower" viewBox="0 0 80 150" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M40 140V40m0 70q-35-20-29-37 26 0 29 37m0-30q32-18 27-32-25 0-27 32M40 40q-30-12-19-24 12-12 19 7 8-22 21-10 12 13-21 27m0 0q-18 15-28 0 6-14 28 0m0 0q25-15 31 0-12 15-31 0"/></svg></aside><section class="conversation" aria-label="当前会话"><div class="messages" id="messages" data-cid="${c.id}">${olderBanner}${c.messages.map(message).join("")}</div><div class="composer">${attachment ? `<span class="attachment">附件示例：${esc(attachment)} <button data-action="remove-file" aria-label="移除示例附件">×</button></span>` : ""}<form data-form="send"><button type="button" class="icon" data-action="attach" aria-label="添加示例附件">＋</button><textarea aria-label="消息" name="message" rows="1" placeholder="写一句，或者慢慢说…">${esc(state.drafts[c.id] || "")}</textarea><button class="send" aria-label="${generation?.cid === c.id ? "停止生成" : "发送消息"}" data-action="${generation?.cid === c.id ? "stop" : "send"}" type="${generation?.cid === c.id ? "button" : "submit"}">${generation?.cid === c.id ? "×" : "↗"}</button></form><div class="composer-note">${generation?.cid === c.id ? "示例回复中，点 × 可以停止" : "此处仅演示交互，不调用模型。草稿保存在本浏览器。"}</div></div></section></div>`
    );
  }
  function sessions() {
    const items = state.conversations.filter(
      (c) =>
        c.archived === archive &&
        (!filterPartner || c.partner === filterPartner),
    );
    return page(
      "聊天",
      "每一段对话，都有自己的书签。",
      `${filterPartner ? `<button class="quiet" data-action="clear-filter">${esc(partner().name)} 的聊天 · 查看全部</button>` : ""}<div class="tools"><div class="tabs" role="tablist"><button role="tab" aria-selected="${!archive}" data-action="recent"><span ${!archive ? "data-annotate" : ""}>最近</span></button><button role="tab" aria-selected="${archive}" data-action="archived"><span ${archive ? "data-annotate" : ""}>已归档</span></button></div><button class="quiet" data-action="new-chat">＋ 新会话</button></div>${
        items
          .map((c) => {
            const p = state.partners.find((p) => p.id === c.partner);
            return `<div class="row"><button class="row-main" data-action="open-chat" data-id="${c.id}">${av(p)}<span class="row-body"><strong>${esc(c.title)}</strong><small>${esc(p.name)} · ${esc(c.messages.at(-1)?.text.slice(0, 35) || "还没有消息")}</small></span></button>${c.archived ? `<div class="archive-wheel" role="group" aria-label="${esc(c.title)}的归档操作"><button data-action="restore-conversation" data-id="${esc(c.id)}">恢复</button><button class="danger" data-action="delete-conversation" data-id="${esc(c.id)}">删除</button></div>` : `<button class="session-more icon" data-action="conversation-actions" data-id="${c.id}" aria-label="${esc(c.title)}的会话操作">···</button>`}</div>`;
          })
          .join("") || '<p class="zero">这里还没有会话。</p>'
      }`,
    );
  }
  const homeIconCatalog = [
    {
      id: "settings",
      label: "设置",
      paths:
        "M25 9l2-5h10l2 5 6 3 5-1 5 8-4 5v7l4 5-5 8-5-1-6 3-2 5H27l-2-5-6-3-5 1-5-8 4-5v-7l-4-5 5-8 5 1z M40 27a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
    },
    {
      id: "chat",
      label: "聊天",
      paths:
        "M10 12q19-3 39 0l2 25q-15 4-29 1l-12 10 2-12z M20 24q12-1 22 0 M20 30h14 M40 44l9 7-1-9 7-3-2-19",
    },
    {
      id: "partners",
      label: "伙伴",
      paths:
        "M29 24a9 9 0 1 0-18 0 9 9 0 0 0 18 0 M3 52q1-19 17-19 15 0 16 19 M50 21a7 7 0 1 0-14 0 7 7 0 0 0 14 0 M37 32q19-3 21 17 M10 10l-2-3 M47 8l3-3",
    },
    {
      id: "memory",
      label: "记忆",
      paths:
        "M35 8q-19 3-16 23 3 18 23 16-25 14-32-10Q3 14 35 8z M44 12l2 5 6 1-5 4 1 6-5-3-5 3 1-6-4-4 6-1z M48 39v8 M44 43h8",
    },
    {
      id: "gallery",
      label: "图库",
      paths:
        "M10 10q21-2 42 0l-1 40q-22 2-42 0z M16 43l12-15 9 10 6-7 7 12 M23 20a4 4 0 1 0-8 0 4 4 0 0 0 8 0 M12 55q22 2 43-1",
    },
    {
      id: "appearance",
      label: "外观",
      paths:
        "M23 10h19l8 19H15z M32 29v21 M22 52q11-3 22 0 M53 13l5-3 M55 22h6 M8 22H3 M12 12l-5-3",
    },
  ];
  homeIconCatalog.push({ id: "diagnostics", label: "诊断", paths: "M13 9q18-2 35 1l1 44-35 1z M22 22l4 4 7-9 M22 37h17 M22 44h11 M41 22a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M46 34l7 8" });
  homeIconCatalog.push({id:'reading',label:'书房',paths:'M8 14q12-5 24 3 12-8 24-3l-1 37q-11-4-23 2-12-6-23-2z M32 17v36 M14 24q7-2 12 1 M38 25q6-3 12-1 M14 34q7-2 12 1 M38 35q6-3 12-1'});
  const homeShortcuts = [
    ...["partners", "chat", "diagnostics", "settings", "appearance", "reading"].map((id) =>
      homeIconCatalog.find((item) => item.id === id),
    ),
    {
      id: "coming",
      label: "未完待续",
      paths:
        "M15 30l-2-19 15 10q7-2 13 0l14-10-2 24q6 23-23 23Q8 57 15 30z M22 35l4 1 M42 35l-4 1 M31 40l3 1-2 3 M32 44q-4 6-8 1 M32 44q4 6 8 1 M17 40L5 37 M17 45L5 46 M47 40l12-4 M47 45l12 1",
    },
  ];
  const carouselItems = [
    homeShortcuts.at(-1),
    ...homeShortcuts,
    homeShortcuts[0],
  ];
  let homeWelcomeShown = false;
  const catDrawing =
    '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M13 31l-1-19 16 10q5-2 12 0l15-11-2 23q4 21-21 22Q9 56 13 31z M21 36l5 1 M44 36l-5 1 M31 41h4l-2 3 M33 44q-4 6-9 1 M33 44q4 6 8 1 M16 41L4 38 M16 46L4 47 M48 41l12-4 M48 46l12 1"/></svg>';
  function home() {
    const arrival = !homeWelcomeShown;
    homeWelcomeShown = true;
    return `<main class="page home"><div class="home-heading"><div class="home-greeting"><button class="cloud-status" type="button" data-cloud-status aria-label="尚未连接云端"></button><h1 data-annotate><button class="welcome-name ${arrival ? "is-arriving" : ""}" data-action="profile-name" aria-label="修改我的名字"><span class="welcome-cat" aria-hidden="true">${catDrawing}</span><span class="welcome-text">${esc(state.profile.name)}</span></button>，你回来啦。</h1><p>灯还亮着，今天也可以慢慢来。</p></div><button class="home-avatar-frame" data-action="choose-avatar" data-target="profile" aria-label="修改我的头像">${avatarContent(state.profile)}</button></div><img class="home-illustration" src="room.svg" alt="窗边的小书桌，月亮与睡着的猫"><section class="home-launcher" aria-label="小屋快捷入口"><p class="home-time">今天在檐岚 <strong>32 分钟</strong><small>时长示例</small></p><div class="home-carousel" role="group" aria-label="左右滑动选择快捷入口">${carouselItems.map((item, index) => `<button type="button" class="home-shortcut" ${index === 0 || index === carouselItems.length - 1 ? 'data-clone aria-hidden="true" tabindex="-1"' : ""} data-shortcut="${item.id}${index === 0 || index === carouselItems.length - 1 ? "-loop" : ""}" aria-label="${item.label}" ${item.id === "coming" ? 'aria-disabled="true"' : ""}><svg viewBox="0 0 64 64" aria-hidden="true"><path d="${item.paths}"/></svg><span>${item.label}</span></button>`).join("")}</div><div class="carousel-controls"><button type="button" data-action="shortcut-prev" aria-label="上一个快捷入口">‹</button><small id="carousel-hint" aria-live="polite">左右滑动选择，点中间进入</small><button type="button" data-action="shortcut-next" aria-label="下一个快捷入口">›</button></div></section></main>`;
  }
  function setupCarousel() {
    const track = app.querySelector(".home-carousel");
    if (!track) return;
    const buttons = [...track.querySelectorAll(".home-shortcut")];
    let selected =
        Math.max(
          0,
          homeShortcuts.findIndex(
            (item) => item.id === (state.homeShortcut || "chat"),
          ),
        ) + 1,
      drag = null,
      suppress = false,
      settleTimer;
    const width = () => track.clientWidth / 3;
    const sync = () => {
      const w = width();
      if (!track.isConnected || !Number.isFinite(w) || w <= 0) return;
      const next = Math.max(
        0,
        Math.min(buttons.length - 1, Math.round(track.scrollLeft / w)),
      );
      selected = next;
      buttons.forEach((button, i) => {
        button.classList.toggle("selected", i === next);
        button.setAttribute("aria-current", String(i === next));
      });
      if (state.homeShortcut !== carouselItems[next].id) {
        state.homeShortcut = carouselItems[next].id;
        persist();
      }
    };
    const select = (index) => {
      selected = Math.max(0, Math.min(buttons.length - 1, index));
      track.scrollTo({
        left: selected * width(),
        behavior: reduced() ? "instant" : "smooth",
      });
    };
    const settle = () => {
      if (drag) return;
      clearTimeout(settleTimer);
      if (selected === 0 || selected === buttons.length - 1) {
        selected = selected === 0 ? homeShortcuts.length : 1;
        track.scrollTo({ left: selected * width(), behavior: "instant" });
        sync();
      }
    };
    track.addEventListener(
      "scroll",
      () => {
        sync();
        clearTimeout(settleTimer);
        settleTimer = setTimeout(settle, 160);
      },
      { passive: true },
    );
    track.addEventListener("scrollend", settle);
    track.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next =
        e.key === "Home"
          ? 1
          : e.key === "End"
            ? buttons.length - 2
            : selected + (e.key === "ArrowRight" ? 1 : -1);
      select(next);
      buttons[Math.max(0, Math.min(buttons.length - 1, next))].focus({
        preventScroll: true,
      });
    });
    track.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      drag = { x: e.clientX, left: track.scrollLeft, moved: false };
    });
    track.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 5) {
        drag.moved = true;
        track.setPointerCapture(e.pointerId);
        track.classList.add("dragging");
      }
      if (drag.moved) track.scrollLeft = drag.left - dx;
    });
    const finish = (e) => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      track.classList.remove("dragging");
      if (track.hasPointerCapture(e.pointerId))
        track.releasePointerCapture(e.pointerId);
      if (moved) {
        suppress = true;
        select(Math.round(track.scrollLeft / width()));
        setTimeout(() => (suppress = false), 0);
      }
    };
    track.addEventListener("pointerup", finish);
    track.addEventListener("pointercancel", finish);
    buttons.forEach((button, index) =>
      button.addEventListener("click", () => {
        if (suppress || carouselItems[index].id === "coming") return;
        if (index !== selected) {
          select(index);
          return;
        }
        const item = carouselItems[index];
        if (item.id === "chat") {
          filterPartner = "";
          go("sessions");
        } else if (item.id === "memory") {
          const c = state.conversations.find((c) => c.id === state.last);
          go("memory", { pid: c?.partner || state.partners[0].id });
        } else go(item.id);
      }),
    );
    app.querySelector("[data-action=shortcut-prev]").onclick = () =>
      select(selected - 1);
    app.querySelector("[data-action=shortcut-next]").onclick = () =>
      select(selected + 1);
    const observer = new ResizeObserver(() => {
      track.scrollTo({ left: selected * width(), behavior: "instant" });
      sync();
    });
    observer.observe(track);
    carouselCleanup = () => {
      observer.disconnect();
      clearTimeout(settleTimer);
    };
    track.scrollTo({ left: selected * width(), behavior: "instant" });
    sync();
  }
  function peopleIcon(group = false) {
    return `<svg viewBox="0 0 64 64" aria-hidden="true"><g>${(group ? [12, 32, 52] : [32]).map((x, i) => `<circle cx="${x}" cy="${group && i !== 1 ? 25 : 20}" r="${group ? 6 : 8}"/><path d="M${x - (group ? 9 : 13)} 53q0-${group ? 17 : 23} ${group ? 9 : 13}-${group ? 17 : 23} ${group ? 9 : 13} 0 ${group ? 9 : 13} ${group ? 17 : 23}"/>`).join("")}</g></svg>`;
  }
  function partnerList() {
    return `<button class="add-partner" data-action="create-partner">＋ 添加伙伴</button>${state.partners.map((p) => `<div class="row"><button class="row-main" data-action="partner" data-id="${p.id}">${av(p)}<span class="row-body"><strong>${esc(p.name)}</strong><small>${esc(p.model)}</small></span></button><div class="archive-wheel partner-wheel" role="group" aria-label="${esc(p.name)}的伙伴操作"><button data-action="partner" data-id="${p.id}">编辑</button><button class="danger" data-action="delete-partner" data-id="${p.id}">删除</button></div></div>`).join("")}`;
  }
  function partners() {
    const group = state.partnerMode === "group";
    return (
      header(group ? "群聊" : "伙伴") +
      `<main class="page partners-page"><section class="partner-content" aria-label="${group ? "群聊区域，尚未接入后端" : "伙伴列表"}">${group ? "" : partnerList()}</section><footer class="partner-mode"><div class="mode-control" role="group" aria-label="伙伴与群聊">${peopleIcon()}<div class="mode-track"><span class="mode-guide" aria-hidden="true"></span><button class="mode-thumb" type="button" role="slider" aria-label="伙伴与群聊切换" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${group ? 100 : 0}" aria-valuetext="${group ? "群聊" : "伙伴"}"></button></div>${peopleIcon(true)}</div><p class="mode-hint">拖到另一端，切换${group ? "伙伴" : "群聊"}</p></footer></main>`
    );
  }
  function setupPartnerMode() {
    const track = app.querySelector(".mode-track");
    if (!track) return;
    const thumb = track.querySelector(".mode-thumb");
    let origin = state.partnerMode === "group" ? 1 : 0,
      progress = origin,
      drag = null;
    const distance = () => track.clientWidth - thumb.offsetWidth - 10;
    const place = (p) => {
      progress = Math.max(0, Math.min(1, p));
      thumb.style.transform = `translateX(${progress * distance()}px)`;
      thumb.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
      thumb.setAttribute(
        "aria-valuetext",
        progress === 0
          ? "伙伴"
          : progress === 1
            ? "群聊"
            : "拖动中，需到达另一端",
      );
      track.classList.toggle("at-end", progress === 0 || progress === 1);
    };
    const commit = () => {
      if (progress !== 0 && progress !== 1) {
        place(origin);
        return;
      }
      origin = progress;
      state.partnerMode = origin ? "group" : "single";
      persist();
      app.querySelector(".topbar h1").textContent = origin ? "群聊" : "伙伴";
      const content = app.querySelector(".partner-content");
      content.innerHTML = origin ? "" : partnerList();
      content.setAttribute(
        "aria-label",
        origin ? "群聊区域，尚未接入后端" : "伙伴列表",
      );
      app.querySelector(".mode-hint").textContent =
        "拖到另一端，切换" + (origin ? "伙伴" : "群聊");
    };
    thumb.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = { pointer: e.pointerId, x: e.clientX, start: progress };
      track.classList.add("dragging");
      thumb.setPointerCapture(e.pointerId);
    });
    thumb.addEventListener("pointermove", (e) => {
      if (drag?.pointer === e.pointerId)
        place(drag.start + (e.clientX - drag.x) / distance());
    });
    thumb.addEventListener("pointerup", (e) => {
      if (drag?.pointer !== e.pointerId) return;
      drag = null;
      track.classList.remove("dragging");
      commit();
    });
    thumb.addEventListener("pointercancel", () => {
      drag = null;
      track.classList.remove("dragging");
      place(origin);
    });
    thumb.addEventListener("keydown", (e) => {
      if (
        !["ArrowLeft", "ArrowRight", "Home", "End", "Enter", "Escape"].includes(
          e.key,
        )
      )
        return;
      e.preventDefault();
      if (e.key === "Escape") {
        place(origin);
        return;
      }
      place(
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? 1
            : e.key === "ArrowLeft"
              ? Math.round((progress - 0.1) * 10) / 10
              : e.key === "ArrowRight"
                ? Math.round((progress + 0.1) * 10) / 10
                : progress,
      );
      if (progress === 0 || progress === 1 || e.key === "Enter") commit();
    });
    const observer = new ResizeObserver(() => place(progress));
    observer.observe(track);
    modeCleanup = () => observer.disconnect();
    place(origin);
  }
  function detail() {
    const p = partner();
    return (
      header("伙伴") +
      `<main class="page partner-detail"><div class="partner-identity compact-identity">${av(p, true)}<h1>${esc(p.name)}</h1></div><nav class="partner-sections" aria-label="伙伴设置">${row("基础信息", "", "basic")}${row("提示词", "", "prompt")}${row("记忆", p.memory ? "已启用" : "未启用", "memory")}${row("MCP 工具", "", "tools")}${row("Skill", "", "partner-skills")}${row("定时唤醒", "", "wakeups")}${row("本地工具", "", "local-tools")}${row("查看历史聊天", "", "partner-history")}${row("其他设置", "", "model")}</nav></main>`
    );
  }
  function providerFor(p) {
    return state.providers.find((r) =>
      p.connectionId ? r.id === p.connectionId : r.name === p.connection,
    );
  }
  function modelsFor(r) {
    if (live) return live.modelsFor(r);
    if (!r) return [];
    if (r.kind === "Claude Code")
      return [
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          status: "未验证",
        },
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          status: "未验证",
        },
      ];
    return [...new Set([r.model, ...(r.models || [])].filter(Boolean))].map(
      (name) => ({ id: name, name, status: "示例模型" }),
    );
  }
  function picker(kind, label, current, options) {
    return `<section class="diary-picker"><button class="picker-trigger" data-action="picker" data-id="${kind}" aria-controls="picker-${kind}" aria-expanded="false"><span>${label}</span><span class="picker-current">${esc(current || "尚未选择")}</span></button><div class="picker-body" id="picker-${kind}" aria-hidden="true" inert><div class="picker-clip"><div class="picker-scroll" role="group" aria-label="${label}选项">${options || '<p class="fineprint">先选择一个提供商。</p>'}</div></div></div></section>`;
  }
  function basic() {
    const p = partner(),
      r = providerFor(p),
      models = modelsFor(r);
    return page(
      "基础信息",
      "",
      `<div class="basic-avatar"><button data-action="choose-avatar" data-target="partner" aria-label="修改伙伴头像">${av(p, true)}</button></div><form class="form basic-form" data-form="basic"><label class="sr-only" for="partner-name">助手名字</label><div class="sketch-field"><input id="partner-name" name="partner-name" data-inline-save="partner-name" maxlength="60" autocomplete="off" value="${esc(p.name)}" aria-describedby="basic-status"></div><span id="basic-status" class="inline-status" role="status">直接编辑名字</span></form>${picker("provider", "提供商", r?.name, state.providers.filter(item=>!['elevenlabs','fish-audio'].includes(item.kind)).map((item) => `<button class="picker-option" data-action="choose-provider" data-id="${esc(item.id)}" aria-pressed="${r?.id === item.id}" ${item.enabled ? "" : "disabled"}><span>${esc(item.name)}</span><small>${item.enabled ? "" : "全局已停用"}</small></button>`).join(""))}${picker("model", "聊天模型", p.model, models.map((m) => `<button class="picker-option" data-action="choose-model" data-id="${esc(m.id)}" aria-pressed="${p.model === m.name || p.modelId === m.id}" ${r?.enabled && m.available !== false ? "" : "disabled"}><span>${esc(m.name)}</span><small>${m.status}</small></button>`).join(""))}`,
    );
  }
  function prompt() {
    return page(
      "提示词",
      "",
      `<form class="form" data-form="prompt"><label><span class="prompt-label" data-annotate>写给 ${esc(partner().name)} 的话</span><span class="sketch-field"><textarea name="prompt">${esc(partner().prompt)}</textarea></span></label><div class="actions"><button class="primary" type="submit">保存提示词</button><span class="saved" role="status"></span></div></form>`,
    );
  }
  function model() {
    const p = partner();
    return page(
      "其他设置",
      "",
      `<form class="form" data-form="model"><label>回复温度<input name="temperature" type="number" step="0.1" min="0" max="2" value="${p.temperature ?? 0.7}"></label><label>一句简介<textarea name="about">${esc(p.about)}</textarea></label><details><summary>高级设置</summary><p class="fineprint">正式版的运行参数、能力和标识会保留。本原型未接入这些后端字段。</p></details><div class="actions"><button class="primary">保存其他设置</button><span class="saved" role="status"></span></div></form>`,
    );
  }
  function serverTools(s) {
    // Shared catalog names are deduplicated during concurrent loading, but
    // availability belongs to the selected partner, never the first responder.
    if (live && partner()?._catalog)
      return partner()._catalog.filter(t => t.kind === "mcp" && t.server_id === s.id)
        .map(t => ({id: t.name, name: t.name, available: t.available, reason: t.unavailable_reason}));
    return (
      s.tools ||
      (["s1", "s2"].includes(s.id)
        ? [
            { id: "read", name: "读取资料" },
            { id: "write", name: "写入资料" },
          ]
        : [])
    );
  }
  const localCatalog = live
    ? live.localCatalog
    : [
        {
          id: "search",
          name: "网页搜索",
          tools: [{ id: "search", name: "web_search" }],
        },
        {
          id: "avatars",
          name: "头像图库",
          tools: [
            { id: "avatarList", name: "list_avatar_gallery" },
            { id: "avatarSet", name: "set_my_avatar" },
          ],
        },
      ];
  const localGrant = (p, id) =>
    p.localGroups?.[id] ?? { on: id === "search" && !!p.tools.search };
  function grantSwitch(name, checked, label, attributes = "") {
    return `<label class="switch"><span class="sr-only">${esc(label)}</span><input type="checkbox" name="${esc(name)}" ${checked ? "checked" : ""} ${attributes}></label>`;
  }
  function tools() {
    const p = partner();
    return page(
      "MCP 工具",
      "",
      `<form class="form permission-list" data-form="tools" data-pid="${p.id}">${state.servers.map((s) => `<div class="permission-row"><button class="resource-name" data-action="partner-mcp-card" data-id="${s.id}" type="button"><span>${esc(s.name)}</span>${s.enabled ? "" : "<small>共享连接已停用</small>"}</button>${grantSwitch(s.id + "-on", !!p.servers[s.id]?.on, "允许使用 " + s.name, `data-server-switch="${s.id}"`)}</div>`).join("") || '<p class="muted">还没有 MCP 连接。</p>'}</form>`,
    );
  }
  function localRotationRow() {
    const view=partner()._localView?.rotation;
    if(view?.pending)return '<div class="permission-row rotation-task-row" data-local-rotation><button type="button" disabled class="resource-name">上下文轮换</button><span role="status">读取中…</span></div>';
    if(!view?.data)return `<div class="permission-row" data-local-rotation><span>上下文轮换</span><button type="button" class="quiet" data-action="local-tools">读取失败，重试</button></div>`;
    return `<div class="permission-row rotation-task-row" data-local-rotation data-rotation-ready><button class="resource-name" data-action="local-rotation" type="button">上下文轮换</button>${grantSwitch("rotation-auto",!!view.data.config.auto_enabled,"自动上下文轮换")}</div>`;
  }
  function localTools() {
    const p=partner(),view=p._localView;
    const rows=localCatalog.map(g=>{
      if(g.id==='artifact'&&live){const a=view?.artifact?.data;return `<div class="permission-row" data-artifact-grant><button class="resource-name" data-action="local-tool-card" data-id="artifact" type="button"><span>文件创造</span><small class="fineprint" role="status">${esc(a&&!a.available?a.reason:a&&!p._toolboxReady?'工具搜索未配置，当前直接调用':'')}</small></button>${a?grantSwitch('artifact-grant',a.enabled===true,'允许伙伴自主制作 PDF、Markdown、TXT 文件并发送到聊天',!a.available&&!a.enabled?'disabled':''):'<button class="quiet" type="button" data-action="local-tools">读取失败，重试</button>'}</div>`;}
      return `${g.id==='reading'&&live?localRotationRow():''}<div class="permission-row"><button class="resource-name" data-action="local-tool-card" data-id="${g.id}" type="button">${g.name}</button>${grantSwitch(g.id+'-on',!!localGrant(p,g.id).on,'允许使用 '+g.name,`data-local-group="${g.id}" ${g.available===false?'disabled':''}`)}</div>`;
    }).join('');
    return page('本地工具','',live&&!view?'<p role="status" aria-busy="true">正在读取本地工具…</p>':`<form class="form permission-list" data-form="local-tools" data-pid="${p.id}">${rows}${live&&!localCatalog.some(g=>g.id==='reading')?localRotationRow():''}</form>`);
  }
  function toolCard(id, local = false) {
    const p = partner(),
      resource = local
        ? localCatalog.find((g) => g.id === id)
        : state.servers.find((s) => s.id === id);
    if (!resource) return;
    const list = local ? resource.tools : serverTools(resource),
      allowed = local
        ? resource.available !== false
        : !!p.servers[id]?.on && resource.enabled;
    showSheet(
      resource.name,
      `<form class="form tool-options" data-form="${local ? "local-tools" : "tools"}" data-pid="${p.id}">${list.map((t) => `<div class="square-row toolbox-tool-row"><span>${esc(t.name)}</span><div class="toolbox-switches"><div><small>启用</small>${local&&id==='artifact'?`<span class="fineprint">${p._localView?.artifact?.data?.enabled?'已授权':'未授权'}</span>`:grantSwitch(local ? t.id : id + "-" + t.id,!!(local ? p.tools[t.id] : p.servers[id]?.[t.id]),"启用 "+t.name,`${local ? `data-local-tool="${id}"` : `data-tool-server="${id}"`} ${allowed && t.available !== false ? "" : "disabled"}`)}</div><div class="toolbox-yellow"><small>工具箱</small>${grantSwitch("toolbox-"+t.id,!!(p.toolboxModes?.[t.id]??p._settings?.toolbox?.[t.id]),"将 "+t.name+" 放入工具箱",`data-toolbox="${esc(t.id)}" ${allowed && t.available !== false && (local ? p.tools[t.id] : p.servers[id]?.[t.id]) && p._toolboxReady ? "" : "disabled"}`)}</div></div></div>`).join("") || '<p class="muted">尚未发现工具。</p>'}</form>`,
      "tool-card",
    );
  }
  function markOpened() {
    if (live) {
      live.opened(route.cid);
      return;
    }
    const c = conv();
    c.lastOpenedAt = new Date().toISOString();
    persist();
  }
  function historyPage() {
    const items = state.conversations.filter((c) => c.partner === partner().id);
    return page(
      "过往",
      "",
      `<div class="partner-history">${
        items
          .map((c) => {
            const date = c.lastOpenedAt && new Date(c.lastOpenedAt),
              valid = date && !Number.isNaN(date.getTime());
            return `<button class="row history-row" data-action="open-chat" data-id="${c.id}"><span class="row-body"><strong>${esc(c.title)}</strong><small>${esc(c.messages.at(-1)?.text.slice(0, 60) || "还没有消息")}</small><span class="history-date">${valid ? `<time datetime="${esc(c.lastOpenedAt)}">${esc(new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date))}</time>` : "尚未打开"}</span></span></button>`;
          })
          .join("") || '<p class="zero">还没有一起写下的对话。</p>'
      }</div>`,
    );
  }
  function memory() {
    const p = partner(),
      mem = state.memories.filter((m) => m.partner === p.id);
    let body = `<form class="form" data-form="memory"><label class="switch">启用 ${esc(p.name)} 的记忆<input type="checkbox" name="enabled" ${p.memory ? "checked" : ""}></label></form>`;
    if (!zone)
      body += `<div class="memory-entrance">${[
        ["stars", "☾", "星空"],
        ["sky", "☁", "天空"],
        ["sea", "≈", "海洋"],
        ["lake", "◌", "湖泊"],
      ]
        .map(
          ([z, icon, label]) =>
            `<button class="realm-${z}" data-action="zone" data-id="${z}"><span class="realm-icon">${icon}</span>${label}</button>`,
        )
        .join(
          "",
        )}</div><p class="muted">档案与约定，日常与观点，还有彼此认识的人。</p>`;
    else {
      body += `<div class="tools"><button class="quiet" data-action="zone" data-id="">‹ 记忆世界</button><button class="quiet" data-action="new-memory">＋ 新增${zone === "sea" ? "人物" : "记忆"}</button></div>`;
      if (zone === "sea")
        body += `<div class="tabs"><button data-action="owner" data-id="AI" aria-selected="${owner === "AI"}">AI 社交</button><button data-action="owner" data-id="猫猫" aria-selected="${owner === "猫猫"}">猫猫社交</button></div><div class="social-graph"><svg viewBox="0 0 500 300" preserveAspectRatio="none"><path d="M250 150L400 75M250 150L95 225"/></svg><div class="social-center">${av(p)}<small>${owner === "AI" ? esc(p.name) : "猫猫"}</small></div>${state.people
          .filter((u) => u.partner === p.id && u.owner === owner)
          .map(
            (u, i) =>
              `<button class="social-person ${i ? "second" : ""}" data-action="person" data-id="${u.id}">○<br>${esc(u.name)}</button>`,
          )
          .join("")}</div>`;
      else {
        const selected = mem.filter((m) => m.section === zone);
        body += `<div class="memory-sky">${
          zone === "stars"
            ? `<div class="memory-pins">${selected
                .filter((m) => m.fixed)
                .map(
                  (m, i) =>
                    `<button data-action="memory-card" data-id="${m.id}"><span>${i ? "✧" : "☾"}</span>${esc(m.title)}</button>`,
                )
                .join("")}</div>`
            : ""
        }<div class="memory-dots">${
          selected
            .filter((m) => !m.fixed)
            .map(
              (m) =>
                `<button class="memory-dot ${m.purple ? "purple" : ""}" data-action="memory-card" data-id="${m.id}"><span>${zone === "stars" ? "✦" : "•"}</span>${esc(m.title)}</button>`,
            )
            .join("") || '<p class="muted">还没有记录，点 ＋ 留下一条。</p>'
        }</div></div>`;
      }
    }
    return page(
      "记忆",
      p.memory
        ? "只查看和管理当前伙伴的示例记忆。"
        : "记忆已关闭；查看记录不会自动启用召回。",
      body,
    );
  }
  function settings() {
    return page(
      "设置",
      "照顾好小屋，其余的留给聊天。",
      `<section class="account-summary"><button class="profile-avatar" data-action="profile-avatar" aria-label="修改我的头像">${av(state.profile)}</button><button class="quiet" data-action="profile-name">${esc(state.profile.name)}</button></section>` +
        row("设备与登录", "", "explain-account") +
        row("本机文件", "", "local-files") +
        row("消息通知", "", "message-notifications") +
        (window.YanlanNative?row("原生功能授权", "", "native-permissions"):"") +
        (window.YanlanNative?row("隐私与安全", "", "privacy-security"):"") +
        row("功能模型", "", "function-models") +
        row("模型与连接", "", "providers") +
        row("MCP 连接", "", "servers") +
        row("Skill", "", "skills") +
        row("文件存储", "", "storage") +
        row("头像图库", "", "gallery") +
        `<details class="paper-fold application-info"><summary>应用信息</summary><div class="paper-fold-body" data-application-info></div></details>`,
    );
  }
  function storage() { return page("文件存储", "", '<div data-storage-page role="status">正在读取附件存储…</div>'); }
  function providers() {
    return page(
      "模型与连接",
      "共享资源；伙伴只选择已有连接和模型。",
      `<div class="tools"><span class="scope">全局配置</span><button class="quiet" data-action="new-provider">＋ 添加连接</button></div>${state.providers.map((r) => row(r.name, r.kind + " · " + (r.enabled ? "已启用" : "已停用"), "provider", `data-id="${r.id}"`)).join("")}`,
    );
  }
  function provider() {
    const r = state.providers.find((r) => r.id === route.rid);
    return page(
      r.name,
      "连接状态仅演示；本原型不会测试或调用任何服务。",
      `<span class="scope">全局配置</span><form class="form" data-form="provider">${input("名称", "name", r.name)}${r.kind === "Claude Code" ? '<p class="muted">Claude Sonnet 4.5 · 未验证<br>Claude Opus 5.5 · 未验证</p>' : input("Base URL（示例）", "url", r.url, "url") + input("示例凭证（不保存，不发送）", "credential", "", "password") + input("手动模型名称", "model", r.model)}<label class="switch">全局启用<input type="checkbox" name="enabled" ${r.enabled ? "checked" : ""}></label><div class="actions"><button class="primary">保存示例配置</button><span class="saved" role="status"></span></div></form><button class="quiet" data-action="demo-test">查看测试状态示例</button>`,
    );
  }
  function servers() {
    return page(
      "MCP 连接",
      "管理共享连接，伙伴授权在伙伴工具页。",
      `<div class="tools"><span class="scope">全局配置</span><button class="quiet" data-action="new-server">＋ 添加连接</button></div>${state.servers.map((s) => `<div class="mcp-connection-row" data-mcp-row="${esc(s.id)}"><div class="mcp-connection-main">${row(s.name, s.enabled ? "共享连接 · 已启用" : "共享连接 · 已停用", "server", `data-id="${esc(s.id)}"`)}<div class="mcp-connection-actions">${live && s._raw?.auth_type !== "bearer" ? `<button type="button" class="quiet mcp-oauth-btn" data-mcp-oauth ${s._raw?.auth_type === "oauth" && s._raw?.needs_authorization ? "" : "hidden"}>${s._raw?.auth_type === "oauth" && !s._raw?.needs_authorization ? "重新认证" : "OAuth 认证"}</button>` : ""}<span data-mcp-toggle ${live && s._raw?.auth_type !== "bearer" && !(s._raw?.auth_type === "oauth" && !s._raw?.needs_authorization) ? "hidden" : ""}><label class="switch">启用<input type="checkbox" name="enabled" ${s.enabled ? "checked" : ""}></label></span></div></div><div class="mcp-connection-subrow" hidden><small class="fineprint mcp-subrow-note" data-oauth-discovery role="status"></small><button type="button" class="quiet mcp-check-btn" data-mcp-check hidden>重新检查认证</button></div></div>`).join("")}`,
    );
  }
  function server() {
    const s = state.servers.find((s) => s.id === route.sid);
    return page(
      s.name,
      "全局停用将影响所有使用此连接的伙伴。",
      `<form class="form" data-form="server">${input("名称", "name", s.name)}${input("URL（示例）", "url", s.url, "url")}<div><h2>自定义请求头</h2><p class="fineprint">示例值不会持久化或发送。正式版仍由服务器加密保存且不回显。</p><div id="headers"><div class="header-pair">${input("Header Name", "header-name", "Authorization")}${input("Header Value", "header-value", "", "password")}</div></div><button class="quiet" type="button" data-action="add-header">＋ 添加请求头</button></div><label class="switch">全局启用<input type="checkbox" name="enabled" ${s.enabled ? "checked" : ""}></label><details><summary>已发现工具（示例）</summary><p>读取资料 · 写入资料</p><p class="fineprint">这里查看能力，不设置伙伴权限。</p></details><div class="actions"><button class="primary">保存示例连接</button><span class="saved" role="status"></span></div></form>`,
    );
  }
  function applyAppearance() {
    const size =
      Number.isInteger(state.fontSize) &&
      state.fontSize >= 1 &&
      state.fontSize <= 100
        ? state.fontSize
        : 16;
    document.documentElement.style.setProperty("--chat-font", size + "px");
    document.documentElement.style.setProperty(
      "--thought-font",
      size * 0.78 + "px",
    );
    state.composerPet = state.composerPet === "clawd" ? "clawd" : "codex";
    window.YanlanComposerPet?.setCharacter?.(state.composerPet);
    floatingSpark.hidden = state.sparkEnabled === false;
    if (floatingSpark.hidden) sparkPlayer?.idle();
    fitComposer(app.querySelector(".composer textarea"));
  }
  function syncComposerPetButtons(group, pet) {
    group?.querySelectorAll?.('[role="radio"]').forEach((btn) => {
      const checked = btn.dataset.pet === pet;
      btn.setAttribute("aria-checked", String(checked));
      btn.tabIndex = checked ? 0 : -1;
    });
  }
  function selectComposerPet(pet, button) {
    const next = pet === "clawd" ? "clawd" : "codex";
    if (live?.composerPetChanged) {
      void live.composerPetChanged(next, button);
      return;
    }
    const form = button?.closest?.("form");
    const group = form?.querySelector?.("[data-composer-pet-control]");
    const status = form?.querySelector?.(".inline-status");
    state.composerPet = next;
    syncComposerPetButtons(group, next);
    applyAppearance();
    const ok = persist();
    if (status) status.textContent = ok ? "已保存" : "未保存";
  }
  function appearance() {
    const pet = state.composerPet === "clawd" ? "clawd" : "codex";
    return page(
      "外观",
      "",
      `<form class="form appearance-form" data-form="appearance"><label class="switch">Spark<input type="checkbox" name="sparkEnabled" ${state.sparkEnabled !== false ? "checked" : ""}></label><label class="appearance-row">字体大小<span class="sketch-field"><input type="number" name="fontSize" data-inline-save="font-size" min="1" max="100" step="1" value="${state.fontSize || 16}" aria-label="聊天字体大小"></span></label><div class="appearance-pet-row"><span id="composer-pet-label">小宠物</span><div class="pet-segmented" role="radiogroup" aria-labelledby="composer-pet-label" data-composer-pet-control><button type="button" role="radio" data-action="choose-composer-pet" data-pet="codex" aria-checked="${pet === "codex"}" tabindex="${pet === "codex" ? "0" : "-1"}">Codex</button><button type="button" role="radio" data-action="choose-composer-pet" data-pet="clawd" aria-checked="${pet === "clawd"}" tabindex="${pet === "clawd" ? "0" : "-1"}">Clawd</button></div></div>${window.YanlanTheme && !window.YanlanNative ? '<div class="appearance-pet-row"><span>UI 风格</span><div class="pet-segmented" role="group" aria-label="UI 风格"><button type="button" aria-pressed="true" data-ui-choice="paper">原版手绘</button><button type="button" aria-pressed="false" data-ui-choice="physics">Physics</button></div></div>' : ""}<span class="inline-status" role="status"></span></form>`,
    );
  }
  function account() {
    return page("账号", "", `<section class="account-summary"><button class="profile-avatar" data-action="profile-avatar" aria-label="修改我的头像">${av(state.profile)}</button><button class="quiet" data-action="profile-name">${esc(state.profile.name)}</button></section>${row("设备与登录", "", "explain-account")}${row("本机文件", "", "local-files")}${row("消息通知", "", "message-notifications")}`);
  }
  function gallery() {
    return page(
      "头像图库",
      "",
      `<div class="avatar-gallery">${state.avatars.map((a) => `<figure>${av({ avatar: a.id })}</figure>`).join("")}<label class="avatar-upload avatar-add" aria-label="上传头像"><span aria-hidden="true">＋</span><input type="file" data-live-avatar-target="gallery" accept="image/png,image/jpeg,image/webp" aria-label="上传头像到图库"></label></div><p class="fineprint"></p>`,
    );
  }
  let avatarTarget = null,
    avatarRequest = 0;
  function chooseAvatar(target) {
    avatarTarget =
      target === "profile"
        ? { kind: "profile" }
        : { kind: "partner", pid: partner().id };
    avatarRequest++;
    const person = target === "profile" ? state.profile : partner();
    showSheet(
      target === "profile" ? "我的头像" : "伙伴头像",
      `<div class="avatar-choices" role="group" aria-label="选择头像">${state.avatars.map((a) => `<button data-action="pick-avatar" data-id="${esc(a.id)}" aria-label="选择${esc(a.label)}" aria-pressed="${person.avatar === a.id}">${av({ avatar: a.id })}</button>`).join("")}</div><label class="avatar-upload">＋ 从设备选择一张图片<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" aria-label="上传本地头像"></label><p class="fineprint">仅保存在当前浏览器，同时加入头像图库。</p>`,
      "avatar-card",
    );
  }
  async function selectAvatar(id, target = avatarTarget) {
    const person =
      target?.kind === "profile"
        ? state.profile
        : state.partners.find((p) => p.id === target?.pid);
    if (!person) return false;
    const previous = person.avatar;
    person.avatar = id;
    if (!persist()) {
      person.avatar = previous;
      return false;
    }
    await closeSheet();
    render();
    app
      .querySelector(
        target.kind === "profile"
          ? ".home-avatar-frame"
          : ".basic-avatar button",
      )
      ?.focus({ preventScroll: true });
    return true;
  }
  document.addEventListener("change", async (e) => {
    if (!e.target.matches(".avatar-upload input")) return;
    if (live) {
      void live.avatarUpload(e.target, avatarTarget);
      return;
    }
    const input = e.target,
      file = input.files?.[0],
      target =
        e.target.dataset.liveAvatarTarget === "gallery"
          ? { kind: "gallery" }
          : { ...avatarTarget },
      request = avatarRequest;
    if (!file) return;
    if (
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
        file.type,
      ) ||
      file.size > 4 * 1024 * 1024
    ) {
      input.value = "";
      return notice("请选择 4MB 以内的 PNG、JPEG、WebP 或 GIF 图片。");
    }
    input.disabled = true;
    let source;
    try {
      source = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const img = new Image();
      img.src = source;
      await img.decode();
      if (request !== avatarRequest) return;
      if (img.naturalWidth * img.naturalHeight > 32000000)
        throw new Error("large image");
      const canvas = document.createElement("canvas"),
        scale = Math.min(
          1,
          256 / Math.max(img.naturalWidth, img.naturalHeight),
        );
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      if (state.avatars.length >= 20)
        return notice("图库先保留最多 20 张头像。");
      const image = {
        id: "a" + Date.now(),
        label: "本地头像 " + (state.avatars.filter((a) => a.src).length + 1),
        src: canvas.toDataURL("image/png"),
      };
      state.avatars.push(image);
      if (target.kind === "gallery") {
        persist();
        render();
        return;
      }
      if (!(await selectAvatar(image.id, target)))
        state.avatars = state.avatars.filter((a) => a.id !== image.id);
    } catch {
      notice("这张图片暂时无法读取，请换一张。");
    } finally {
      input.disabled = false;
      input.value = "";
    }
  });
  function info() {
    return page(
      "应用信息",
      "独立原型，不参与正式应用同步。",
      '<p>示例数据保存在当前浏览器。</p><p class="muted">没有 Service Worker，不读取正式聊天、凭证或记忆，不调用模型。</p><button class="quiet danger" data-action="reset">重置原型示例数据</button>',
    );
  }
  let carouselCleanup = null,
    modeCleanup = null;
  function render() {
    if (window.YanlanTheme?.inline.refresh()) return;
    if (live && !live.isAuthenticated() && !window.YanlanNative) return;
    if (live) live.committed(route);
    const previousList = document.getElementById("messages"),
      previousScroll = previousList?.scrollTop || 0,
      previousCid = previousList?.dataset.cid;
    thoughtObservers.splice(0).forEach((observer) => observer.disconnect());
    modeCleanup?.();
    modeCleanup = null;
    carouselCleanup?.();
    carouselCleanup = null;
    annotated.forEach((a) => a.remove());
    annotated = [];
    const markup = window.YanlanTheme?.owns(route.page) ? "" : viewMarkup(route);
    renderCurrent(markup, previousList, previousScroll, previousCid);
  }
  function viewMarkup(next) {
    const previous = route;
    route = next;
    try {
    const views = {
      chat,
      sessions,
      home,
      partners,
      partner: detail,
      basic,
      history: historyPage,
      "local-tools": localTools,
      prompt,
      model,
      tools,
      memory,
      settings,
      "native-permissions": () => page("原生功能授权", "", '<div class="paper-settings" data-native-permissions></div>'),
      "memory-todos":()=>page("记忆待办","",'<div data-memory-todos></div>'),
      "memory-retrieval":()=>page("记忆设置","",'<div data-memory-retrieval></div>'),
      "function-models":()=>page("功能模型","",'<div data-function-models></div>'),
      "function-model-editor":()=>page("功能模型","",'<div data-function-models></div>'),
      providers,
      provider,
      servers,
      server,
      "server-new":()=>page("添加 MCP 连接","",''),
      appearance,
      storage,
      account,
      gallery,
      info,
      reading:()=>page('书房','', '<div data-reading-root></div>'),
      'reading-bindings':()=>page('绑定聊天框','', '<div data-reading-root></div>'),
      'reading-select':()=>page('选择聊天框','', '<div data-reading-root></div>'),
      'reading-settings':()=>page('书房设置','', '<div data-reading-root></div>'),
      'reading-reader':()=>page('阅读','', '<div data-reading-root></div>'),
      skills: () => page("Skill", "", '<div data-skills-root role="region" aria-label="Skill 管理">连接后读取 Skill 库。</div>'),
      "skill-detail": () => page("Skill", "", '<div data-skills-root role="region" aria-label="Skill 详情">连接后读取 Skill。</div>'),
      wakeups:()=>page("定时唤醒","",'<div data-wakeup-root></div>'),
      "wakeup-detail":()=>page("唤醒计划","",'<div data-wakeup-root></div>'),
      "wakeup-history":()=>page("唤醒记录","",'<div data-wakeup-root></div>'),
      "wakeup-run":()=>page("唤醒详情","",'<div data-wakeup-root></div>'),
      "rotation-tasks":()=>page("上下文轮换","",'<div data-rotation-root></div>'),
      "rotation-detail":()=>page("上下文轮换","",'<div data-rotation-root></div>'),
      "rotation-runs":()=>page("整理记录","",'<div data-rotation-root></div>'),
      "memory-lake":()=>page("湖泊","",'<div data-rotation-root></div>'),
      "partner-skills": () => page("Skill", "", '<div data-skills-root role="region" aria-label="伙伴 Skill 授权">连接后读取授权。</div>'),
      diagnostics: () => header("诊断与反馈") + (window.YanlanDiagnostics?.page() || '<main class="page"><p>诊断模块尚未加载。</p></main>'),
    };
    return (views[route.page] || chat)();
    } finally { route = previous; }
  }
  function renderCurrent(markup, previousList, previousScroll, previousCid) {
    if (window.YanlanViewport?.setPage) {
      window.YanlanViewport.setPage(route.page || "chat");
    } else {
      document.documentElement.dataset.page = route.page || "chat";
    }
    app.dispatchEvent(new Event("yanlan:before-view"));
    app.innerHTML = markup;
    app.dispatchEvent(new Event("yanlan:view"));
    document.documentElement.dataset.reduced = String(state.reduced);
    applyAppearance();
    if (!live) {
      if (route.page === "chat") {
        window.YanlanComposerPet?.mount?.(app, {
          cid: route.cid,
          character: state.composerPet,
        });
      } else {
        window.YanlanComposerPet?.leave?.();
      }
    }
    setupCarousel();
    setupPartnerMode();
    window.YanlanPencilSwitch?.enhance(app);
    document.fonts.ready.then(() => requestAnimationFrame(annotate));
    const messages = document.getElementById("messages");
    if (live) void live.rendered(route).catch((error) => notice(error.message));
    if (messages) {
      syncGenerationMarker();
      hydrateChat();
      if (previousCid === route.cid && !chatFollow)
        messages.scrollTop = previousScroll;
      else {
        messages.scrollTop = messages.scrollHeight;
        chatFollow = true;
      }
      messages.addEventListener(
        "scroll",
        () => {
          chatFollow =
            messages.scrollHeight - messages.scrollTop - messages.clientHeight <
            56;
          const current = conv();
          if (messages.scrollTop <= 40 && current._hasOlder && !current._loadingOlder && live?.loadOlderMessages) {
            void live.loadOlderMessages(current.id);
          }
        },
        { passive: true },
      );
    }
  }
  function nav() {
    const c = route.page === "chat";
    showSheet(
      "去哪里坐坐？",
      `${c ? "<div>" + row("新会话", "另开一页，不覆盖现在的聊天", "new-chat") + row("会话操作", "重命名、归档", "conversation-actions") + "</div>" : ""}<p class="sheet-caption">小屋里的其他地方</p><nav class="nav-grid">${[
        ["home", "小屋", "回到窗边"],
        ["sessions", "聊天", "所有会话"],
        ["partners", "伙伴", "认识与了解"],
        ["diagnostics", "诊断", "本机记录与反馈"],
        ["settings", "设置", "小屋的共用设置"],
      ]
        .map(
          ([p, n, s]) =>
            `<button data-action="nav" data-id="${p}">${n}<small>${s}</small></button>`,
        )
        .join("")}</nav>`,
    );
  }
  function newChat() {
    showSheet(
      "和谁开一页新聊天？",
      state.partners
        .map((p) => row(p.name, p.model, "start-chat", `data-id="${p.id}"`))
        .join(""),
    );
  }
  function identity(create = false) {
    const p = partner();
    showSheet(
      create ? "认识一位伙伴" : "伙伴资料",
      `<form class="form" data-form="identity" data-create="${create}">${input("名称", "name", create ? "" : p.name)}${input("备用头像表情", "emoji", create ? "✧" : p.emoji)}${input("一句简介", "about", create ? "" : p.about)}<p class="fineprint">这是简短资料。提示词、模型、记忆与权限在伙伴详情分别设置。</p><button class="primary">${create ? "创建示例伙伴" : "保存资料"}</button></form>`,
    );
  }
  function memoryCard(mid, edit = false) {
    const m = state.memories.find((m) => m.id === mid);
    if (!m) return;
    showSheet(
      m.title,
      edit
        ? `<form class="form" data-form="memory-edit" data-id="${m.id}">${input("标题", "title", m.title)}<label>记忆内容<textarea name="text">${esc(m.text)}</textarea></label>${input("召回关键词", "keywords", m.keywords || "")}${m.kind?.includes("观点") ? input("修订原因", "reason", "") : ""}<button class="primary">保存记忆</button></form>`
        : `${!m.fixed ? `<button class="policy" data-policy="${m.policy}" data-action="policy" data-id="${m.id}"><i></i>${m.policy} · 点光点切换</button>` : "<small>ALWAYS · 必读资料</small>"}<p class="plain-text" data-edit-memory="${m.id}" tabindex="0">${esc(m.text)}</p><p class="fineprint">双击文字编辑，也可以点下方编辑。</p><div class="actions"><button class="quiet" data-action="edit-memory" data-id="${m.id}">编辑</button><button class="quiet danger" data-action="delete-memory" data-id="${m.id}">${m.fixed ? "清空资料" : "删除记忆"}</button></div>${m.revision ? `<small>上次修订原因：${esc(m.revision)}</small>` : ""}`,
    );
  }
  function personCard(uid, tab = "profile") {
    const u = state.people.find((u) => u.id === uid);
    showSheet(
      u.name,
      `<div class="tabs"><button data-action="person" data-id="${u.id}">资料</button><button data-action="person-events" data-id="${u.id}">事件</button></div>${tab === "profile" ? `<p class="plain-text">${esc(u.text)}</p>` : u.events.map((e) => `<p class="plain-text">${esc(e)}</p>`).join("")}<button class="quiet" data-action="person-edit" data-id="${u.id}" data-tab="${tab}">＋ ${tab === "profile" ? "编辑资料" : "追加事件"}</button>`,
    );
  }
  function startGeneration(text) {
    const c = conv();
    if (generation) {
      notice("请先停止正在生成的示例回复。");
      return;
    }
    if (!text.trim() && !attachment) return;
    chatFollow = true;
    const rawUserText =
      text.trim() + (attachment ? "\n[示例附件：" + attachment + "]" : "");
    const demoBindings =
      window.YanlanStickers?.consumeDraftBindings?.(c.id, rawUserText) || [];
    c.messages.push({
      role: "user",
      text: rawUserText,
      stickerSegments: window.YanlanStickers?.buildOptimisticSegments?.(
        rawUserText,
        demoBindings,
      ),
    });
    attachment = "";
    state.drafts[c.id] = "";
    const mid = "reply-" + Date.now(),
      m = {
        id: mid,
        role: "assistant",
        text: "",
        thought:
          "这是预置的公开摘要示例，用于体验展开与收起，不代表任何模型实际推理。",
      };
    c.messages.push(m);
    const response =
      "嗯，我在听。\n\n你可以一件一件地说，我们不赶时间。先把最想放下的那一点，留在这一页吧。";
    let i = 0;
    generation = {
      cid: c.id,
      timer: setInterval(() => {
        m.text += response.slice(i, i + 2);
        i += 2;
        const el = app.querySelector(`[data-message="${mid}"]`);
        if (el) {
          const follow = chatFollow;
          syncMessageBody(el, m, true);
          const list = document.getElementById("messages");
          if (follow) list.scrollTop = list.scrollHeight;
        }
        if (i >= response.length) {
          clearInterval(generation.timer);
          generation = null;
          persist();
          if (route.page === "chat" && route.cid === c.id) render();
        }
      }, 100),
    };
    persist();
    render();
  }
  function saved(form) {
    dirty = false;
    persist();
    form
      .querySelectorAll("input[type=password]")
      .forEach((i) => (i.value = ""));
    const s = form.querySelector(".saved");
    if (s) s.textContent = "已保存到原型";
    else notice("已保存到原型");
  }
  document.addEventListener("input", (e) => {
    if (e.target.matches(".composer textarea")) {
      fitComposer(e.target);
      state.drafts[conv().id] = e.target.value;
      if (window.YanlanNative?.saveDraft) window.YanlanNative.saveDraft(conv().id, e.target.value);
      else persist();
      window.YanlanCall?.syncComposerButton?.();
    } else if (
      e.target.type !== "checkbox" &&
      !e.target.dataset.inlineSave &&
      e.target.closest("form[data-form]") &&
      !e.target.closest("dialog")
    )
      dirty = true;
  });
  document.addEventListener("input", (e) => {
    const input = e.target;
    if (input.dataset.inlineSave !== "partner-name") return;
    if (live) {
      live.nameInput(input, partner().id);
      return;
    }
    const p = partner(),
      value = input.value.trim(),
      status = app.querySelector("#basic-status");
    if (!value) {
      status.textContent = "名字不能为空";
      return;
    }
    const old = p.name;
    p.name = value;
    if (persist()) status.textContent = "已保存";
    else {
      p.name = old;
      status.textContent = "未保存";
    }
  });
  document.addEventListener("change", (e) => {
    const input = e.target;
    if (input.name !== "fontSize") return;
    if (!input.checkValidity()) {
      input.reportValidity();
      return;
    }
    if (live) {
      void live.fontChanged(input);
      return;
    }
    state.fontSize = Number(input.value);
    applyAppearance();
    persist();
  });
  document.addEventListener("focusout", (e) => {
    if (
      e.target.dataset.inlineSave === "partner-name" &&
      !e.target.value.trim()
    ) {
      e.target.value = partner().name;
      (e.target.closest(".anchored-body") || app).querySelector("#basic-status").textContent = "已保留原来的名字";
    }
  });
  function refreshServerInputs(sid) {
    const server = state.servers.find((s) => s.id === sid),
      allowed = partner().servers[sid]?.on;
    document
      .querySelectorAll(`[data-tool-server="${sid}"]`)
      .forEach((input) => (input.disabled = !allowed || !server.enabled));
  }
  document.addEventListener("change", (e) => {
    const input = e.target;
    if (!input.matches(".form input[type=checkbox]")) return;
    if (live) {
      void live.switchChanged(input);
      return;
    }
    const form = input.closest("form"),
      type = form.dataset.form,
      p = state.partners.find((p) => p.id === form.dataset.pid) || partner();
    let old, apply;
    if (type === "memory") {
      old = p.memory;
      apply = (value) => (p.memory = value);
    } else if (type === "appearance") {
      old = state.sparkEnabled !== false;
      apply = (value) => {
        state.sparkEnabled = value;
        applyAppearance();
      };
    } else if (type === "tools") {
      const sid = input.dataset.serverSwitch || input.dataset.toolServer;
      if (sid) {
        p.servers[sid] ??= { on: false, read: false, write: false };
        const field = input.dataset.serverSwitch
          ? "on"
          : input.name.slice(sid.length + 1);
        old = p.servers[sid][field];
        apply = (value) => {
          p.servers[sid][field] = value;
          refreshServerInputs(sid);
        };
      } else {
        old = p.tools[input.name];
        apply = (value) => (p.tools[input.name] = value);
      }
    } else if (type === "local-tools") {
      const group = input.dataset.localGroup || input.dataset.localTool;
      if (input.dataset.localGroup) {
        p.localGroups ??= {};
        p.localGroups[group] ??= { ...localGrant(p, group) };
        old = p.localGroups[group].on;
        apply = (value) => (p.localGroups[group].on = value);
      } else {
        old = !!p.tools[input.name];
        apply = (value) => (p.tools[input.name] = value);
      }
    } else if (type === "provider" || type === "server") {
      const item =
        type === "provider"
          ? state.providers.find((r) => r.id === route.rid)
          : state.servers.find((r) => r.id === route.sid);
      old = item.enabled;
      apply = (value) => (item.enabled = value);
      if (
        old &&
        !input.checked &&
        !confirm(
          type === "provider"
            ? "全局停用这个示例连接？使用它的伙伴会受影响。"
            : "全局停用这个示例 MCP？所有相关伙伴都会受影响。",
        )
      ) {
        input.checked = old;
        window.YanlanPencilSwitch.sync(input);
        return;
      }
    }
    if (!apply) return;
    apply(input.checked);
    const saved = persist();
    if (!saved) {
      apply(old);
      input.checked = old;
    }
    window.YanlanPencilSwitch.sync(input);
    const status =
      input.closest(".pencil-switch")?.querySelector(".switch-save-status") ||
      form.querySelector(".inline-status");
    if (status) status.textContent = saved ? "已保存" : "未保存";
  });
  document.addEventListener("dblclick", (e) => {
    const id = e.target.dataset.editMemory;
    if (id) memoryCard(id, true);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.dataset.editMemory)
      memoryCard(e.target.dataset.editMemory, true);
    const radio = e.target.closest?.('[data-composer-pet-control] [role="radio"]');
    if (radio) {
      const group = radio.closest("[data-composer-pet-control]");
      const options = [...group.querySelectorAll('[role="radio"]')];
      const idx = options.indexOf(radio);
      if (idx >= 0 && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
        e.preventDefault();
        const nextIdx =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? options.length - 1
              : (idx + (["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 1) + options.length) %
                options.length;
        const nextBtn = options[nextIdx];
        nextBtn?.focus();
        selectComposerPet(nextBtn?.dataset.pet, nextBtn);
      }
    }
  });
  // Modal touch navigation must not depend on a compatibility click after pet dragging.
  // Only a stationary touch on the same navigation/close button activates; scrolling cancels it.
  let modalTouch = null;
  const activatedTouches = new WeakSet();
  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    const button = e.target.closest(
      '#sheet button[data-action="nav"],#sheet button[data-close]',
    );
    modalTouch = button
      ? {
          button,
          pointer: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          moved: false,
        }
      : null;
  });
  document.addEventListener("pointermove", (e) => {
    if (
      modalTouch?.pointer === e.pointerId &&
      Math.hypot(e.clientX - modalTouch.x, e.clientY - modalTouch.y) > 8
    )
      modalTouch.moved = true;
  });
  document.addEventListener("pointercancel", () => (modalTouch = null));
  document.addEventListener("pointerup", (e) => {
    if (!modalTouch || modalTouch.pointer !== e.pointerId) return;
    const press = modalTouch;
    modalTouch = null;
    if (press.moved || !press.button.contains(e.target)) return;
    activatedTouches.add(press.button);
    press.button.click();
    setTimeout(() => activatedTouches.delete(press.button), 500);
  });
  document.addEventListener(
    "click",
    (e) => {
      const button = e.target.closest("button");
      if (
        e.isTrusted &&
        e.detail !== 0 &&
        button &&
        activatedTouches.has(button)
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
  document.addEventListener("click", async (e) => {
    const copy = e.target.closest("[data-copy-code]");
    if (copy) {
      const code = copy.closest(".code-block")?.querySelector("code");
      try {
        await navigator.clipboard.writeText(code?.textContent || "");
        copy.textContent = "已复制";
        setTimeout(() => {
          if (copy.isConnected) copy.textContent = "复制";
        }, 1200);
      } catch {
        notice("复制失败，请长按选择代码。");
      }
      return;
    }
    const b = e.target.closest("[data-action]");
    if (!b || b.disabled) return;
    const a = b.dataset.action,
      id = b.dataset.id;
    if (["send", "spark"].includes(a)) return;
    if (a === "choose-composer-pet") return selectComposerPet(b.dataset.pet, b);
    if (live && live.action(a, id, b)) return;
    if (a === "reading-settings") return go("reading-settings");
    if(a==='reading-invitation')return go('reading-reader',{bid:b.dataset.book,rid:b.dataset.room,showDiscussion:true});
    if (a === "menu") return nav();
    if (a === "back" && window.YanlanReading?.back()) return;
    if (a === "back") return back();
    if (a === "nav") {
      await closeSheet();
      return go(id);
    }
    if (a === "sessions") {
      filterPartner = "";
      return go("sessions");
    }
    if (a === "clear-filter") {
      filterPartner = "";
      return render();
    }
    if (a === "open-chat") {
      await closeSheet();
      return go("chat", { cid: id });
    }
    if (a === "partner") return go("partner", { pid: id || partner().id });
    if (
      [
        "basic",
        "local-tools",
        "skills",
        "partner-skills",
        "rotation-tasks","rotation-detail","rotation-runs","memory-lake","wakeups","wakeup-detail","wakeup-history","wakeup-run",
        "prompt",
        "memory",
        "tools",
        "model",
        "providers",
        "servers",
        "appearance",
        "account",
        "gallery",
        "storage",
        "info",
        "settings",
        "native-permissions",
        "function-models",
        "partners",
        "home",
      ].includes(a)
    )
      return go(a);
    if (a === "picker") {
      const expanded = b.getAttribute("aria-expanded") !== "true";
      (b.closest(".anchored-body") || app).querySelectorAll(".picker-trigger").forEach((trigger) => {
        const open = trigger === b && expanded;
        trigger.setAttribute("aria-expanded", String(open));
        const panel = document.getElementById(
          trigger.getAttribute("aria-controls"),
        );
        panel.classList.toggle("open", open);
        panel.inert = !open;
        panel.setAttribute("aria-hidden", String(!open));
      });
      return;
    }
    if (a === "choose-provider" || a === "choose-model") {
      const p = partner(),
        old = {
          connection: p.connection,
          connectionId: p.connectionId,
          model: p.model,
          modelId: p.modelId,
        };
      if (a === "choose-provider") {
        const r = state.providers.find((r) => r.id === id && r.enabled);
        if (!r) return;
        p.connectionId = r.id;
        p.connection = r.name;
        const m =
          modelsFor(r).find((m) => m.name === r.model) || modelsFor(r)[0];
        p.model = m?.name || "";
        p.modelId = m?.id || "";
      } else {
        const r = providerFor(p),
          m = modelsFor(r).find((m) => m.id === id);
        if (!m || !r.enabled) return;
        p.model = m.name;
        p.modelId = m.id;
      }
      if (!persist()) Object.assign(p, old);
      render();
      app
        .querySelector(
          `[data-action=picker][data-id="${a === "choose-provider" ? "provider" : "model"}"]`,
        )
        ?.focus({ preventScroll: true });
      return;
    }
    if (a === "choose-avatar") return chooseAvatar(b.dataset.target);
    if (a === "profile-avatar") return chooseAvatar("profile");
    if (a === "pick-avatar") return selectAvatar(id);
    if (a === "profile-name")
      return showSheet(
        "怎么称呼你？",
        `<form class="form" data-form="profile-name"><label>我的名字<span class="sketch-field"><input name="nickname" maxlength="40" value="${esc(state.profile.name)}" required></span></label><button class="primary">保存名字</button></form>`,
        "name-card",
      );
    if (a === "partner-mcp-card") return toolCard(id);
    if (a === "local-tool-card") return toolCard(id, true);
    if (a === "local-rotation") return go("rotation-detail", {pid:route.pid});
    if (a === "provider") return go("provider", { rid: id });
    if (a === "server") return go("server", { sid: id });
    if (a === "recent" || a === "archived") {
      archive = a === "archived";
      return render();
    }
    if (a === "new-chat") return newChat();
    if (a === "start-chat") {
      const cid = "c" + Date.now();
      state.conversations.unshift({
        id: cid,
        partner: id,
        title: "新的一页",
        archived: false,
        messages: [],
      });
      persist();
      await closeSheet();
      return go("chat", { cid, pid: id });
    }
    if (a === "partner-chat") {
      const c = state.conversations.find(
        (c) => c.partner === partner().id && !c.archived,
      );
      if (c) return go("chat", { cid: c.id });
      return newChat();
    }
    if (a === "partner-history") {
      await closeSheet();
      go("history");
      return;
    }
    if (a === "identity") return identity();
    if (a === "create-partner") return identity(true);
    if (a === "stop") {
      if (generation) {
        clearInterval(generation.timer);
        generation = null;
        persist();
        render();
        notice("示例生成已停止。");
      }
      return;
    }
    if (a === "thought") {
      const article = b.closest("article"),
        shell = article.querySelector(".thought-shell"),
        opening = b.getAttribute("aria-expanded") !== "true";
      b.setAttribute("aria-expanded", String(opening));
      if (opening) {
        expandedThoughts.add(article.dataset.message);
      } else expandedThoughts.delete(article.dataset.message);
      animateThought(shell, opening);
      return;
    }
    if (a === "attach") {
      showSheet(
        "添加附件",
        row("一张窗边的照片", "预置文件名，不读取你的文件", "demo-file"),
      );
      return;
    }
    if (a === "demo-file") {
      attachment = "窗边.jpg";
      await closeSheet();
      render();
      return;
    }
    if (a === "remove-file") {
      attachment = "";
      return render();
    }
    if (a === "zone") {
      if (dirty && !confirm("离开未保存的记忆开关？")) return;
      dirty = false;
      zone = id;
      return render();
    }
    if (a === "owner") {
      owner = id;
      return render();
    }
    if (a === "memory-card") return memoryCard(id);
    if (a === "edit-memory") return memoryCard(id, true);
    if (a === "policy") {
      const m = state.memories.find((m) => m.id === id),
        next = { MANUAL: "RECALL", RECALL: "ALWAYS", ALWAYS: "MANUAL" }[
          m.policy
        ];
      if (next === "RECALL" && !m.keywords) {
        memoryCard(id, true);
        notice("RECALL 需要关键词，请填写并保存后再切换。");
        return;
      }
      m.policy = next;
      persist();
      return memoryCard(id);
    }
    if (a === "delete-memory") {
      const m = state.memories.find((m) => m.id === id);
      if (!confirm(m.fixed ? "清空这条示例资料？" : "删除这条示例记忆？"))
        return;
      if (m.fixed) m.text = "";
      else state.memories = state.memories.filter((m) => m.id !== id);
      persist();
      await closeSheet();
      return render();
    }
    if (a === "new-memory") {
      if (zone === "sea")
        return showSheet(
          "新人物",
          `<form class="form" data-form="person-new">${input("名字", "name")}${input("资料", "text")}<button class="primary">保存人物</button></form>`,
        );
      return showSheet(
        "留下一条记忆",
        `<form class="form" data-form="memory-new">${input("标题", "title")}<label>分类<select name="kind">${(zone === "stars" ? ["约定", "具体亲密记录"] : ["日常", "AI 观点", "猫猫观点"]).map((k) => `<option>${k}</option>`).join("")}</select></label><label>记忆内容<textarea name="text"></textarea></label>${input("召回关键词", "keywords")}<button class="primary">保存记忆</button></form>`,
      );
    }
    if (a === "person" || a === "person-events")
      return personCard(id, a === "person" ? "profile" : "events");
    if (a === "person-edit") {
      const u = state.people.find((u) => u.id === id);
      return showSheet(
        b.dataset.tab === "profile" ? "编辑人物" : "追加事件",
        `<form class="form" data-form="person-edit" data-id="${id}" data-tab="${b.dataset.tab}"><label>内容<textarea name="text">${b.dataset.tab === "profile" ? esc(u.text) : ""}</textarea></label><button class="primary">保存</button></form>`,
      );
    }
    if (a === "new-provider" || a === "new-server")
      return showSheet(
        a === "new-provider" ? "添加模型连接" : "添加 MCP 连接",
        `<form class="form" data-form="${a}">${input("名称", "name")}${input("示例 URL", "url", "https://example.com/" + (a === "new-provider" ? "v1" : "mcp"), "url")}${a === "new-provider" ? input("手动模型名称", "model", "示例模型") : ""}<p class="fineprint">仅保存原型展示字段，不创建真实连接。</p><button class="primary">添加示例连接</button></form>`,
      );
    if (a === "add-header") {
      const d = document.createElement("div");
      d.className = "header-pair";
      d.innerHTML =
        input("Header Name", "header-name") +
        input("Header Value（不保存）", "header-value", "", "password") +
        '<button type="button" class="quiet danger" data-action="remove-header">移除此行</button>';
      document.getElementById("headers").append(d);
      return;
    }
    if (a === "remove-header") return b.closest(".header-pair").remove();
    if (a === "demo-test") return notice("未验证：原型不发起连接测试。");
    if (a === "explain-account")
      return notice("此原型未接入真实账号，不修改正式配置。");
    if (a === "conversation-actions") {
      if (id) (window.YanlanTheme?.inline.route() ?? route).cid = id;
      return showSheet(
        "这一页聊天",
        row("重命名", "仅修改当前示例会话", "rename") +
          row(conv().archived ? "取消归档" : "归档", "保留聊天", "archive") +
          (live && conv().archived ? row("删除聊天", "不可恢复；删除此会话及消息", "delete-conversation") : ""),
      );
    }
    if (a === "rename")
      return showSheet(
        "会话名称",
        `<form class="form" data-form="rename">${input("名称", "title", conv().title)}<button class="primary">保存名称</button></form>`,
      );
    if (a === "archive") {
      conv().archived = !conv().archived;
      persist();
      await closeSheet();
      go("sessions");
      return;
    }
    if (
      a === "reset" &&
      confirm("只重置当前浏览器的原型示例数据？正式数据不受影响。")
    ) {
      if (generation) clearInterval(generation.timer);
      generation = null;
      state = structuredClone(seed);
      state.profile = { name: "猫猫", avatar: "cat" };
      state.avatars = [
        { id: "cat", label: "小猫", glyph: "猫" },
        { id: "moon", label: "月亮", glyph: "☾" },
        { id: "flower", label: "小花", glyph: "✿" },
      ];
      persist();
      dirty = false;
      route = { page: "chat", cid: "c1", pid: "p1" };
      render();
    }
  });
  document.addEventListener("submit", async (e) => {
    const f = e.target;
    if (!f.dataset.form) return;
    e.preventDefault();
    if (live) {
      void live.submit(f);
      return;
    }
    const fd = new FormData(f),
      get = (n) => String(fd.get(n) || "").replace(/\r\n?/g, "\n").trim(),
      p = partner(),
      type = f.dataset.form;
    if (type === "basic") {
      f.querySelector("input").blur();
      return;
    }
    if (type === "profile-name") {
      const name = get("nickname");
      if (!name) return notice("名字不能为空。");
      const old = state.profile.name;
      state.profile.name = name;
      if (!persist()) {
        state.profile.name = old;
        return;
      }
      await closeSheet();
      render();
      return;
    }
    if (type === "send") return startGeneration(get("message"));
    if (type === "prompt") p.prompt = get("prompt");
    if (type === "model") {
      p.about = get("about");
      p.temperature = Number(get("temperature"));
    }
    if (["memory", "tools", "local-tools", "appearance"].includes(type)) return;
    if (type === "identity") {
      if (!get("name")) return notice("先给伙伴一个名字吧。");
      if (f.dataset.create === "true") {
        const n = structuredClone(seed.partners[1]);
        Object.assign(n, {
          id: "p" + Date.now(),
          name: get("name"),
          emoji: get("emoji") || "✧",
          about: get("about"),
        });
        state.partners.push(n);
        persist();
        await closeSheet();
        go("partner", { pid: n.id });
        return;
      }
      Object.assign(p, {
        name: get("name"),
        emoji: get("emoji"),
        about: get("about"),
      });
      persist();
      await closeSheet();
      render();
      return;
    }
    if (type === "provider") {
      const r = state.providers.find((r) => r.id === route.rid);
      if (
        r.enabled &&
        !fd.has("enabled") &&
        !confirm("全局停用这个示例连接？使用它的伙伴会受影响。")
      )
        return;
      Object.assign(r, {
        name: get("name"),
        url: get("url"),
        model: get("model") || r.model,
        enabled: fd.has("enabled"),
      });
    }
    if (type === "server") {
      const s = state.servers.find((s) => s.id === route.sid);
      if (
        s.enabled &&
        !fd.has("enabled") &&
        !confirm("全局停用这个示例 MCP？所有相关伙伴都会受影响。")
      )
        return;
      Object.assign(s, {
        name: get("name"),
        url: get("url"),
        enabled: fd.has("enabled"),
      });
    }
    if (type === "new-provider" || type === "new-server") {
      if (!get("name")) return notice("请填写名称。");
      const id = "r" + Date.now();
      if (type === "new-provider")
        state.providers.push({
          id,
          name: get("name"),
          url: get("url"),
          model: get("model"),
          kind: "OpenAI 兼容",
          enabled: true,
        });
      else
        state.servers.push({
          id,
          name: get("name"),
          url: get("url"),
          enabled: true,
        });
      persist();
      await closeSheet();
      if (route.page !== (type === "new-provider" ? "providers" : "servers"))
        go(type === "new-provider" ? "providers" : "servers");
      else render();
      return;
    }
    if (type === "memory-edit") {
      const m = state.memories.find((m) => m.id === f.dataset.id);
      if (m.kind?.includes("观点") && !get("reason"))
        return notice("观点修改请填写修订原因。");
      Object.assign(m, {
        title: get("title"),
        text: get("text"),
        keywords: get("keywords"),
        revision: get("reason"),
      });
      persist();
      return memoryCard(m.id);
    }
    if (type === "memory-new") {
      if (!get("title") || !get("text")) return notice("请填写标题和内容。");
      state.memories.push({
        id: "m" + Date.now(),
        partner: p.id,
        section: zone,
        title: get("title"),
        text: get("text"),
        kind: get("kind"),
        purple: get("kind") === "具体亲密记录",
        policy: "MANUAL",
        keywords: get("keywords"),
      });
      persist();
      await closeSheet();
      render();
      return;
    }
    if (type === "person-new") {
      if (!get("name")) return notice("请填写名字。");
      state.people.push({
        id: "u" + Date.now(),
        partner: p.id,
        owner,
        name: get("name"),
        text: get("text"),
        events: [],
      });
      persist();
      await closeSheet();
      render();
      return;
    }
    if (type === "person-edit") {
      const u = state.people.find((u) => u.id === f.dataset.id);
      if (f.dataset.tab === "profile") u.text = get("text");
      else if (get("text")) u.events.push(get("text"));
      persist();
      return personCard(u.id, f.dataset.tab);
    }
    if (type === "rename") {
      conv().title = get("title") || "新的一页";
      persist();
      await closeSheet();
      render();
      return;
    }
    saved(f);
  });
  window.addEventListener("beforeunload", () => {
    if (generation) {
      const c = state.conversations.find((c) => c.id === generation.cid);
      if (c?.messages.at(-1)?.text === "") c.messages.pop();
    }
    persist();
  });
  if (live)
    live.attach({
      state,
      applyAppearance,
      route: () => window.YanlanTheme?.inline.route() ?? route,
      go,
      back,
      render,
      notice,
      showSheet,
      closeSheet,
      dirty: () => dirty,
      clearDirty: () => {
        dirty = false;
      },
      animatePanel:animateThought,
      setGeneration: (value) => {
        generation = value;
        syncGenerationMarker();
        const c = conv();
        const btn = typeof document !== "undefined" ? document.querySelector(".composer button.send") : null;
        if (btn && c) {
          const active = generation?.cid === c.id;
          btn.setAttribute("aria-label", active ? "停止生成" : "发送消息");
          btn.dataset.action = active ? "stop" : "send";
          btn.type = active ? "button" : "submit";
          btn.textContent = active ? "×" : "↗";
          if (!active) window.YanlanCall?.syncComposerButton?.();
        }
      },
      reconcileChat(cid, previous) {
        const list = document.getElementById("messages");
        if (route.page !== "chat" || route.cid !== cid || list?.dataset.cid !== cid) return;
        const c = conv(), existing = new Map();
        for (const article of list.querySelectorAll("article[data-message]:not([data-waiting])"))
          existing.set(article.dataset.message, article);
        const prior = new Map(previous.map(m => [m.id, m]));
        const keep = new Set(c.messages.map(m => m.id));
        const follow = chatFollow, top = list.scrollTop;
        const remove = article => {
          if (article.previousElementSibling?.matches(".wakeup-trigger")) article.previousElementSibling.remove();
          article.querySelector(".thought")?._thoughtObserver?.disconnect();
          article.remove();
        };
        for (const [id, article] of existing) if (!keep.has(id)) remove(article);
        let after = list.querySelector("[data-waiting], [data-artifact-recovery]");
        for (let i = c.messages.length - 1; i >= 0; i--) {
          const m = c.messages[i];
          let article = existing.get(m.id);
          if (!article || JSON.stringify(prior.get(m.id)) !== JSON.stringify(m) ||
              ((m.wakeup || isCallMessage(m)) && Number(article.dataset.index) !== i)) {
            if (article) remove(article);
            if (after) after.insertAdjacentHTML("beforebegin", message(m,i));
            else list.insertAdjacentHTML("beforeend", message(m,i));
            article = after ? after.previousElementSibling : list.lastElementChild;
            hydrateArticle(article,m);
            live.decorateChat(cid,m.id);
            window.YanlanRecallPanels?.refreshArticles([article]);
          }
          article.dataset.index = String(i);
          const label = article.previousElementSibling?.matches(".wakeup-trigger") ? article.previousElementSibling : null;
          if (article.nextElementSibling !== after) {
            if (label) list.insertBefore(label,after);
            list.insertBefore(article,after);
          }
          after = label || article;
        }
        const banner = list.querySelector(".load-older-banner");
        if (!c._hasOlder) banner?.remove();
        else if (!banner) list.insertAdjacentHTML("afterbegin", '<div class="load-older-banner"><button type="button" class="load-older-trigger quiet" data-action="load-older">查看更早的消息</button></div>');
        syncGenerationMarker();
        list.scrollTop = follow ? list.scrollHeight : top;
      },
      prependOlder(cid) {
        if (route.page !== "chat" || route.cid !== cid) return;
        const list = document.getElementById("messages");
        if (!list) return;
        const oldScrollHeight = list.scrollHeight;
        const oldScrollTop = list.scrollTop;
        const c = conv();
        const olderBanner = c._hasOlder
          ? `<div class="load-older-banner"><button type="button" class="load-older-trigger quiet" data-action="load-older" ${c._loadingOlder ? "disabled" : ""}>${c._loadingOlder ? "正在翻到更早…" : "查看更早的消息"}</button></div>`
          : "";
        const firstExistingArticle = typeof list.insertAdjacentHTML === "function" ? list.querySelector?.("article.message") : null;
        if (firstExistingArticle && typeof firstExistingArticle.insertAdjacentHTML === "function") {
          const existingById = new Map();
          for (const a of list.querySelectorAll("article.message")) {
            if (a.dataset.message) existingById.set(a.dataset.message, a);
          }
          const oldBanner = list.querySelector(".load-older-banner");
          if (c._hasOlder) {
            if (oldBanner) oldBanner.outerHTML = olderBanner;
            else list.insertAdjacentHTML("afterbegin", olderBanner);
          } else {
            oldBanner?.remove();
          }
          const newMessages = c.messages.filter((m) => m.id && !existingById.has(m.id));
          if (newMessages.length > 0) {
            firstExistingArticle.insertAdjacentHTML(
              "beforebegin",
              newMessages.map((m, idx) => message(m, idx)).join(""),
            );
            const updatedArticles = new Map();
            for (const a of list.querySelectorAll("article.message")) {
              if (a.dataset.message) updatedArticles.set(a.dataset.message, a);
            }
            for (const m of newMessages) {
              const art = updatedArticles.get(m.id);
              if (art) hydrateArticle(art, m);
            }
          }
          syncGenerationMarker();
          live?.decorateChat?.(cid);
        } else {
          thoughtObservers.splice(0).forEach((observer) => observer.disconnect());
          list.innerHTML = olderBanner + c.messages.map(message).join("");
          hydrateChat();
          syncGenerationMarker();
          live?.decorateChat?.(cid);
        }
        const newScrollHeight = list.scrollHeight;
        list.scrollTop = oldScrollTop + (newScrollHeight - oldScrollHeight);
        chatFollow = false;
      },
      paint(cid, activeMessageId) {
        if (route.page !== "chat" || route.cid !== cid) return;
        const list = document.getElementById("messages");
        if (!list) return;
        const c = conv();
        const waitingOpen =
          list
            .querySelector("[data-waiting] .thought-trigger")
            ?.getAttribute("aria-expanded") === "true";
        if (!window.YanlanRecallPanels?.active && waitingOpen && c.messages.at(-1)?.role === "assistant")
          expandedThoughts.add(c.messages.at(-1).id);
        list.querySelector("[data-waiting]")?.remove();

        if (activeMessageId) {
          const m = c.messages.find((msg) => msg.id === activeMessageId) || c.messages.at(-1);
          if (m) {
            let article = list.querySelector(`article[data-message="${m.id}"]`);
            if (!article) {
              const index = c.messages.indexOf(m);
              list.insertAdjacentHTML("beforeend", message(m, index >= 0 ? index : c.messages.length - 1));
              article = list.lastElementChild;
              hydrateArticle(article, m);
              if (!reduced() && m.text)
                article
                  .querySelector(".message-text")
                  ?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
            }
            syncGenerationMarker();
            if (article) {
              const isStreaming = Boolean(m.streaming || m.pending);
              if (!article.querySelector("[data-last-turn-editor]"))
                syncMessageBody(article, m, isStreaming);
              if (m.role === "user") {
                const meta = article.querySelector(":scope > .user-message-meta");
                if (meta) meta.innerHTML = userMetaHtml(m);
              }
              const thought = article.querySelector(".thought");
              if (thought) {
                const follow = thought._follow !== false;
                renderChatText(thought, m.thought || "", isStreaming);
                if (follow && thought.dataset.panel !== "recall") thought.scrollTop = thought.scrollHeight;
              }
            }
            window.YanlanRecallPanels?.refreshArticles([article, list.querySelector("[data-waiting]")]);
            if (chatFollow) list.scrollTop = list.scrollHeight;
            return;
          }
        }

        const existingArticles = new Map();
        for (const a of list.querySelectorAll("article")) {
          if (a.dataset.message) existingArticles.set(a.dataset.message, a);
        }
        c.messages.forEach((m, index) => {
          const key = m.id || `${c.id}-${index}`;
          let article = existingArticles.get(key);
          if (!article) {
            list.insertAdjacentHTML("beforeend", message(m, index));
            article = list.lastElementChild;
            existingArticles.set(key, article);
            hydrateArticle(article, m);
            if (!reduced() && m.text)
              article
                .querySelector(".message-text")
                ?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
          }
          if (article) {
            const isStreaming = Boolean(m.streaming || m.pending);
            if (!article.querySelector("[data-last-turn-editor]"))
              syncMessageBody(article, m, isStreaming);
            if (m.role === "user") {
              const meta = article.querySelector(":scope > .user-message-meta");
              if (meta) meta.innerHTML = userMetaHtml(m);
            }
            const thought = article.querySelector(".thought");
            if (thought) {
              const follow = thought._follow !== false;
              renderChatText(thought, m.thought || "", isStreaming);
              if (follow && thought.dataset.panel !== "recall") thought.scrollTop = thought.scrollHeight;
            }
          }
        });
        syncGenerationMarker();
        live?.decorateChat?.(cid);
        window.YanlanRecallPanels?.refresh();
        if (chatFollow) list.scrollTop = list.scrollHeight;
      },
    });
  window.YanlanTheme?.attachNavigation((page, signal, options = {}, beforeCommit) => {
    if (page === "sessions") filterPartner = "";
    if (page !== route.page || Object.keys(options).length) return go(page, options, false, signal, beforeCommit);
  }, () => route, back, render);
  window.YanlanTheme?.inline.attach({
    isDirty: () => dirty,
    clean: () => { dirty = false; },
    async mount({ route: next, target, signal }) {
      await live.beforeNavigate(next.page, next, true, signal);
      signal.throwIfAborted();
      const template = document.createElement("template");
      template.innerHTML = viewMarkup(next);
      const main = template.content.querySelector("main");
      if (!main) throw new Error("该栏目尚不可用");
      main.querySelector(".page-intro")?.remove();
      main.className = "physics-business-view";
      target.replaceChildren(main);
      window.YanlanPencilSwitch?.enhance(main);
      await live.rendered(next, main);
    }
  });
  markOpened();
  render();
  if (live) window.YanlanSplash?.ready();
})();
