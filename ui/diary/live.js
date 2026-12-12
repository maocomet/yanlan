/* Real-backend transport for the diary renderer. No demo records or browser-held credentials. */
(() => {
  "use strict";
  const diag = window.YanlanDiagnostics;
  const enc = encodeURIComponent;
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
  const state = {
    version: 1,
    last: "",
    partners: [],
    conversations: [],
    providers: [],
    servers: [],
    avatars: [],
    memories: [],
    people: [],
    drafts: {},
    profile: { name: "猫猫" },
    reduced: false,
    composerPet: "codex",
  };
  const localCatalog = [];
  let localLoadTicket = 0;
  let ui,
    authenticated = false,
    refreshPromise = null,
    preferences = null,
    serial = Promise.resolve(),
    preferenceSerial = Promise.resolve(),
    nameTimer,
    nameTask = null,
    attempts = new Map();
  let sessionEpoch = 0,
    remembered = "";
  const flows = new Map(),
    uploads = new Map();
  const pendingKey = "yanlan.diary.live.pending.v1";
  function saveAttempt() {
    // Tab-scoped, cleared on logout. Keep idempotency keys before any write.
    // If storage is unavailable, refuse the write rather than lose retry identity.
    const pending={version:2,attempts:[...attempts.values()]};
    if (window.YanlanNative) {const saved=window.YanlanNative.pending(attempts.size?pending:null);saved.catch(report);return saved;}
    if(attempts.size)sessionStorage.setItem(pendingKey,JSON.stringify(pending));
    else sessionStorage.removeItem(pendingKey);
  }
  function restoreAttempts(saved) {
    const list=saved?.version===2&&Array.isArray(saved.attempts)?saved.attempts:[saved];
    for(const item of list)if(item&&typeof item.cid==='string'&&typeof item.messageKey==='string'&&typeof item.generationKey==='string'&&Array.isArray(item.attachment_ids))attempts.set(item.cid,item);
  }
  const terminal = new Set(["completed", "aborted", "failed", "cancelled"]);
  const knownErrors = {
    validation_error: "输入未通过后端校验",
    version_conflict: "设置已被其他页面更新，请重新读取",
    forbidden: "当前操作没有权限",
    invalid_state: "当前配置或会话状态不允许此操作",
    provider_unconfigured: "请先完成连接与模型配置",
    generation_in_progress: "这个会话已有回复正在生成，请先恢复它",
    rate_limit: "操作太频繁，请稍后再试",
    provider_overloaded: "模型服务或 Worker 当前容量已满，请稍后再试；不是其他聊天未完成",
    session_invalid: "请重新登录",
    authentication_error: "账号或密码不正确",
  };
  function report(e) {
    ui?.notice(e.message || "操作未完成，请重试");
  }
  let usageTracker, lastTurnUI, cachedFunctionModels = null;
  async function pMap(items, fn, concurrency = 2) {
    const results = [];
    const executing = new Set();
    for (const item of items) {
      const p = Promise.resolve().then(() => fn(item));
      results.push(p);
      executing.add(p);
      const clean = () => executing.delete(p);
      p.then(clean, clean);
      if (executing.size >= concurrency) {
        await Promise.race(executing);
      }
    }
    return Promise.all(results);
  }
  const turns = new Map();
  const pendingApprovals = new Map();
  const surfacedApprovalIds = new Set();
  function clearMcpApprovals() {
    pendingApprovals.clear();
    surfacedApprovalIds.clear();
    if (typeof document !== "undefined") {
      document.querySelectorAll(".mcp-approval-banner").forEach((n) => n.remove());
    }
  }
  function serverSheetHost() {
    return {
      api,
      ui,
      servers: state.servers,
      onServersChanged() {
        if (ui.route().page === "servers") ui.render();
      },
    };
  }
  function renderMcpApprovalBanner(cid) {
    if (typeof document === "undefined" || !cid) return;
    if (ui.route().page !== "chat" || ui.route().cid !== cid) return;
    document.querySelectorAll(".mcp-approval-banner").forEach((n) => n.remove());
    const f = flows.get(cid);
    const ap = [...pendingApprovals.values()].find(
      (a) => a.conversation_id === cid || (f?.id && a.generation_id === f.id),
    );
    if (!ap) return;
    const convEl = document.querySelector(".conversation");
    const composer = convEl?.querySelector(".composer");
    if (!convEl || !composer) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mcp-approval-banner";
    btn.dataset.action = "reopen-mcp-approval";
    btn.dataset.id = ap.approval_id;
    btn.textContent = `待确认 MCP 操作：${ap.server_title || "MCP"} · ${ap.tool_name || "工具"}（点击继续确认）`;
    convEl.insertBefore(btn, composer);
  }
  function showMcpApprovalSheet(ap, cid) {
    if (!ap?.approval_id) return;
    const entry = { ...ap, conversation_id: cid || ap.conversation_id || ui.route().cid };
    pendingApprovals.set(ap.approval_id, entry);
    surfacedApprovalIds.add(ap.approval_id);
    const opts = Array.isArray(ap.options) ? ap.options : [];
    const allowOnce = opts.find((o) => o.kind === "allow_once") || opts.find((o) => o.value === "ALLOW_ONCE");
    const persistent = opts.filter((o) => o.kind === "persistent");
    const safeMsg = esc(ap.message || ap.question || "MCP 工具需要你的确认后才能继续。").replace(/\n/g, "<br>");
    const moreHtml = persistent.length
      ? `<details class="mcp-approval-more"><summary>更多选项（持久化授权）</summary><p class="fineprint">持久化授权将在后续调用中记住选择，请谨慎使用。</p><div class="mcp-approval-more-list">${persistent
          .map(
            (o) =>
              `<button type="button" class="quiet" data-action="live-approve-mcp" data-id="${esc(ap.approval_id)}" data-mcp-action="accept" data-choice="${esc(o.value)}">${esc(o.label)}</button>`,
          )
          .join("")}</div></details>`
      : "";
    const html = `
      <div class="mcp-approval-card" data-mcp-approval-id="${esc(ap.approval_id)}">
        <div class="mcp-approval-meta"><span class="mcp-approval-server">${esc(ap.server_title || "MCP 连接")}</span><code class="mcp-approval-tool">${esc(ap.tool_name || "")}</code></div>
        <div class="mcp-approval-message">${safeMsg}</div>
        <p class="inline-status mcp-approval-status" role="status"></p>
        <div class="mcp-approval-actions">
          ${allowOnce ? `<button type="button" class="mcp-approval-allow" data-action="live-approve-mcp" data-id="${esc(ap.approval_id)}" data-mcp-action="accept" data-choice="${esc(allowOnce.value)}">${esc(allowOnce.label || "允许一次")}</button>` : ""}
          <button type="button" class="quiet" data-action="live-approve-mcp" data-id="${esc(ap.approval_id)}" data-mcp-action="decline">拒绝</button>
          <button type="button" class="quiet" data-action="live-approve-mcp" data-id="${esc(ap.approval_id)}" data-mcp-action="cancel">取消</button>
        </div>
        ${moreHtml}
      </div>`;
    ui.showSheet("MCP 操作确认", html, "mcp-approval");
    renderMcpApprovalBanner(entry.conversation_id);
  }
  async function recoverPendingApprovals(cid, generationId) {
    if (!authenticated || !cid || !generationId) return;
    try {
      const res = await api("/tool-approvals?generation_id=" + enc(generationId));
      if (!authenticated) return;
      for (const ap of res.approvals || []) {
        if (ap.kind !== "mcp_elicitation") continue;
        pendingApprovals.set(ap.approval_id, { ...ap, conversation_id: cid });
        if (!surfacedApprovalIds.has(ap.approval_id) && ui.route().page === "chat" && ui.route().cid === cid) {
          showMcpApprovalSheet(ap, cid);
        } else {
          renderMcpApprovalBanner(cid);
        }
      }
    } catch {
      // Transient recovery failure is harmless; next SSE or manual retry picks up.
    }
  }
  function privateClear() {
    clearMcpApprovals();
    window.YanlanDiaryResources?.clearPrivateState?.({ keepDraft: false });
    cachedFunctionModels = null;
    pendingStreamPaints.clear();
    if (streamPaintRaf) cancelAnimationFrame(streamPaintRaf);
    streamPaintRaf = null;
    window.YanlanNewMessages?.reset();
    window.YanlanStatus?.set("offline");
    usageTracker?.stop();
    lastTurnUI?.clear();
    window.YanlanRecallPanels?.clearPrivateState();
    turns.clear();
    authenticated = false;
    window.YanlanReading?.clearPrivateState();
    window.YanlanVoice?.clear();
    window.YanlanVoiceInput?.clear();
    window.YanlanStickers?.clear();
    window.YanlanComposerPet?.leave?.();
    window.YanlanHtmlArtifact?.clearPrivateState();
    sessionEpoch++;
    listCheckedAt = 0;
    preferences = null;
    remembered = "";
    sessionStorage.removeItem("yanlan.diary.live.drafts.v1");
    for (const f of flows.values()) f.controller?.abort();
    flows.clear();
    uploads.clear();
    attempts.clear();
    sessionStorage.removeItem(pendingKey);
    nameTask = null;
    clearTimeout(nameTimer);
    window.YanlanV03?.clearPrivateState();
    window.YanlanReading?.close();
    window.YanlanMemoryScene?.clearPrivateState();
    window.YanlanMemoryChecks?.clearPrivateState();
    for (const key of [
      "partners",
      "conversations",
      "providers",
      "servers",
      "avatars",
      "memories",
      "people",
    ])
      state[key].length = 0;
    state.drafts = {};
    state.profile = { name: "猫猫" };
    state.composerPet = "codex";
    document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  }
  async function request(path, options = {}, retry = true, observationTrace) {
    const requestEpoch = sessionEpoch;
    if (!path.startsWith("/") || path.startsWith("//"))
      throw new Error("接口路径无效");
    const headers = new Headers(options.headers || {});
    headers.set("Accept", "application/json");
    let body = options.body;
    if (body !== undefined && !(body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(body);
    }
    const method = (options.method || "GET").toUpperCase();
    const reading = method === "GET" || method === "HEAD";
    const signal = options.signal || AbortSignal.timeout(
      reading || path === "/auth/login" || path === "/auth/refresh" ? 20000 : 30000,
    );
    const observation = diag?.begin(path, method, { retry: retry ? 0 : 1, trace: observationTrace });
    let response, data;
    try {
      response = await fetch("/api/v1" + path, {
        ...options,
        signal,
        body,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
      });
      // A body interrupted after HTTP headers is a failed request too. Never
      // turn it into an empty object and mistakenly report a successful save.
      const text = response.status === 204 ? "" : await response.text();
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        if (response.ok) {
          const error = new Error("服务器返回了无法识别的内容，请重新打开页面；保存结果需要核对");
          error.code = "invalid_api_response";
          throw error;
        }
        data = {};
      }
    } catch (cause) {
      if (cause.code === "NATIVE_UPLOAD_LOCAL" || cause.code === "LOCAL_LOCKED") {
        diag?.end(observation, { failed: true, code: cause.code, source: "frontend" });
        throw cause;
      }
      if (cause.name === "AbortError" && options.signal?.aborted) {
        diag?.end(observation, { failed:true, cancelled:true, source:"frontend" });
        throw cause;
      }
      window.YanlanStatus?.set("offline");
      if (cause.code === "invalid_api_response") { diag?.end(observation, { failed: true, status: response?.status, code: cause.code });throw cause; }
      const timedOut = cause.name === "TimeoutError" || signal.reason?.name === "TimeoutError";
      const error = new Error(reading
        ? timedOut ? "读取超时，服务器未及时响应；请重试打开" : "读取时网络连接中断，请重试打开"
        : timedOut ? "提交超时，保存结果尚未确认；请先核对，不要重复提交" : "提交时网络连接中断，保存结果尚未确认；请先核对，不要重复提交");
      diag?.end(observation, { failed: true, timeout: timedOut, cancelled: cause.name === "AbortError" && options.signal?.aborted, code: timedOut ? "network_timeout" : "network_interrupted", source:"frontend" });
      error.code = timedOut ? "network_timeout" : "network_interrupted";
      error.outcomeUnknown = !reading;
      throw error;
    }
    diag?.end(observation, { status: response.status, requestId: data?.error?.request_id || response.headers.get("x-request-id"), code: data?.error?.code, diagnostic:data?.error?.diagnostic, databaseCode: data?.error?.technical_details?.code, source:"backend", generationId: data?.generation?.generation_id });
    if (!response.ok && /\/(mcp-servers|agents)\/.+\/(tools|tool-catalog|test)/.test(path)) diag?.event("mcp.failed", { severity: "error", category: "mcp", trace: observation?.trace, status: response.status, code:data?.error?.code, source:"backend", path });
    if (!response.ok && /\/(attachments|avatar-assets)(\/|$)/.test(path)) diag?.event("file.failed", { severity: "error", category: "file", trace: observation?.trace, status: response.status, code:data?.error?.code, source:"backend", path });
    if (response.ok && /^\/mcp-servers\/[^/]+\/(test|tools\/refresh)$/.test(path) &&
        (data.test?.status === "error" || data.test?.status === "failed" || data.refresh?.status === "error"))
      diag?.event("mcp.failed",{category:"mcp",severity:"error",source:"backend",code:"mcp_error",status:response.status,path,requestId:response.headers.get("x-request-id"),trace:observation?.trace});
    if (response.status === 401 && retry && !path.startsWith("/auth/")) {
      refreshPromise ??= request(
        "/auth/refresh",
        { method: "POST", body: {} },
        false,
      )
        .then(
          () => true,
          (error) => {
            // Refresh transport failures and 429/5xx do not prove that the
            // session expired. Keep the current screen, drafts and pending send.
            if (error.status === 401) return false;
            throw error;
          },
        )
        .finally(() => (refreshPromise = null));
      if (await refreshPromise) return request(path, options, false, observation?.trace);
      if (authenticated) {
        privateClear();
        void loginScreen().then(() => location.reload());
      }
      throw new Error("登录已失效，请重新登录");
    }
    if (!response.ok) {
      const error = data.error || {};
      const e = new Error(
        error.user_message ||
          knownErrors[error.code] ||
          `请求未完成（${response.status}）`,
      );
      e.code = error.code;
      e.status = response.status;
      e.requestId = error.request_id;
      throw e;
    }
    if (requestEpoch === sessionEpoch) {
      if (path === "/function-models") cachedFunctionModels = data;
      else if (!reading && /^\/provider-connections(?:\/|$)/.test(path)) cachedFunctionModels = null;
    }
    if(authenticated&&!window.YanlanNative)window.YanlanStatus?.set("connected");
    return data;
  }
  const api = request;
  async function all(path, key) {
    let out = [],
      cursor = null;
    const seen = new Set();
    do {
      const r = await api(
        path +
          (path.includes("?") ? "&" : "?") +
          "limit=100" +
          (cursor ? "&cursor=" + enc(cursor) : ""),
      );
      out.push(...(r[key] || []));
      cursor = r.next_cursor || null;
      if (cursor && seen.has(cursor))
        throw new Error("分页游标重复，请稍后重试");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return out;
  }
  function queue(fn) {
    const epoch = sessionEpoch;
    const task = serial
      .catch(() => {})
      .then(async () => {
        if (epoch !== sessionEpoch) throw new Error("旧会话操作已取消");
        const result = await fn();
        if (epoch !== sessionEpoch) throw new Error("旧会话已结束");
        return result;
      });
    serial = task;
    return task;
  }
  async function savePreferences(patch) {
    const epoch = sessionEpoch;
    // Passive UI preferences must not occupy the queue awaited by navigation.
    const task = preferenceSerial.catch(() => {}).then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (epoch !== sessionEpoch) throw new Error("旧会话操作已取消");
        const current = (await api("/me/preferences")).preferences;
        if (epoch !== sessionEpoch) throw new Error("旧会话操作已取消");
        if (current && (!Number.isSafeInteger(current.version) || current.version < 1))
          throw new Error("设置版本读取失败，请重新连接小屋");
        try {
          const result = await api("/me/preferences", {
            method: "PUT",
            signal: AbortSignal.timeout(20000),
            headers: current ? { "If-Match": `"v${current.version}"` } : {},
            // The API officially accepts a body version as well as If-Match.
            // Preserve CAS even when an intermediary strips conditional headers.
            body: { data: { diary_v1: patch }, merge: true,
              ...(current ? { version: current.version } : {}),
            },
          });
          if (epoch !== sessionEpoch) throw new Error("旧会话操作已取消");
          preferences = result.preferences;
          return preferences;
        } catch (error) {
          // Only a definite version conflict is safe to re-read and merge.
          // Do not automatically replay timeouts or unknown write outcomes.
          if (error.code !== "version_conflict" || attempt === 2) throw error;
        }
      }
    });
    preferenceSerial = task;
    return task;
  }
  function prefs() {
    return preferences?.data?.diary_v1 || {};
  }
  async function loginScreen() {
    document.body.dataset.auth = "login";
    delete document.documentElement.dataset.page;
    const root = document.getElementById("app");
    return new Promise((resolve) => {
      root.innerHTML =
        '<main class="page login-page"><h1>回到小屋</h1><p>登录你的檐岚小屋</p><form class="form" id="live-login"><label>账号<span class="sketch-field"><input name="username" autocomplete="username" required></span></label><label>云端密码<span class="sketch-field"><input type="password" name="password" autocomplete="current-password" required></span></label><button class="primary">登录</button><p role="alert" data-login-error></p></form><p class="fineprint">登录后继续与伙伴的聊天。</p></main>';
      window.YanlanSplash?.ready('请登录小屋');
      root.querySelector("form").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target,
          button = f.querySelector("button");
        if (button.disabled) return;
        button.disabled = true;
        f.querySelector("[data-login-error]").textContent = "";
        try {
          await api(
            "/auth/login",
            {
              method: "POST",
              body: {
                username: f.elements.username.value.trim(),
                password: f.elements.password.value,
              },
            },
            false,
          );
          authenticated = true;
          document.body.dataset.auth = "ready";
          resolve();
        } catch (error) {
          f.querySelector("[data-login-error]").textContent = error.message;
        } finally {
          f.elements.password.value = "";
          button.disabled = false;
        }
      };
    });
  }
  function setProviders(connections, externals, kiroStatus) {
    state.providers = [
      ...(connections.provider_connections || []).map((r) => ({
        id: "p:" + r.id,
        name: r.name,
        kind: r.provider,
        url: r.base_url || "",
        enabled: !!r.enabled,
        models: [],
        _raw: r,
      })),
      ...(externals.external_runtimes || []).map((r) => ({
        id: "e:" + r.id,
        name: r.name,
        kind:
          r.capabilities?.adapter === "claude-code"
            ? "Claude Code"
            : "external",
        url: r.base_url || "",
        enabled: !!r.enabled,
        models: [],
        _raw: r,
      })),
      ...(kiroStatus?.enabled
        ? [
            {
              id: "k:kiro-cli",
              name: "Kiro CLI",
              kind: "kiro-cli",
              url: "",
              enabled: !!kiroStatus.available,
              models: [],
              _raw: { id: "kiro-cli", provider: "kiro-cli", ...kiroStatus },
            },
          ]
        : []),
    ];
  }
  function setServers(servers) {
    state.servers = (servers.mcp_servers || []).map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: !!s.enabled,
      tools: [],
      _raw: s,
    }));
  }
  async function loadResources() {
    const epoch = sessionEpoch;
    const native = Boolean(window.YanlanNative);
    const existing = new Map(state.partners.map(p => [p.id,p]));
    const [agents, connections, externals, servers, avatars, me, pref, functionModels, kiroStatus] =
      await Promise.all([
        all("/agents", "agents"),
        native && api("/provider-connections"),
        native && api("/external-runtimes"),
        native && api("/mcp-servers"),
        all("/avatar-assets", "avatar_assets"),
        api("/me/avatar"),
        api("/me/preferences"),
        native && api("/function-models").catch(() => ({})),
        native && api("/kiro-cli/status").catch(() => null),
      ]);
    if (epoch !== sessionEpoch || !authenticated)
      throw new Error("旧会话读取已取消");
    if (native) cachedFunctionModels = functionModels;
    preferences = pref.preferences;
    state.profile = {
      name: prefs().profile?.name || "猫猫",
      avatar: me.avatar?.avatar_asset_id,
    };
    state.reduced = !!prefs().reduced;
    state.sparkEnabled = prefs().sparkEnabled !== false;
    state.composerPet = prefs().composerPet === "clawd" ? "clawd" : "codex";
    state.fontSize =
      Number.isInteger(prefs().fontSize) &&
      prefs().fontSize >= 1 &&
      prefs().fontSize <= 100
        ? prefs().fontSize
        : 16;
    state.partnerMode = prefs().partnerMode || "single";
    state.homeShortcut = prefs().homeShortcut || "chat";
    state.avatars = avatars.map((a) => ({
      id: a.id,
      label: a.original_name || "头像",
      src: "/api/v1/avatar-assets/" + enc(a.id) + "/content",
    }));
    if (native) { setProviders(connections, externals, kiroStatus); setServers(servers); }
    state.partners = agents
      .filter((a) => a.status === "active")
      .map((a) => ({
        id: a.id,
        emoji: a.name.slice(0, 1),
        about: "",
        prompt: "",
        model: "尚未配置",
        tools: {},
        servers: {},
        ...(!native && existing.get(a.id)), name: a.name, _agent: a,
      }));
    await pMap(
      state.partners,
      async p => {
        if (native) return Promise.all([loadPartner(p.id), loadConversations(p.id)]);
        const [avatar] = await Promise.all([api("/agents/" + enc(p.id) + "/avatar"), loadConversations(p.id)]);
        if (epoch !== sessionEpoch || !authenticated) throw new Error("旧会话读取已取消");
        p.avatar = avatar.avatar?.avatar_asset_id;
      },
      2,
    );
    state.last =
      prefs().last && state.conversations.some((c) => c.id === prefs().last)
        ? prefs().last
        : state.conversations[0]?.id || "";
  }
  async function loadPartner(id, scope = "tools", signal) {
    const epoch = sessionEpoch;
    const p = state.partners.find((p) => p.id === id);
    if (!p) return;
    const base = "/agents/" + enc(id);
    const tools = scope === "tools" || scope === "local-tools";
    const needSettings = tools || scope === "partner" || scope === "memory";
    const read = path => api(path, signal ? {signal} : {});
    const [d, catalog, settings, links, avatar, functionModels] = await Promise.all([
      read(base),
      tools && read(base + "/tool-catalog"),
      needSettings && read(base + "/settings"),
      scope === "tools" ? read(base + "/mcp-links") : {},
      ["partner","basic","tools"].includes(scope) ? read(base + "/avatar") : {avatar:{avatar_asset_id:p.avatar}},
      tools && (cachedFunctionModels || read("/function-models").catch(() => ({}))),
    ]);
    signal?.throwIfAborted();
    if (epoch !== sessionEpoch || !authenticated)
      throw new Error("旧会话读取已取消");
    const r = d.runtime_config,
      provider =
        r &&
        state.providers.find(
          (c) =>
            c.id ===
            (r.runtime_type === "kiro-cli"
              ? "k:kiro-cli"
              : r.provider_connection_id
                ? "p:" + r.provider_connection_id
                : "e:" + r.external_runtime_config_id),
        );
    Object.assign(p, {
      name: d.agent.name,
      emoji: d.profile?.avatar_emoji || d.agent.name.slice(0, 1),
      avatar: avatar.avatar?.avatar_asset_id,
      prompt: d.profile?.system_prompt || "",
      about: d.profile?.about || "",
      temperature: r?.params?.temperature,
      model: r?.model || "尚未配置",
      modelId: r?.model || "",
      connection: provider?.name || "尚未选择",
      connectionId: provider?.id || "",
      _agent: d.agent, _runtime: r, _profile: d.profile,
    });
    if (needSettings) {
      p.memory = settings.settings.memory === "managed";
      p._settings = settings.settings;
    }
    if (!tools) return p;
    Object.assign(p, {
      tools: {},
      servers: {},
      localGroups: {},

      _toolboxReady:functionModels.available===true,
      toolboxModes:Object.fromEntries((catalog.tools||[]).map(t=>[t.name,settings.settings.toolbox?.[t.name]??((t.kind==="mcp"||(t.name.startsWith('reading_')&&!['reading_send_message','reading_finish'].includes(t.name))||t.name.startsWith('artifact_')||t.name==='get_screen_usage')&&functionModels.available===true)])),
      _catalog: catalog.tools || [],
    });
    for (const t of p._catalog)
      p.tools[t.name] = t.name.startsWith("artifact_")?t.effective===true:t.name==="get_screen_usage"?settings.settings.tools[t.name]===true:settings.settings.tools[t.name] !== false;
    for (const s of state.servers) {
      const tools = p._catalog.filter(
        (t) => t.kind === "mcp" && t.server_id === s.id,
      );
      s.tools ??= [];
      const existingToolIds = new Set(s.tools.map((t) => t.id));
      for (const t of tools) {
        if (!existingToolIds.has(t.name)) {
          s.tools.push({
            id: t.name,
            name: t.name,
            available: t.available,
            reason: t.unavailable_reason,
          });
          existingToolIds.add(t.name);
        }
      }
      p.servers[s.id] = {
        on: (links.mcp_links || []).some(
          (l) => l.mcp_server_id === s.id && !!l.enabled,
        ),
      };
      for (const t of tools)
        p.servers[s.id][t.name] = t.name.startsWith("artifact_")?t.effective===true:settings.settings.tools[t.name] !== false;
    }
    const locals = p._catalog.filter(
      (t) => t.kind === "builtin",
    );
    p._locals = locals;
    const groups=[];
    for(const t of locals){
      const key=t.name.startsWith("artifact_")?"artifact":t.name.startsWith("reading_")?"reading":/^(memory_|social_)|^(list_memory_todos|get_memory_todo|apply_memory_todo|resolve_memory_todo)$/.test(t.name)?"memory":['list_avatar_gallery','set_my_avatar'].includes(t.name)?"avatar":t.name==="get_screen_usage"?"device":t.name;
      let group=groups.find(g=>g.id===key);
      if(!group){group={id:key,name:key==='artifact'?'文件创造':key==='reading'?'共读':key==='memory'?'记忆工具':key==='avatar'?'头像工具':key==='device'?'设备工具':t.name,tools:[]};groups.push(group);}
      group.tools.push({id:t.name,name:t.name,available:t.available});
    }
    groups.sort((a,b)=>(a.id==="reading"?1:0)-(b.id==="reading"?1:0));
    p._localCatalog=groups;
    for(const group of groups){group.available=group.tools.some(t=>t.available!==false);p.localGroups[group.id]={on:group.tools.some(t=>t.available!==false&&p.tools[t.id])};}
    if(ui?.route().pid===id)localCatalog.splice(0,localCatalog.length,...groups);
    return p;
  }
  function fileCreationRow(root,pid,view){
    const row=root.querySelector('[data-artifact-grant]');
    if(!row||!view?.data)return;
    const input=row.querySelector('input'),note=row.querySelector('[role="status"]');
    let data=view.data;
    input.onchange=async event=>{event.stopPropagation();const wanted=input.checked;input.disabled=true;
      try{const saved=await api('/agents/'+enc(pid)+'/artifacts',{method:'PUT',body:{enabled:wanted,version:data.version}});data=saved;
        const partner=state.partners.find(p=>p.id===pid);if(partner?._localView)partner._localView.artifact={data:saved};
        if(!root.isConnected||ui.route().pid!==pid)return;
        input.checked=saved.enabled===true;await loadPartner(pid,window.YanlanNative?"tools":"local-tools");
      }catch(e){if(root.isConnected){input.checked=!wanted;if(note)note.textContent=e.message;}}
      finally{if(root.isConnected){input.disabled=!data.available&&!data.enabled;window.YanlanPencilSwitch?.sync(input);}}
    };
  }
  function mapMessage(m) {
    return {
      id: m.id,
      role: m.role,
      text: m.content || "",
      thought: m.reasoning || "",
      sourceEvent: m.source_event || null,
      interrupted: m.source_event?.interrupted === true,
      readingSummary:m.source_event?.kind==='reading_summary'?m.source_event:null,
      readingInvitation:m.source_event?.kind==='reading_invitation'?m.source_event:null,
      wakeup: m.source_event?.kind==='wakeup_trigger'?m.source_event:null,
      usage: m.usage,
      createdAt: m.created_at || null,
      generationId: m.generation_id,
      attachments: m.attachments || [],
      voiceSegments:m.voice_segments,
      stickerSegments: m.sticker_segments,
      seq: m.conversation_seq,
    };
  }
  function mapConversation(c, old) {
    const meta = prefs().conversations?.[c.id] || {};
    return {
      ...old,
      id: c.id,
      partner: c.agent_id,
      title: meta.title || c.title || "新的一页",
      archived: typeof meta.archived === "boolean" ? meta.archived : c.status === "archived",
      lastOpenedAt: meta.opened_at,
      messages: old?.messages || [],
      _raw: c,
    };
  }
  async function loadConversations(id) {
    const epoch = sessionEpoch;
    const rows = await all(
      "/conversations?agent_id=" + enc(id),
      "conversations",
    );
    if (epoch !== sessionEpoch || !authenticated)
      throw new Error("旧会话读取已取消");
    const mapped = rows
      .filter((c) => !c.deleted_at)
      .map((c) =>
        mapConversation(
          c,
          state.conversations.find((old) => old.id === c.id),
        ),
      );
    state.conversations = state.conversations
      .filter((c) => c.partner !== id)
      .concat(mapped);
  }
  let listRefresh = null, listCheckedAt = 0;
  function refreshSessions() {
    const epoch = sessionEpoch;
    if (!authenticated || listRefresh?.epoch === epoch || Date.now()-listCheckedAt < 15000) return;
    const job = {epoch}; listRefresh = job;
    const visible = () => epoch === sessionEpoch && authenticated && ui.route().page === "sessions";
    const priorPreferences = preferences;
    void (async () => {
      const [agents,pref] = await Promise.all([all("/agents","agents"),api("/me/preferences")]);
      if (!visible()) return;
      const active = agents.filter(a => a.status === "active");
      const pages = await pMap(active, a => all("/conversations?agent_id="+enc(a.id),"conversations"), 2);
      if (!visible()) return;
      const before = sessionListSignature();
      if (preferences === priorPreferences) preferences = pref.preferences;
      const partners = new Map(state.partners.map(p=>[p.id,p]));
      state.partners = active.map(a => Object.assign(partners.get(a.id) || {
        emoji:a.name.slice(0,1),model:"尚未配置",about:"",tools:{},servers:{}
      }, {id:a.id,name:a.name,_agent:a}));
      const previous = new Map(state.conversations.map(c=>[c.id,c]));
      state.conversations = pages.flat().filter(c=>!c.deleted_at).map(row=>{
        const old = previous.get(row.id);
        return Object.assign(old || {},mapConversation(row,old));
      });
      listCheckedAt = Date.now();
      if (before !== sessionListSignature()) {
        const top=window.scrollY; ui.render(); window.scrollTo(0,top);
      }
    })().catch(error=>{if(visible())report(error);}).finally(()=>{if(listRefresh===job)listRefresh=null;});
  }
  function sessionListSignature() {
    return JSON.stringify([state.partners.map(p=>[p.id,p.name]),state.conversations.map(c=>[c.id,c.partner,c.title,c.archived])]);
  }
  const artifactLoads = new WeakMap();
  async function loadChat(cid, {navigation = false, background = false, completedId} = {}) {
    const epoch = sessionEpoch;
    const c = state.conversations.find((c) => c.id === cid);
    if (!c) return;
    const partner = state.partners.find((p) => p.id === c.partner);
    const needTurn = partner?._runtime?.runtime_type !== "external";

    const startingFlow = flows.get(cid);
    const token = {};
    const superseded = () => ((navigation || background) && artifactLoads.get(c) !== token)
      || (background && flows.get(cid) !== startingFlow);
    artifactLoads.set(c,token);
    const files = api("/conversations/"+enc(cid)+"/artifacts").then(result=>{
      if(epoch !== sessionEpoch || !authenticated || artifactLoads.get(c)!==token) return;
      c.artifactRecovery=(result.artifacts||[]).filter(a=>!a.message_id);
      c.artifactNextCursor=result.next_cursor||null;
      if(navigation && ui?.route().page==="chat" && ui.route().cid===cid) {
        const root=document.querySelector("#app .conversation");
        if(root) decorateRecovery(root,cid);
      }
    }).catch(()=>{});
    const [page, turnRes, recoveryRes] = await Promise.all([
      api("/conversations/" + enc(cid) + "/messages?limit=50"),
      needTurn
        ? api("/conversations/" + enc(cid) + "/last-turn").catch((error) => {
            if (error.status !== 404) throw error;
            return { supported: false, hidden_message_ids: [] };
          }).then(turn => {
            if (completedId && authenticated && epoch === sessionEpoch && !superseded()
                && ui.route().page === "chat" && ui.route().cid === cid) {
              turns.set(cid, turn);
              const list = document.getElementById("messages");
              if (list?.dataset.cid === cid) lastTurnUI?.bind(list, turn, cid);
            }
            return turn;
          })
        : Promise.resolve({ supported: false, hidden_message_ids: [] }),
      api("/conversations/" + enc(cid) + "/generation-state").catch(() => ({})),
      navigation ? undefined : files,
    ]);
    if (epoch !== sessionEpoch || !authenticated)
      throw new Error("旧会话读取已取消");

    if (superseded()) return false;
    const turn = turnRes || { supported: false, hidden_message_ids: [] };
    turns.set(cid, turn);
    const hidden = new Set(turn.hidden_message_ids || []);


    let currentPage = page;
    let raw = (currentPage.messages || [])
      .filter((m) => !m.deleted_at && !hidden.has(m.id))
      .sort((a, b) => a.conversation_seq - b.conversation_seq)
      .map(mapMessage);
    let safety = 0;
    while (raw.length === 0 && currentPage.next_cursor && safety++ < 10) {
      currentPage = await api(
        "/conversations/" + enc(cid) + "/messages?limit=50&cursor=" + enc(currentPage.next_cursor),
      );
      if (epoch !== sessionEpoch || !authenticated)
        throw new Error("旧会话读取已取消");
      if (superseded()) return false;
      raw = (currentPage.messages || [])
        .filter((m) => !m.deleted_at && !hidden.has(m.id))
        .sort((a, b) => a.conversation_seq - b.conversation_seq)
        .map(mapMessage);
    }

    if (c.messages?.length > 0 && raw.length > 0) {
      const minSeq = raw[0].seq ?? 0;
      const existingIds = new Set(raw.map((m) => m.id));
      const activeFlow = flows.get(cid);
      const olderInMem = c.messages.filter(
        (m) => !existingIds.has(m.id) && typeof m.seq === "number" && m.seq > 0 && m.seq < minSeq && !hidden.has(m.id)
      );
      const pendingInMem = c.messages.filter(
        (m) =>
          !existingIds.has(m.id) &&
          (typeof m.seq !== "number" || m.seq <= 0) &&
          !hidden.has(m.id) &&
          (!m.generationId || (activeFlow && !activeFlow._finishing && activeFlow.id === m.generationId))
      );
      if (olderInMem.length > 0 || pendingInMem.length > 0) {
        c.messages = [...olderInMem, ...raw, ...pendingInMem];
        if (olderInMem.length === 0) {
          c._olderCursor = currentPage.next_cursor || null;
          c._hasOlder = Boolean(currentPage.next_cursor);
        }
      } else {
        c.messages = raw;
        c._olderCursor = currentPage.next_cursor || null;
        c._hasOlder = Boolean(currentPage.next_cursor);
      }
    } else {
      c.messages = raw;
      c._olderCursor = currentPage.next_cursor || null;
      c._hasOlder = Boolean(currentPage.next_cursor);
    }
    c._loadingOlder = false;

    const recovery = recoveryRes || {};
    const active = recovery.active_generation || turn.versions?.find(
      (v) =>
        v.generation_id === turn.selected_generation_id &&
        ["pending", "running", "streaming"].includes(v.status),
    );
    if (active && active.generation_id !== completedId && !flows.has(cid)) {
      const f = {
        cid,
        id: active.generation_id,
        lastSeq: 0,
        phase: "running",
        reading: false,
      };
      flows.set(cid, f);
      if (ui) {
        if (ui.route().cid === cid) ui.setGeneration({ cid, id: f.id, phase: f.phase });
        void follow(f).catch(report);
      }
    }
  }
  async function refreshChatMessages(cid, completedId) {
    const conversation = state.conversations.find(c => c.id === cid);
    if (!conversation) return;
    const list = document.getElementById("messages");
    const previous = conversation.messages.slice();
    if (await loadChat(cid, {background:true, completedId}) === false) return;
    if (!list?.isConnected || list.dataset.cid !== cid || ui.route().cid !== cid) return;
    ui.reconcileChat(cid, previous);
    decorateRecovery(list, cid);
    lastTurnUI?.bind(list, turns.get(cid), cid);
    window.YanlanNewMessages?.rendered(ui.route());
    window.YanlanNative?.persist(state);
  }
  async function loadOlderMessages(cid) {
    const epoch = sessionEpoch;
    const c = state.conversations.find((c) => c.id === cid);
    if (!c || !c._olderCursor || c._loadingOlder) return false;
    c._loadingOlder = true;
    if (ui && ui.route().cid === cid && typeof document !== "undefined") {
      const btn = document.querySelector(".load-older-trigger");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "正在翻到更早…";
      }
    }
    try {
      const turn = turns.get(cid) || { hidden_message_ids: [] };
      const hidden = new Set(turn.hidden_message_ids || []);
      const existingIds = new Set(c.messages.map((m) => m.id));
      let older = [];
      let safety = 0;
      while (older.length === 0 && c._olderCursor && safety++ < 10) {
        const page = await api(
          "/conversations/" + enc(cid) + "/messages?limit=50&cursor=" + enc(c._olderCursor)
        );
        if (epoch !== sessionEpoch || !authenticated) return false;
        c._olderCursor = page.next_cursor || null;
        c._hasOlder = Boolean(page.next_cursor);
        older = (page.messages || [])
          .filter((m) => !m.deleted_at && !hidden.has(m.id) && !existingIds.has(m.id))
          .sort((a, b) => a.conversation_seq - b.conversation_seq)
          .map(mapMessage);
      }
      c._loadingOlder = false;
      if (older.length > 0) {
        c.messages = [...older, ...c.messages];
        if (ui && ui.route().cid === cid) {
          if (typeof ui.prependOlder === "function") {
            ui.prependOlder(cid);
          } else {
            ui.render();
          }
        }
      } else if (ui && ui.route().cid === cid) {
        if (typeof ui.prependOlder === "function") {
          ui.prependOlder(cid);
        } else {
          ui.render();
        }
      }
      return c._hasOlder;
    } catch (err) {
      c._loadingOlder = false;
      if (ui && ui.route().cid === cid && typeof document !== "undefined") {
        const btn = document.querySelector(".load-older-trigger");
        if (btn) {
          btn.disabled = false;
          btn.textContent = "查看更早的消息";
        }
      }
      throw err;
    } finally {
      c._loadingOlder = false;
    }
  }
  async function loadModels(r) {
    if (!r || !r.enabled) return;
    let rows;
    if (r.kind === "Claude Code")
      rows = (await api("/claude-code/models")).models || [];
    else if (r.kind === "kiro-cli")
      rows = (await api("/kiro-cli/models")).models || [];
    else if (r.kind === "external") rows = [];
    else
      rows = await all(
        "/provider-connections/" + enc(r._raw.id) + "/models",
        "models",
      );
    r.models = rows.map((m) => ({
      id: m.id || m.model,
      name: m.display_name || m.model || m.id,
      status:
        m.availability === "unverified"
          ? "未验证"
          : m.available === false
            ? "不可用"
            : m.credit_multiplier || m.availability || "",
      available: m.available !== false,
      raw: m,
    }));
  }
  function runtimeBody(p, r, model) {
    const old = p._runtime || {};
    if (r.kind === "kiro-cli") {
      return {
        runtime_type: "kiro-cli",
        model,
        params: { ...(old.params || {}) },
        capabilities:
          r._raw?.tools_enabled === true
            ? { ...(old.capabilities || {}) }
            : { ...(old.capabilities || {}), tools: false },
      };
    }
    return {
      runtime_type: r.id.startsWith("e:") ? "external" : r._raw.provider,
      ...(r.id.startsWith("e:")
        ? { external_runtime_config_id: r._raw.id }
        : { provider_connection_id: r._raw.id }),
      model,
      params: {
        ...(old.params || {}),
        ...(r.kind === "Claude Code" ? { adapter: "claude-code" } : {}),
      },
      capabilities: {
        ...(old.capabilities || {}),
        ...(r.kind === "Claude Code" ? { adapter: "claude-code" } : {}),
      },
    };
  }
  async function updateRuntime(p, changes = {}) {
    const fresh = (await api("/agents/" + enc(p.id))).runtime_config;
    if (!fresh) throw new Error("请先在基础信息选择连接和模型");
    const body = {
      runtime_type: fresh.runtime_type,
      model: fresh.model,
      params: fresh.params,
      capabilities: fresh.capabilities,
      ...(fresh.runtime_type === "kiro-cli"
        ? {}
        : fresh.provider_connection_id
          ? { provider_connection_id: fresh.provider_connection_id }
          : { external_runtime_config_id: fresh.external_runtime_config_id }),
      ...changes,
    };
    await api("/agents/" + enc(p.id) + "/runtime", { method: "PUT", body });
  }
  async function refreshProviders(signal) {
      const epoch = sessionEpoch;
      const [connections, externals, kiroStatus] = await Promise.all([
        api("/provider-connections", {signal}),
        api("/external-runtimes", {signal}),
        api("/kiro-cli/status", {signal}).catch(() => null),
      ]);
      signal?.throwIfAborted();
      if (epoch !== sessionEpoch || !authenticated) throw new Error("旧会话读取已取消");
      setProviders(connections, externals, kiroStatus);
  }
  async function beforeNavigate(page, next, inline = false, signal) {
    if (!inline) {
    window.YanlanVoiceInput?.leave();
    window.YanlanStickers?.leave();
    window.YanlanCall?.leave();
    if (page !== "chat" || next?.cid !== ui?.route?.()?.cid) {
      window.YanlanComposerPet?.leave?.();
    }
    }
    if (page === "sessions") return;
    if (page === "chat" && authenticated) {
      const partner = state.partners.find(p=>p.id===state.conversations.find(c=>c.id===next.cid)?.partner);
      if (partner && !partner._profile) await loadPartner(partner.id, window.YanlanNative ? "tools" : "chat");
    }
    if (window.YanlanNative && page === "chat") {
      const conversation = state.conversations.find(c => c.id === next.cid);
      if (conversation && !conversation.messages?.length) {
        try {
          conversation.messages = await window.YanlanNative.readChat(next.cid);
        } catch (error) {
          if (error.code === "LOCAL_LOCKED") throw error;
          if (!authenticated) throw new Error("这条对话的本机缓存暂时无法读取，请联网打开。");
        }
      }
      if (authenticated && conversation) setTimeout(async () => {
        if (ui?.route().page !== "chat" || ui.route().cid !== next.cid) return;
        const list = document.querySelector("#messages");
        const previous = conversation.messages.slice();
        try {
          await loadChat(next.cid,{navigation:true});
          if (!list?.isConnected || ui.route().page !== "chat" || ui.route().cid !== next.cid) return;
          ui.reconcileChat(next.cid,previous);
          lastTurnUI?.bind(list,turns.get(next.cid),next.cid);
          window.YanlanNewMessages?.rendered(ui.route());
          window.YanlanNative.persist(state);
        } catch(error) {if(list?.isConnected)report(error);}
      },0);
      return;
    }
    if (window.YanlanNative && !authenticated) return;
    if (page === "diagnostics") {
      if(authenticated) void api("/diagnostics/errors").then(r=>diag?.importBackend(r.events,r.request_error_storage)).catch(()=>{});
      return;
    } // Local diagnostics must remain reachable offline.
    await flushName();
    await serial.catch(() => {});
    if (!inline) {
      window.YanlanReading?.close();
      window.YanlanMemoryScene?.clearPrivateState();
      window.YanlanMemoryChecks?.clearPrivateState();
      window.YanlanV03?.clearPrivateState();
    }
    // These global lists must not depend on every partner's history, avatar or
    // tool catalog. A slow unrelated read previously made their buttons appear inert.
    const epoch = sessionEpoch;
    if (!inline && window.YanlanTheme?.owns(page) && page !== "partners") return;
    if (page === "providers" || (!window.YanlanNative && page === "basic")) {
      await refreshProviders(signal);
    } else if (page === "servers" || page === "server" || (!window.YanlanNative && page === "tools")) {
      const servers = await api("/mcp-servers",{signal});
      signal?.throwIfAborted();
      if (epoch !== sessionEpoch || !authenticated) throw new Error("旧会话读取已取消");
      setServers(servers);
    } else if (page === "partners") {
      if (window.YanlanNative) await loadResources();
      else {
        const agents = await all("/agents", "agents");
        signal?.throwIfAborted();
        if (epoch !== sessionEpoch || !authenticated) throw new Error("旧会话读取已取消");
        const previous = new Map(state.partners.map(p => [p.id,p]));
        state.partners = agents.filter(a=>a.status==="active").map(a=>Object.assign(
          previous.get(a.id) || {emoji:a.name.slice(0,1),about:"",prompt:"",tools:{},servers:{}},
          {id:a.id,name:a.name,_agent:a}));
        if (!window.YanlanTheme?.owns(page))
          await pMap(state.partners, p=>loadPartner(p.id,"list"),2);
      }
    }
    if (page === "local-tools" && next.pid) {
      const ticket=++localLoadTicket;
      const safe=promise=>promise.then(data=>({data}),error=>({error:error.message||'读取失败'}));
      const base = '/agents/'+enc(next.pid);
      const rotation = safe(api(base+'/rotation',{signal}));
      const [partner, artifact] = await Promise.all([
        loadPartner(next.pid, window.YanlanNative ? "tools" : page, signal),
        safe(api(base+'/artifacts',{signal})),
      ]);
      if(ticket!==localLoadTicket||epoch!==sessionEpoch||!authenticated)throw new Error('旧页面读取已取消');
      partner._localView={rotation:{pending:rotation},artifact};
    }
    if (
      next.pid &&
      [
        "partner",
        "basic",
        "prompt",
        "tools",
        "memory",
        "model",
        ...(window.YanlanNative ? ["history"] : []),
      ].includes(page)
    )
      await loadPartner(next.pid, window.YanlanNative ? "tools" : page, signal);
    if (page === "basic") {
      // The model picker only displays this partner's selected provider.
      // Choosing another provider already loads its models in choose-provider.
      const selected = state.providers.find((r) => r.id === state.partners.find((p) => p.id === next.pid)?.connectionId);
      if (selected?.enabled) {
          try {
            await loadModels(selected);
          } catch {
            selected.models = [];
          }
      }
    }
    if (page === "history") await loadConversations(next.pid);
    if (page === "chat") {
      await loadChat(next.cid,{navigation:true});
    }
  }
  let nativeReconnectTask;
  async function nativeReconnect(interactive = true) {
    if (!window.YanlanNative?.isReady()) return;
    if (nativeReconnectTask) {
      const loginRequired = await nativeReconnectTask;
      if (interactive && loginRequired) await nativeReconnect(true);
      return;
    }
    nativeReconnectTask = syncNativeConnection(interactive).finally(() => { nativeReconnectTask = null; });
    await nativeReconnectTask;
  }
  async function syncNativeConnection(interactive) {
    window.YanlanStatus?.set("checking");
    try {
      await api("/auth/session", {}, false);
    } catch (error) {
      if (!window.YanlanNative.isReady()) return;
      if (error.status !== 401 || !interactive) {
        authenticated = false;
        window.YanlanNative.status(false);
        return error.status === 401;
      }
      await loginScreen();
    }
    let syncStep = "local";
    try {
      const local = await window.YanlanNative.afterLogin();
      if (local && !state.partners.length) Object.assign(state, local);
      restoreAttempts(window.YanlanNative.restoredPending);
      authenticated = true;
      document.body.dataset.auth = "ready";
      window.YanlanNative.status(true);
      syncStep = "cloud";
      const delta = await window.YanlanNative.sync();
      let chatChecked = false;
      if (!state.partners.length || delta.reset || !delta.next_since) {
        await loadResources();
        if (state.last) {await loadChat(state.last);chatChecked = true;}
      } else {
        for (const agent of delta.agents || []) {
          let partner = state.partners.find(p => p.id === agent.id);
          if (agent.status !== "active") {state.partners = state.partners.filter(p => p.id !== agent.id);continue;}
          if (!partner) {partner = {id:agent.id,name:agent.name,emoji:agent.name.slice(0,1),about:"",prompt:"",model:"尚未配置",tools:{},servers:{},_agent:agent};state.partners.push(partner);}
          partner.name = agent.name;partner._agent = agent;
          await loadPartner(agent.id);
        }
        for (const row of delta.conversations || []) {
          const old = state.conversations.find(c => c.id === row.id);
          state.conversations = state.conversations.filter(c => c.id !== row.id);
          if (!row.deleted_at) state.conversations.push(mapConversation(row, old));
          if (row.id === state.last && !row.deleted_at) {await loadChat(row.id);chatChecked = true;}
        }
        if (delta.providers?.length) {
          const [connections, externals, kiroStatus] = await Promise.all([
            api("/provider-connections"),
            api("/external-runtimes"),
            api("/kiro-cli/status").catch(() => null),
          ]);
          setProviders(connections, externals, kiroStatus);
        }
        if (delta.mcps?.length) setServers(await api("/mcp-servers"));
        if (delta.preferences) {
          preferences=delta.preferences;
          state.profile.name=prefs().profile?.name || "猫猫";
          state.reduced=!!prefs().reduced;state.sparkEnabled=prefs().sparkEnabled!==false;
          state.composerPet=prefs().composerPet==="clawd"?"clawd":"codex";
          state.fontSize=Number.isInteger(prefs().fontSize)?Math.min(100,Math.max(1,prefs().fontSize)):16;
        }
        if (delta.user_avatar) state.profile.avatar=delta.user_avatar.avatar_asset_id;
        for (const removed of delta.deleted || []) {
          if (removed.entity_type === "conversation") state.conversations=state.conversations.filter(c=>c.id!==removed.entity_id);
          if (removed.entity_type === "agent") {
            const ids=new Set(state.conversations.filter(c=>c.partner===removed.entity_id).map(c=>c.id));
            state.partners=state.partners.filter(p=>p.id!==removed.entity_id);
            state.conversations=state.conversations.filter(c=>!ids.has(c.id));
            for(const cid of ids){delete state.drafts[cid];turns.delete(cid);uploads.delete(cid);}
            if(ids.has(state.last))state.last=null;
          }
          // Memory data is deliberately not mutated by this metadata feed.
        }
      }
      if (state.last && !chatChecked && state.conversations.some(c => c.id === state.last)) {
        // A reply may have completed while the process was dead; no active flag remains.
        await loadChat(state.last);
      }
      syncStep = "save";
      await window.YanlanNative.commitSync(state,delta);
      ui?.render();
      window.YanlanNative.persist(state);
      window.YanlanNative.afterSync?.();
    } catch (error) {
      authenticated = false;
      if (window.YanlanNative.isReady()) {
        window.YanlanNative.status(false);
        window.YanlanStatus?.set("sync-error");
        if (syncStep === "save") {
          if (["NATIVE_SYNC_STORAGE_FULL", "NATIVE_SYNC_RECORD_TOO_LARGE"].includes(error.code)) report(error);
          else report(new Error("云端资料已读到，但手机保存同步进度失败。"));
        }
        else if (syncStep === "local") report(new Error("云端会话已验证，但手机无法读取本机资料。"));
        else if (error.code === "NATIVE_OPERATION_FAILED") report(new Error("云端会话已验证，但手机无法读取同步资料。"));
        else report(error);
      }
    }
  }
  async function bootstrap() {
    if (window.YanlanNative) {
      document.body.dataset.mode = "live";
      window.YanlanSplash?.status('正在读取本地小屋…');
      const saved = await window.YanlanNative.restore();
      if (saved) Object.assign(state, saved);
      document.body.dataset.auth = "ready";
      restoreAttempts(window.YanlanNative.restoredPending);
      window.YanlanNative.status(false);
      setTimeout(() => void nativeReconnect(false), 0);
      // Never wait for the server before showing the locally bundled interface.
      // Authentication is explicit, cached data is not proof of a valid session.
      return state;
    }
    document.body.dataset.mode = "live";
    window.YanlanSplash?.status('正在确认登录…');
    try {
      await api("/auth/session", {}, false);
      authenticated = true;
    } catch {
      await loginScreen();
    }
    document.body.dataset.auth = "ready";
    window.YanlanSplash?.status('正在读取伙伴和小屋设置…');
    try {
      await loadResources();
    } catch (e) {
      document.getElementById("app").innerHTML =
        '<main class="page"><h1>暂时无法读取小屋</h1><p>请检查网络并刷新页面重试。</p></main>';
      throw e;
    }
    try {
      state.drafts = JSON.parse(
        sessionStorage.getItem("yanlan.diary.live.drafts.v1") || "{}",
      );
    } catch {
      state.drafts = {};
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem(pendingKey) || "null");
      restoreAttempts(saved);
    } catch { /* Keep recovery storage untouched if it is unavailable. */ }
    remembered = JSON.stringify([state.partnerMode, state.homeShortcut]);
    if (state.last) {
      window.YanlanSplash?.status('正在恢复上次聊天…');
      if (!window.YanlanNative) {
        const pid = state.conversations.find(c=>c.id===state.last)?.partner;
        if (pid) await loadPartner(pid, "chat");
      }
      await loadChat(state.last);
    }
    window.YanlanStatus?.set("connected");
    return state;
  }
  function startupFailed() {
    // Do not clear session storage/drafts or silently create another generation.
    if (window.YanlanSplash) window.YanlanSplash.fail();
    else document.getElementById('app').innerHTML = '<main class="page boot-page"><p role="alert">加载失败，请检查网络后重试。聊天和草稿不会被清除。</p><a href="/" data-boot-retry>重新加载</a><button class="quiet" data-diag-open>查看本机诊断</button></main>';
  }
  function committed(route) {
    window.YanlanNative?.persist(state);
    const p = state.partners.find((p) => p.id === route.pid);
    if(p?._localCatalog)localCatalog.splice(0,localCatalog.length,...p._localCatalog);
    if (route.page === "chat") {
      const f = flows.get(route.cid);
      ui.setGeneration(f ? { cid: f.cid, id: f.id, phase: f.phase } : null);
    }
  }
  function initialRoute() {
    const c = state.conversations.find((c) => c.id === state.last);
    return {
      page: c ? "chat" : "home",
      cid: c?.id || "",
      pid: c?.partner || state.partners[0]?.id || "",
    };
  }
  function pendingStatus(text) {
    const n = document.querySelector(".composer-note");
    if (n) n.textContent = text;
  }
  function needsReplyCheck(current) {
    // Older tabs marked a busy (409) generation as unrequested and restored
    // the saved message into the composer. Their attempts include a signature.
    return Boolean(current?.message && (current.generationRequested || current.signature));
  }
  function pendingReplyNote(current) {
    const note = document.querySelector(".composer-note");
    if (!note || !current?.message) return;
    note.textContent = needsReplyCheck(current) ? "消息已保存，正在核对回复状态。" : "消息已保存，回复尚未开始。";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "quiet";
    retry.textContent = current.cancelRequested ? "核对取消结果" : "重试本轮回复";
    retry.onclick = async () => {
      retry.disabled = true;
      try {
        if (attempts.get(current.cid) !== current || flows.has(current.cid)) return;
        if (needsReplyCheck(current) && await confirmSavedReply(current)) return;
        if (attempts.get(current.cid) === current && !flows.has(current.cid))
          await submitAttempt(current);
      } catch (error) { report(error); }
      finally { retry.disabled = false; }
    };
    note.append(retry);
  }
  function opened(cid) {
    if (!cid || !authenticated) return;
    const c = state.conversations.find((c) => c.id === cid);
    if (!c) return;
    const now = new Date().toISOString();
    c.lastOpenedAt = now;
    state.last = cid;
    void savePreferences({
      last: cid,
      conversations: { [cid]: { opened_at: now } },
    }).catch(report);
  }
  async function perform(fn, form) {
    const controls = form
      ? [...form.querySelectorAll("button,input,textarea,select")].filter(
          (e) => !e.disabled,
        )
      : [];
    if (form?.dataset.busy === "true") return;
    if (form) form.dataset.busy = "true";
    controls.forEach((e) => (e.disabled = true));
    try {
      await queue(fn);
    } catch (e) {
      report(e);
      throw e;
    } finally {
      controls.forEach((e) => {
        if (e.isConnected) e.disabled = false;
      });
      if (form) delete form.dataset.busy;
    }
  }
  function nameInput(input, pid) {
    clearTimeout(nameTimer);
    if (!input.value.trim()) {
      document.getElementById("basic-status").textContent = "名字不能为空";
      nameTask = null;
      return;
    }
    nameTask = { input, pid, value: input.value.trim() };
    document.getElementById("basic-status").textContent = "等待保存…";
    nameTimer = setTimeout(() => void flushName().catch(report), 350);
  }
  async function flushName() {
    clearTimeout(nameTimer);
    if (!nameTask) return;
    const task = nameTask;
    nameTask = null;
    try {
      await queue(async () => {
        const d = await api("/agents/" + enc(task.pid), {
          method: "PATCH",
          body: { name: task.value },
        });
        const p = state.partners.find((p) => p.id === task.pid);
        if (p) {
          p.name = d.agent.name;
          document.dispatchEvent(new CustomEvent("yanlan:assistant-name", { detail: { id: p.id, name: p.name } }));
        }
      });
      if (task.input.isConnected && task.input.value.trim() === task.value)
        document.getElementById("basic-status").textContent = "已保存到服务器";
    } catch (e) {
      if (task.input.isConnected)
        document.getElementById("basic-status").textContent = "未保存";
      throw e;
    }
  }
  async function saveGrants(pid, changes, memory) {
    const base = "/agents/" + enc(pid);
    const fresh = (await api(base + "/settings")).settings;
    return api(base + "/settings", {
      method: "PUT",
      body: {
        memory: memory ?? fresh.memory,
        tools: { ...fresh.tools, ...changes },
      },
    });
  }
  async function switchChanged(input) {
    const f = input.closest("form"),
      type = f.dataset.form,
      pid = f.dataset.pid || ui.route().pid,
      desired = input.checked,
      old = !desired;
    input.disabled = true;
    const status =
      input.closest(".pencil-switch")?.querySelector(".switch-save-status") ||
      f.querySelector(".inline-status");
    if (status) status.textContent = "保存中…";
    try {
      if (type === "appearance") {
        state.sparkEnabled = desired;
        ui.applyAppearance();
        await savePreferences({ sparkEnabled: desired });
      } else
        await queue(async () => {
          const p = state.partners.find((p) => p.id === pid);
          if (type === "memory") {
            // A memory page can open without ever visiting either tools card.
            const catalog = (await api("/agents/" + enc(pid) + "/tool-catalog")).tools || [];
            const names = catalog.filter((t) =>
              /^(memory_|social_)|^(list_memory_todos|get_memory_todo|apply_memory_todo|resolve_memory_todo)$/.test(t.name),
            );
            await saveGrants(
              pid,
              Object.fromEntries(names.map((t) => [t.name, true])),
              desired ? "managed" : "off",
            );
          } else if (type === "tools" && input.dataset.serverSwitch)
            await api(
              "/agents/" +
                enc(pid) +
                "/mcp-links/" +
                enc(input.dataset.serverSwitch),
              { method: "PUT", body: { enabled: desired } },
            );
          else if (type === "tools" || type === "local-tools") {
            const name = input.dataset.toolServer
              ? input.name.slice(input.dataset.toolServer.length + 1)
              : input.dataset.localGroup || input.name;
            if(input.dataset.toolbox)await api("/agents/"+enc(pid)+"/toolbox",{method:"PUT",body:{tools:{[input.dataset.toolbox]:desired}}});
            else if(input.dataset.localGroup){const group=localCatalog.find(g=>g.id===input.dataset.localGroup);if(!group)throw new Error("工具分组已变化，请重新进入");await saveGrants(pid,Object.fromEntries(group.tools.map(t=>[t.id,desired])));}
            else await saveGrants(pid, { [name]: desired });
          } else if (type === "model") {
            const r = p._runtime;
            if (input.name === "stream")
              await updateRuntime(p, {
                params: { ...r.params, stream: desired },
              });
          } else if (type === "provider" || type === "server") {
            const route = ui.route(),
              item =
                type === "server"
                  ? state.servers.find((s) => s.id === route.sid)
                  : state.providers.find((r) => r.id === route.rid);
            if (
              old &&
              !desired &&
              !confirm("全局停用会影响使用这个连接的所有伙伴，继续吗？")
            ) {
              input.checked = old;
              return;
            }
            await api(
              (type === "server"
                ? "/mcp-servers/"
                : item.id.startsWith("e:")
                  ? "/external-runtimes/"
                  : "/provider-connections/") + enc(item._raw.id),
              { method: "PATCH", body: { enabled: desired } },
            );
            item.enabled = desired;
          }
          if (p && (window.YanlanNative || ["memory","tools","local-tools"].includes(type)))
            await loadPartner(pid, window.YanlanNative ? "tools" : type);
        });
      if (status) status.textContent = input.closest('dialog[data-kind="tool-card"]') ? "" : "已保存到服务器";
    } catch (e) {
      input.checked = old;
      if (type === "appearance") {
        state.sparkEnabled = old;
        ui.applyAppearance();
      }
      if (status) status.textContent = "未保存";
      report(e);
    } finally {
      input.disabled = false;
      if(type==='tools'||type==='local-tools')for(const yellow of f.querySelectorAll('[data-toolbox]')){
        const partner=state.partners.find(item=>item.id===pid),tool=partner?._catalog?.find(t=>t.name===yellow.dataset.toolbox);
        yellow.disabled=!partner?._toolboxReady||!tool?.effective;yellow.checked=!!partner?.toolboxModes?.[yellow.dataset.toolbox];window.YanlanPencilSwitch.sync(yellow);
      }
      window.YanlanPencilSwitch.sync(input);
    }
  }
  const conversationMutations = new Set();
  function handled(fn) {
    void Promise.resolve().then(fn).catch(report);
    return true;
  }
  function profileAvatar(pid = null) {
    const owner = pid
      ? state.partners.find((p) => p.id === pid)
      : state.profile;
    return ui.showSheet(
      pid ? "伙伴头像" : "我的头像",
      `<div class="avatar-choices" role="group" aria-label="选择头像">${state.avatars.map((a) => `<button data-action="pick-avatar" data-owner="${esc(pid || "")}" data-id="${esc(a.id)}" aria-label="选择头像" aria-pressed="${owner.avatar === a.id}"><span class="avatar"><img src="/api/v1/avatar-assets/${enc(a.id)}/content" alt=""></span></button>`).join("")}<label class="avatar-upload avatar-add"><span aria-hidden="true">＋</span><input type="file" data-live-avatar-target="${esc(pid || "profile")}" accept="image/png,image/jpeg,image/webp" aria-label="上传头像到 CC"></label></div>`,
      "avatar-card",
    );
  }
  async function fontChanged(input) {
    const old = state.fontSize || 16,
      value = Number(input.value);
    if (!Number.isInteger(value) || value < 1 || value > 100) return;
    input.disabled = true;
    state.fontSize = value;
    ui.applyAppearance();
    const status = input.closest("form").querySelector(".inline-status");
    status.textContent = "保存中…";
    try {
      await savePreferences({ fontSize: value });
      status.textContent = "已保存";
    } catch (error) {
      state.fontSize = old;
      input.value = old;
      ui.applyAppearance();
      status.textContent = "未保存";
      report(error);
    } finally {
      input.disabled = false;
    }
  }
  let petSaveTicket = 0;
  async function composerPetChanged(value, control) {
    const next = value === "clawd" ? "clawd" : "codex";
    const old = state.composerPet === "clawd" ? "clawd" : "codex";
    const form =
      control?.closest?.("form") ||
      (typeof document !== "undefined"
        ? document.querySelector('form[data-form="appearance"]')
        : null);
    const status = form?.querySelector?.(".inline-status");
    const group = form?.querySelector?.("[data-composer-pet-control]");
    const syncButtons = (pet) => {
      group?.querySelectorAll?.('[role="radio"]').forEach((btn) => {
        const checked = btn.dataset.pet === pet;
        btn.setAttribute("aria-checked", String(checked));
        btn.tabIndex = checked ? 0 : -1;
      });
    };
    if (next === old) {
      syncButtons(next);
      return;
    }
    const ticket = ++petSaveTicket;
    state.composerPet = next;
    syncButtons(next);
    ui.applyAppearance();
    if (status) status.textContent = "保存中…";
    try {
      await savePreferences({ composerPet: next });
      if (ticket === petSaveTicket && status) status.textContent = "已保存";
    } catch (error) {
      if (ticket === petSaveTicket) {
        state.composerPet = old;
        syncButtons(old);
        ui.applyAppearance();
        if (status) status.textContent = "未保存";
      }
      report(error);
    }
  }

  function action(a, id, b) {
    if (a === "load-older") {
      const cid = ui.route().cid;
      if (cid) return handled(() => loadOlderMessages(cid));
    }
    if(a==='wake-record')return handled(()=>ui.go('wakeup-run',{pid:state.conversations.find(c=>c.id===ui.route().cid)?.partner,wid:id}));
    if (a === "last-turn-edit") return handled(() => lastTurnUI.edit());
    const p = state.partners.find((p) => p.id === ui.route().pid);
    if (
      (a === "choose-avatar" && b.dataset.target === "profile") ||
      a === "profile-avatar"
    )
      return handled(profileAvatar);
    if (a === "create-partner")
      return handled(() =>
        ui.showSheet(
          "认识一位伙伴",
          '<form class="form" data-form="identity" data-create="true"><label>伙伴名字<input name="name" maxlength="100" required></label><label>备用头像表情<input name="emoji" maxlength="32" value="☾"></label><label>一句简介<input name="about"></label><button class="primary">创建伙伴</button><p class="fineprint">创建后先选择提供商和模型，再开始聊天。</p></form>',
        ),
      );
    if (a === "new-chat")
      return handled(() =>
        ui.showSheet(
          "和谁开一页新聊天？",
          state.partners
            .map(
              (p) =>
                `<button class="row" data-action="start-chat" data-id="${esc(p.id)}">${esc(p.name)}</button>`,
            )
            .join("") || "<p>先到伙伴页添加一位伙伴，再选择连接和模型。</p>",
        ),
      );
    if (a === "start-chat") {
      const creation = window.YanlanTheme?.inline.beginCreation(b, "new-chat");
      if (creation?.busy) return true;
      return handled(async () => {
        try {
          const r = await api("/conversations", {
            method: "POST",
            headers: { "Idempotency-Key": crypto.randomUUID() },
            body: { agent_id: id, title: "新的一页" },
          });
          state.conversations.unshift(mapConversation(r.conversation));
          const target = { cid: r.conversation.id, pid: id };
          if (creation) await creation.complete("chat", target);
          else {
            await ui.closeSheet();
            await ui.go("chat", target);
          }
        } finally { creation?.release(); }
      });
    }
    if (a === "choose-provider" || a === "choose-model")
      return handled(async () => {
        await flushName();
        const r =
          a === "choose-provider"
            ? state.providers.find((r) => r.id === id)
            : state.providers.find((r) => r.id === p.connectionId);
        if (!r?.enabled) throw new Error("连接未启用");
        if (!r.models.length) await loadModels(r);
        const m =
          a === "choose-provider"
            ? r.models.find((m) => m.id === p.modelId) ||
              (r.kind === "kiro-cli" && r.models.find((m) => m.id === "claude-sonnet-4.5" && m.available !== false)) ||
              r.models.find((m) => m.available !== false)
            : r.models.find((m) => m.id === id);
        if (!m || m.available === false)
          throw new Error(
            "没有可用的模型候选，请先在全局连接中手动添加或发现模型",
          );
        await perform(async () => {
          await api("/agents/" + enc(p.id) + "/runtime", {
            method: "PUT",
            body: runtimeBody(p, r, m.id),
          });
          if (p._agent?.configuration_state !== "ready")
            await api("/agents/" + enc(p.id) + "/configuration/complete", {
              method: "POST",
              body: {},
            });
          await loadPartner(p.id,window.YanlanNative ? "tools" : "basic");
        });
        ui.render();
      });
    if (a === "choose-avatar" && b.dataset.target === "partner")
      return handled(() => profileAvatar(p.id));
    if (a === "pick-avatar")
      return handled(async () => {
        const pid = b.dataset.owner;
        await api(pid ? "/agents/" + enc(pid) + "/avatar" : "/me/avatar", {
          method: "PUT",
          body: { avatar_asset_id: id },
        });
        if (pid) await loadPartner(pid,window.YanlanNative ? "tools" : "basic");
        else state.profile.avatar = id;
        await ui.closeSheet();
        ui.render();
      });
    if (a === "provider")
      return handled(async () => {
        await ui.go("provider", { rid: id });
      });
    if (document.documentElement.dataset.uiStyle === "physics" && ui.route().page === "servers") {
      if (a === "server") return handled(() => ui.go("server", { sid: id }));
      if (a === "new-server") return handled(() => ui.go("server-new", { sid: null }));
    }
    if (a === "server")
      return handled(() => {
        const target = state.servers.find((s) => s.id === id);
        if (!target) return;
        return window.YanlanDiaryResources.openServerSheet({
          mode: "edit",
          item: target,
          host: serverSheetHost(),
        });
      });
    if (a === "new-server")
      return handled(() =>
        window.YanlanDiaryResources.openServerSheet({
          mode: "create",
          host: serverSheetHost(),
        }),
      );
    if (a === "new-provider")
      return handled(() => {
        ui.showSheet("添加连接", '<form class="form" data-form="live-provider"><div data-connection-kind></div><label>名称<input name="name" required></label><label>Base URL<input name="url" type="url" placeholder="https://api.example.com/v1" required></label><label>API Key<input name="key" type="password" autocomplete="off" required></label><button class="primary">加密保存到服务器</button></form>');
        const form=document.querySelector('[data-form="live-provider"]'),choice=window.YanlanSettings.choice(form.querySelector('[data-connection-kind]'),'类型',[['','聊天 API'],['elevenlabs','ElevenLabs'],['fish-audio','Fish Audio']],'');const selected=document.createElement('input');selected.type='hidden';selected.name='tts_provider';selected.value='';form.append(selected);choice.onchange=()=>{selected.value=choice.value;form.elements.url.value=choice.value==='elevenlabs'?'https://api.elevenlabs.io/v1':choice.value==='fish-audio'?'https://api.fish.audio/v1':'';};
      });
    if (
      a === "zone" ||
      a === "new-memory" ||
      a === "memory-card" ||
      a === "person" ||
      a === "person-events" ||
      a === "owner"
    )
      return handled(() => id==="lake"?ui.go("memory-lake",{pid:p.id}):window.YanlanMemoryScene.open(p.id, { zone: id }));
    if (a === "attach")
      return handled(async () => {
        if (flows.has(ui.route().cid))
          throw new Error("当前回复结束后再添加附件");
        if (window.YanlanNative) {await uploadAttachment(await window.YanlanNative.file());return;}
        const input = document.createElement("input");
        input.type = "file";
        input.onchange = () =>
          void uploadAttachment(input.files?.[0]).catch(report);
        input.click();
      });
    if (a === "remove-file" || a === "live-remove-attachment")
      return handled(() => {
        if (flows.has(ui.route().cid))
          throw new Error("发送或回复进行中，暂时不能移除附件");
        const list = uploads.get(ui.route().cid) || [];
        uploads.set(
          ui.route().cid,
          list.filter((x) => x.id !== id),
        );
        void rendered(ui.route());
      });
    if (a === "stop") return handled(stop);
    if (a === "delete-partner") return handled(async () => {
      const partner=state.partners.find(p=>p.id===id);if(!partner)return;
      const chats=state.conversations.filter(c=>c.partner===id),ids=new Set(chats.map(c=>c.id));
      if(chats.some(c=>flows.has(c.id)||attempts.has(c.id)))throw new Error("请先确认这位伙伴的发送与回复都已结束");
      if(conversationMutations.has(id))return;
      conversationMutations.add(id);
      try {
        await flushName();await serial.catch(()=>{});
        await api("/agents/"+enc(id),{method:"DELETE",body:{confirmation:id}});
        state.partners=state.partners.filter(p=>p.id!==id);
        state.conversations=state.conversations.filter(c=>!ids.has(c.id));
        for(const cid of ids){delete state.drafts[cid];turns.delete(cid);uploads.delete(cid);}
        if(ids.has(state.last))state.last=state.conversations[0]?.id||null;
        window.YanlanReading?.close();
    window.YanlanMemoryScene?.clearPrivateState();
    window.YanlanMemoryChecks?.clearPrivateState();
        window.YanlanRecallPanels?.clearPrivateState();
        state.memories=state.memories.filter(m=>m.partner!==id && m.agent_id!==id);
        state.people=state.people.filter(p=>p.partner!==id && p.agent_id!==id);
        preferences=(await api("/me/preferences")).preferences;
        rememberUI();await ui.closeSheet();await ui.go("partners");
      }finally{conversationMutations.delete(id);}
    });
    if (a === "delete-conversation") return handled(async () => {
      const cid = id || ui.route().cid, c = state.conversations.find(c => c.id === cid);
      if (!c?.archived) throw new Error("仅支持删除已归档聊天");
      if (flows.has(cid) || attempts.has(cid)) throw new Error("请先确认发送或回复已结束");
      if (conversationMutations.has(cid)) return;
      conversationMutations.add(cid);
      try {
      await serial.catch(() => {});
      await api("/conversations/" + enc(cid) + "/permanent", { method: "DELETE", body: { confirmation: cid } });
      state.conversations = state.conversations.filter(c => c.id !== cid);delete state.drafts[cid];turns.delete(cid);uploads.delete(cid);
      if (state.last === cid) state.last = state.conversations[0]?.id || null;
      preferences = (await api("/me/preferences")).preferences;
      rememberUI();await ui.closeSheet();await ui.go("sessions");
      } finally { conversationMutations.delete(cid); }
    });
    if (a === "restore-conversation") return handled(async () => {
      const c = state.conversations.find(c => c.id === id);
      if (!c?.archived || conversationMutations.has(id)) return;
      conversationMutations.add(id);
      try { await savePreferences({ conversations: { [id]: { archived: false } } });c.archived = false;ui.render(); }
      finally { conversationMutations.delete(id); }
    });
    if (a === "archive")
      return handled(async () => {
        const c = state.conversations.find((c) => c.id === ui.route().cid);
        await savePreferences({
          conversations: { [c.id]: { archived: !c.archived } },
        });
        c.archived = !c.archived;
        await ui.closeSheet();
        await ui.go("sessions");
      });
    if (a === "reset")
      return handled(() => {
        throw new Error("真实模式不会重置或清空数据库。");
      });
    if (a === "live-logout")
      return handled(async () => {
        window.YanlanVoice?.clear();
        window.YanlanVoiceInput?.clear();
        window.YanlanCall?.clear();
        await api("/auth/logout", { method: "POST", body: {} });
        privateClear();
        location.reload();
      });
    if (a === "live-approve")
      return handled(async () => {
        await api("/tool-approvals/" + enc(id) + "/decision", {
          method: "POST",
          body: { decision: b.dataset.decision },
        });
        await ui.closeSheet();
      });
    if (a === "reopen-mcp-approval")
      return handled(() => {
        const ap = pendingApprovals.get(id);
        if (ap) showMcpApprovalSheet(ap, ui.route().cid);
      });
    if (a === "live-approve-mcp")
      return handled(async () => {
        const card = b.closest(".mcp-approval-card");
        const statusEl = card?.querySelector(".mcp-approval-status");
        const buttons = card ? [...card.querySelectorAll("[data-action='live-approve-mcp']")] : [b];
        if (b.disabled) return;
        buttons.forEach((btn) => (btn.disabled = true));
        if (statusEl) statusEl.textContent = "提交中…";
        try {
          const actionName = b.dataset.mcpAction || "accept";
          const choice = b.dataset.choice;
          await api("/tool-approvals/" + enc(id) + "/decision", {
            method: "POST",
            body: actionName === "accept" ? { action: "accept", choice } : { action: actionName },
          });
          const entry = pendingApprovals.get(id);
          pendingApprovals.delete(id);
          renderMcpApprovalBanner(entry?.conversation_id || ui.route().cid);
          await ui.closeSheet();
        } catch (err) {
          if (err.status === 409 || err.status === 410 || err.status === 404 || err.code === "approval_already_resolved" || err.code === "approval_expired") {
            const entry = pendingApprovals.get(id);
            pendingApprovals.delete(id);
            renderMcpApprovalBanner(entry?.conversation_id || ui.route().cid);
            ui.notice("该确认已处理或已过期");
            await ui.closeSheet();
            return;
          }
          if (statusEl) statusEl.textContent = err.message || "确认提交失败";
          buttons.forEach((btn) => (btn.disabled = false));
        }
      });
    if (a === "live-resume") return handled(() => follow(flows.get(id)));
    if(a==='local-files')return handled(()=>window.YanlanNative?window.YanlanNative.files():ui.showSheet('本机文件','<p>网页版没有原生本机文件库。</p><button class="quiet" data-action="storage">查看云端文件存储</button>'));
    if(a==='message-notifications')return handled(async()=>{
      if(window.YanlanNative)return window.YanlanNative.notifications();
      ui.showSheet('消息通知','<label class="switch">应用内新消息提醒<input type="checkbox" data-in-app-notices></label><p class="fineprint">当前网页版不提供后台 Web Push。</p>');
      const input=document.querySelector('[data-in-app-notices]');input.checked=prefs().inAppNotifications!==false;input.onchange=()=>void savePreferences({inAppNotifications:input.checked}).catch(report);window.YanlanPencilSwitch?.enhance(input.parentElement);
    });
    if(a==='privacy-security'&&window.YanlanNative)return handled(()=>window.YanlanNative.privacy());
    if (a === "explain-account")
      return handled(async () => {
        const result = await api("/auth/devices");
        ui.showSheet(
          "登录设备",
          (result.devices || [])
            .map(
              (d) =>
                `<div class="row"><span>${esc(d.label || "设备")}<small>${esc(d.last_seen_at || "")}</small></span><button data-action="live-revoke" data-id="${esc(d.id)}">撤销</button></div>`,
            )
            .join("") || "<p>没有设备记录。</p>",
        );
      });
    if (a === "live-revoke")
      return handled(async () => {
        if (!confirm("撤销这个设备的登录会话？")) return;
        await api("/auth/devices/" + enc(id), { method: "DELETE" });
        await ui.closeSheet();
        ui.notice("设备登录已撤销");
      });
    if (a === "demo-test")
      return handled(() => {
        throw new Error(
          "请使用连接页的真实模型列表或连接测试；聊天会产生实际用量。",
        );
      });
    return false;
  }
  async function submit(f) {
    const fd = new FormData(f),
      get = (n) => String(fd.get(n) || "").replace(/\r\n?/g, "\n").trim(),
      p = state.partners.find((p) => p.id === ui.route().pid),
      type = f.dataset.form;
    const creation = type === "identity" && f.dataset.create === "true"
      ? window.YanlanTheme?.inline.beginCreation(f, "create-partner") : undefined;
    if (creation?.busy) return;
    let navigateAfter = null;
    try {
      if (type === "send") return await send(get("message"));
      if (type === "live-new-mcp") {
        if (f.dataset.busy === "true") return;
        let serverId;
        await perform(async () => {
          const result = await api("/mcp-servers", {
            method: "POST",
            body: {
              name: get("name"),
              url: get("url"),
              transport: "streamable-http",
              auth_type: "none",
              enabled: false,
            },
          });
          serverId = result.mcp_server.id;
          await loadResources();
        }, f);
        await ui.closeSheet();
        await ui.go("server", { sid: serverId });
        return;
      }
      if (type === "basic") {
        await flushName();
        return;
      }
      if (["tools", "local-tools", "appearance", "memory"].includes(type))
        return;
      if (type === "profile-name") {
        await savePreferences({ profile: { name: get("nickname") } });
        state.profile.name = get("nickname");
        await ui.closeSheet();
        ui.render();
        return;
      }
      if (type === "rename") {
        const cid = ui.route().cid;
        await savePreferences({
          conversations: { [cid]: { title: get("title") } },
        });
        state.conversations.find((c) => c.id === cid).title = get("title");
        await ui.closeSheet();
        ui.render();
        return;
      }
      await perform(async () => {
        if (type === "prompt")
          await api("/agents/" + enc(p.id) + "/profile", {
            method: "PATCH",
            body: { system_prompt: get("prompt") },
          });
        else if (type === "live-emoji")
          await api("/agents/" + enc(p.id) + "/profile", {
            method: "PATCH",
            body: { avatar_emoji: get("emoji") || null },
          });
        else if (type === "identity") {
          const r = await api("/agents", {
            method: "POST",
            headers: { "Idempotency-Key": crypto.randomUUID() },
            body: {
              name: get("name"),
              slug: "partner-" + crypto.randomUUID().slice(0, 16),
            },
          });
          state.partners.push({
            id: r.agent.id,
            name: r.agent.name,
            tools: {},
            servers: {},
          });
          await api("/agents/" + enc(r.agent.id) + "/profile", {
            method: "PATCH",
            body: { avatar_emoji: get("emoji") || null, about: get("about") },
          });
          if (window.YanlanNative) await loadPartner(r.agent.id);
          if (!creation) await ui.closeSheet();
          navigateAfter = r.agent.id;
          return;
        } else if (type === "model") {
          const params = f.querySelector("[name=live_params]")
            ? JSON.parse(get("live_params"))
            : p._runtime.params;
          const capabilities = f.querySelector("[name=live_capabilities]")
            ? JSON.parse(get("live_capabilities"))
            : p._runtime.capabilities;
          if (
            !params ||
            Array.isArray(params) ||
            typeof params !== "object" ||
            !capabilities ||
            Array.isArray(capabilities) ||
            typeof capabilities !== "object"
          )
            throw new Error("高级参数与能力必须为 JSON 对象");
          if(f.elements.context_window_mode){
            capabilities.context_window_mode=get('context_window_mode');
            if(capabilities.context_window_mode==='manual'){
              const value=Number(get('context_window_tokens'));
              if(!Number.isSafeInteger(value)||value<1||value>16777216)throw Error('上下文窗口须为1～16777216的正整数');
              capabilities.context_window_tokens=value;
            }else delete capabilities.context_window_tokens;
          }
          const t = Number(get("temperature"));
          if (!Number.isFinite(t) || t < 0 || t > 2)
            throw new Error("温度须为 0～2");
          await updateRuntime(p, {
            params: {
              ...params,
              temperature: t,
              stream: f.elements.stream?.checked ?? params.stream,
            },
            capabilities: {
              ...capabilities,
            },
          });
          await api("/agents/" + enc(p.id) + "/profile", {
            method: "PATCH",
            body: { about: get("about") },
          });
        } else if (type === "live-provider") {
          try {
            await api("/provider-connections", {
              method: "POST",
              body: {
                provider: get("tts_provider") || "openai-compatible",
                name: get("name"),
                base_url: get("url"),
                api_key: get("key"),
              },
            });
          } finally {
            f.elements.key.value = "";
          }
          await ui.closeSheet();
          if (window.YanlanNative) await loadResources();
          else if (!window.YanlanTheme?.inline.active()) await refreshProviders();
          ui.render();
          return;
        } else if (type === "provider" || type === "server")
          throw new Error("请使用真实连接管理表单");
        else throw new Error("该操作尚未接线，不会写入示例数据");
        if (p) await loadPartner(p.id, window.YanlanNative ? "tools" : type);
        ui.clearDirty();
        if (type === "live-emoji") {
          await ui.closeSheet();
          ui.render();
        } else {
          const status = f.querySelector(".saved");
          if (status) status.textContent = "已保存到服务器";
        }
      }, f);
      if (navigateAfter) {
        const target = { pid: navigateAfter };
        if (creation) await creation.complete("basic", target);
        else await ui.go("basic", target);
      }
    } catch (e) {
      const status = f.querySelector(".saved,[role=status]");
      if (status) status.textContent = "未全部保存，请检查并重试";
      report(e);
    } finally { creation?.release(); }
  }
  async function avatarUpload(input, target) {
    const owner =
      input.dataset.liveAvatarTarget ||
      (target?.kind === "profile" ? "profile" : target?.id);
    if (!owner) return;
    const file = input.files?.[0];
    if (!file) return;
    if (
      !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
      file.size > 2 * 1024 * 1024
    ) {
      report(new Error("请选择 2MB 以内的 PNG、JPEG 或 WebP"));
      return;
    }
    input.disabled = true;
    try {
      const data = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(",")[1]);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
      const a = (
        await api("/avatar-assets", {
          method: "POST",
          body: {
            data_base64: data,
            mime_type: file.type,
            original_name: file.name,
          },
        })
      ).avatar_asset;
      if (owner !== "gallery")
        await api(
          owner === "profile"
            ? "/me/avatar"
            : "/agents/" + enc(owner) + "/avatar",
          {
            method: "PUT",
            body: { avatar_asset_id: a.id },
          },
        );
      await loadResources();
      await ui.closeSheet();
      ui.render();
    } catch (e) {
      report(e);
    } finally {
      input.disabled = false;
      input.value = "";
    }
  }
  async function uploadAttachment(file) {
    if (!file) return;
    const cid = ui.route().cid,
      data = new FormData();
    let limits;
    try { limits = (await api("/attachments/limits")).limits; }
    catch (error) { if (error.status !== 404) throw error; } // Older backends remain usable.
    if (Number.isFinite(file.size) && limits && file.size > limits.max_file_bytes)
      throw new Error(`文件超过服务器上限 ${(limits.max_file_bytes / 1024 / 1024).toFixed(1)} MiB，请缩小文件`);
    data.append("file", file);
    pendingStatus("附件上传中…");
    let r;
    try { r = file.nativeFileId ? await window.YanlanNative.uploadAttachment(file.nativeFileId) : await api("/attachments", {
      method: "POST",
      headers: { "Idempotency-Key": crypto.randomUUID() },
      signal: AbortSignal.timeout(5 * 60 * 1000),
      body: data,
    }); } catch (error) { if (error.status === 413 && (!error.message || /上传失败|413|请求体/.test(error.message))) error.message = "上传被大小或图片像素限制拒绝（413），请缩小文件后重试";diag?.event("file.failed", { category: "file", severity: "error", path: "/attachments", status: error.status,code:error.code,source:error.status ? "backend" : "frontend" });throw error; }
    uploads.set(cid, [...(uploads.get(cid) || []), r.attachment]);
    ui.notice("附件已上传；发送时会按模型能力读取，不能读取的保留为占位信息");
    await rendered(ui.route());
  }
  async function send(content) {
    const cid = ui.route().cid;
    if (window.YanlanNative && !authenticated) {state.drafts[cid] = content;window.YanlanNative.saveDraft(cid,content);ui.notice("草稿已保存在本机，请连接云端后手动发送");return;}
    if (!cid || flows.has(cid)) return;
    if (lastTurnUI?.busy.has(cid)) {
      ui.notice("请等待这一轮修改保存完成");
      return;
    }
    const attempt=attempts.get(cid);
    if (attempt) {
      if (attempt.message) {
        const draft = state.drafts[cid];
        if (needsReplyCheck(attempt)) await confirmSavedReply(attempt);
        if (!authenticated || ui.route().cid !== cid || state.drafts[cid] !== draft) return;
        if (flows.has(cid)) { ui.notice("上一条消息正在回复，草稿已保留"); return; }
        if (attempts.get(cid) === attempt) {
          if (!attempt.generationRequested && content === attempt.content) await submitAttempt(attempt);
          else { pendingReplyNote(attempt); ui.notice("上一条消息已保存，请先等待回复确认或重试本轮回复"); }
          return;
        }
        // A tab restored from an older client may still show the saved text.
        if (attempts.has(cid) || (attempt.signature && content === attempt.content)) return;
      } else {
        ui.notice("正在核对上次消息是否已保存");
        await submitAttempt(attempt);
        return;
      }
    }
    const list = uploads.get(cid) || [];
    if (!content && !list.length) return;
    const stickerBindings = window.YanlanStickers?.consumeDraftBindings?.(cid, content) || [];
    attempts.set(cid, {
      cid,
      content,
      attachment_ids: list.map((a) => a.id),
      sticker_bindings: stickerBindings,
      createdAt: Date.now(),
      messageKey: crypto.randomUUID(),
      generationKey: crypto.randomUUID(),
    });
    await submitAttempt(attempts.get(cid));
  }
  async function submitAttempt(current) {
    const cid = current.cid, content = current.content, epoch = sessionEpoch;
    if (flows.has(cid)) return;
    if (!Number.isFinite(current.createdAt) || Date.now() - current.createdAt > 23 * 3600000)
      throw new Error("这次发送结果待核对，已超过安全重试窗口；请先查看会话记录，不会自动重发");
    const c = state.conversations.find(c => c.id === cid);
    const optimisticId = "sending-" + current.messageKey;
    if (c && !current.message && !c.messages.some(m => m.id === optimisticId))
      c.messages.push({ id: optimisticId, role: "user", text: content, thought: "", createdAt: new Date(current.createdAt).toISOString(), delivery: "sending", attachments: uploads.get(cid) || [], stickerSegments: window.YanlanStickers?.buildOptimisticSegments?.(content, current.sticker_bindings) });
    const clearComposer = !current.message && (!state.drafts[cid] || state.drafts[cid].trim() === content);
    if (clearComposer) state.drafts[cid] = "";
    const flow = { cid, id: null, cancel: !!current.cancelRequested, lastSeq: 0, phase: "sending" };
    flows.set(cid, flow);
    if (ui.route().cid === cid) {
      const list = typeof document !== "undefined" ? document.getElementById("messages") : null;
      if (list && typeof ui.paint === "function") {
        const ta = document.querySelector('.composer textarea[name="message"]');
        if (ta && clearComposer) {
          ta.value = "";
          ta.style.height = "auto";
        }
        ui.setGeneration({ cid, phase: "sending" });
        ui.paint(cid, optimisticId);
        decorateChat(cid, optimisticId);
        list.scrollTop = list.scrollHeight;
        pendingStatus("发送中…");
      } else {
        ui.setGeneration({ cid, phase: "sending" });
        ui.render();
        pendingStatus("发送中…");
      }
    }
    try {
      if (!current.message) await saveAttempt();
      if (!current.message)
        current.message = (
          await api("/conversations/" + enc(cid) + "/messages", {
            method: "POST",
            headers: { "Idempotency-Key": current.messageKey },
            body: {
              content,
              attachment_ids: current.attachment_ids,
              ...(current.sticker_bindings?.length ? { sticker_bindings: current.sticker_bindings } : {}),
            },
          })
        ).message;
      if (epoch !== sessionEpoch || !authenticated) return;
      window.YanlanNative?.triggerUsageSync?.("message_send");
      if (clearComposer && !state.drafts[cid]) window.YanlanNative?.saveDraft?.(cid, "");
      if (c && current.message) {
        const optimisticIndex = c.messages.findIndex((m) => m.id === optimisticId);
        const mapped = mapMessage(current.message);
        if (optimisticIndex >= 0) {
          c.messages[optimisticIndex] = mapped;
        } else if (!c.messages.some((m) => m.id === mapped.id)) {
          c.messages.push(mapped);
        }
      }
      const remaining = (uploads.get(cid) || []).filter(a => !current.attachment_ids.includes(a.id));
      if (remaining.length) uploads.set(cid, remaining);
      else uploads.delete(cid);
      if (ui.route().cid === cid) {
        const list = typeof document !== "undefined" ? document.getElementById("messages") : null;
        const optArticle = list?.querySelector?.(`article[data-message="${optimisticId}"]`);
        if (optArticle && current.message) {
          optArticle.dataset.message = current.message.id;
          if (typeof ui.paint === "function") ui.paint(cid, current.message.id);
          decorateChat(cid, current.message.id);
        } else if (list && current.message && typeof ui.paint === "function") {
          ui.paint(cid, current.message.id);
          decorateChat(cid, current.message.id);
        } else {
          ui.render();
        }
      }
      if (flow.cancel) {
        await saveAttempt();
        const cancelled = await api("/conversations/" + enc(cid) + "/messages/" + enc(current.message.id) + "/cancel-send", { method: "POST", body: {} });
        if (epoch !== sessionEpoch || !authenticated) return;
        if (cancelled.generation_id) {
          flow.id = cancelled.generation_id;
          attempts.delete(cid);
          saveAttempt();
          await stopFlow(flow);
          return;
        }
        await loadChat(cid);
        if (epoch !== sessionEpoch || !authenticated) return;
        flows.delete(cid);
        if (ui.route().cid === cid) {
          ui.setGeneration(null);
          ui.render();
          ui.notice(cancelled.cancelled ? "消息已保留，已取消回复" : "已核对已有回复状态");
        }
        attempts.delete(cid);
        saveAttempt();
        return;
      }
      current.generationRequested = true;
      try { await saveAttempt(); }
      catch (error) { current.generationRequested = false; throw error; }
      flow.phase = "confirming";
      if (ui.route().cid === cid) pendingStatus("消息已保存，正在等待回复确认…");
      const r = await api("/conversations/" + enc(cid) + "/generations", {
        method: "POST",
        signal: AbortSignal.timeout(90000),
        headers: { "Idempotency-Key": current.generationKey },
        body: { message_ids: [current.message.id] },
      });
      if (epoch !== sessionEpoch || !authenticated) return;
      if(ui.route().cid===cid&&r.generation.runtime_snapshot?.cc?.rebuildReason)ui.notice("配置已更新：已为当前聊天重建 Claude Session，并按预算恢复可用历史；未保存的原生细节无法补造");
      flow.id = r.generation.generation_id;
      flow.phase = "running";
      // The server's last-turn CAS state is still authoritative. Refresh only
      // this small DTO in parallel; never block the SSE handshake on history.
      if (state.partners.find(p => p.id === c?.partner)?._runtime?.runtime_type !== "external") {
        void api("/conversations/" + enc(cid) + "/last-turn").then(turn => {
          if (epoch !== sessionEpoch || flows.get(cid) !== flow || flow._finishing || turn.message_id !== current.message.id) return;
          turns.set(cid, turn);
          if (ui.route().page === "chat" && ui.route().cid === cid)
            lastTurnUI?.bind(document.querySelector("#app"), turn, cid);
        }).catch(report);
      }
      attempts.delete(cid);
      saveAttempt();
      if (ui.route().cid === cid) {
        ui.setGeneration({ cid, id: flow.id, phase: flow.phase });
        const list = typeof document !== "undefined" ? document.getElementById("messages") : null;
        if (list) {
          document.querySelectorAll?.(".live-uploads")?.forEach((n) => n.remove());
          pendingStatus("正在回复，点 × 停止");
        } else {
          ui.render();
        }
      }
      void savePreferences({ active: { [cid]: flow.id } }).catch(report);
      if (flow.cancel) await stopFlow(flow);
      if (flows.get(cid) === flow) void follow(flow).catch(report);
    } catch (e) {
      diag?.event("message.failed", { category: "message", severity: "error", generationId: flow.id, status: e.status, code: e.code });
      if (epoch !== sessionEpoch || !authenticated) return;
      flows.delete(cid);
      const optimistic = c?.messages.find(m => m.id === optimisticId);
      if (optimistic) {
        if (e.status >= 400 && e.status < 500 && !current.message) c.messages = c.messages.filter(m => m.id !== optimisticId);
        else optimistic.delivery = "unconfirmed";
      }
      if (e.status >= 400 && e.status < 500 && e.code !== "generation_in_progress") {
        current.generationRequested = false;
        saveAttempt();
      }
      if (!current.message && !state.drafts[cid]) {
        state.drafts[cid] = current.content;
        window.YanlanNative?.saveDraft?.(cid, current.content);
      }
      if (ui.route().cid === cid) {
        ui.setGeneration(null);
        ui.render();
        if (current.message) pendingReplyNote(current);
        else pendingStatus("发送未确认，草稿已保留");
        if (!current.message || !e.outcomeUnknown) report(e);
      }
    }
  }
  async function regenerateTurn(cid, body, key) {
    const prior = flows.get(cid);
    if (prior && !prior.id) throw new Error("消息正在提交，请稍后再编辑");
    // Reserve the composer while the backend verifies and aborts the old generation.
    const reservation = {
      cid,
      id: null,
      lastSeq: 0,
      phase: "sending",
      cancel: false,
    };
    prior?.controller?.abort();
    flows.set(cid, reservation);
    ui.setGeneration({ cid, phase: "sending" });
    ui.render();
    try {
      const result = await api(
        "/conversations/" + enc(cid) + "/last-turn/generate",
        { method: "POST", headers: { "Idempotency-Key": key }, body, signal:AbortSignal.timeout(90000) },
      );
      prior?.controller?.abort();
      reservation.id = result.generation.generation_id;
      reservation.phase = "running";
      await loadChat(cid).catch(report);
      if (ui.route().cid === cid) ui.setGeneration({ cid, id: reservation.id, phase: reservation.phase });
      void savePreferences({ active: { [cid]: reservation.id } }).catch(report);
      if (reservation.cancel) await stopFlow(reservation);
      if (flows.get(cid) === reservation)
        void follow(reservation).catch(report);
    } catch (error) {
      if (flows.get(cid) === reservation) flows.delete(cid);
      // Reload authoritative state. Do not create another message or generation on error.
      await loadChat(cid).catch(() => {});
      if (prior?.id) {
        const snapshot = await api("/generations/" + enc(prior.id)).catch(
          () => null,
        );
        if (snapshot && !terminal.has(snapshot.generation.status)) {
          const restored = { ...prior, reading: false, controller: null };
          flows.set(cid, restored);
          void follow(restored).catch(report);
        }
      }
      if (ui.route().cid === cid)
        ui.setGeneration(
          flows.has(cid) ? { cid, id: flows.get(cid).id } : null,
        );
      throw error;
    }
  }
  async function stopFlow(f) {
    if (!f.id) return;
    f.phase = "stopping";
    if (ui.route().cid === f.cid) pendingStatus("正在停止…");
    try {
      await api("/generations/" + enc(f.id) + "/abort", {
        method: "POST",
        body: {},
      });
      await finish(f);
    } catch (e) {
      f.phase = "running";
      pendingStatus("停止尚未确认，可重试");
      throw e;
    }
  }
  async function stop() {
    const f = flows.get(ui.route().cid);
    if (!f || f.phase === "stopping") return;
    f.cancel = true;
    if (!f.id && attempts.has(f.cid)) {
      attempts.get(f.cid).cancelRequested = true;
      saveAttempt();
    }
    if (f.id) await stopFlow(f);
    else pendingStatus("正在取消发送后的生成…");
  }
  async function finish(f) {
    const snapshot = (await api("/generations/" + enc(f.id))).generation;
    if (!terminal.has(snapshot.status)) {
      return false;
    }
    if (flows.get(f.cid) !== f) return true;
    if (!f.diagnosticTerminal) { diag?.event(snapshot.status === "failed" ? "generation.failed" : snapshot.status === "aborted" || snapshot.status === "cancelled" ? "generation.aborted" : "generation.completed", { category:"generation",severity:snapshot.status === "failed" ? "error" : "info",generationId:f.id,seq:f.lastSeq,code:snapshot.error?.code,source:"backend" });f.diagnosticTerminal = true; }
    f._finishing = true;
    flushStreamPaints();
    f.controller?.abort();
    flows.delete(f.cid);
    const outputs = snapshot.output_messages || [];
    const conversation = state.conversations.find(c => c.id === f.cid);
    const messages = conversation?.messages || [];
    const visible = ui.route().page === "chat" && ui.route().cid === f.cid;
    if (visible) ui.setGeneration(null);
    let appendedMissing = false;
    for (const output of outputs) {
      const finalOutput = output === outputs.at(-1);
      let message = messages.find(m => m.id === output.message_id);
      if (!message && conversation && output.role === "assistant" && (output.content || finalOutput)) {
        message = {
          id: output.message_id,
          role: "assistant",
          text: output.content || "",
          thought: "",
          createdAt: output.created_at ?? null,
          generationId: finalOutput ? f.id : null,
          usage: finalOutput ? snapshot.usage : null,
          seq: Number.isSafeInteger(output.conversation_seq) ? output.conversation_seq : undefined,
          streaming: false,
        };
        messages.push(message);
        appendedMissing = true;
        if (visible && typeof ui.paint === "function") ui.paint(f.cid, message.id);
      }
      if (!message || message.role !== "assistant") continue;
      message.streaming = false;
      message.generationId = finalOutput ? f.id : null;
      message.usage = finalOutput ? snapshot.usage : null;
      message.createdAt = output.created_at ?? message.createdAt;
      if (Number.isSafeInteger(output.conversation_seq)) {
        message.seq = output.conversation_seq;
      }
      if (typeof output.content === "string" && !message.text) {
        message.text = output.content;
      }
      if (visible) decorateChat(f.cid, message.id);
    }
    for (const [apId, ap] of pendingApprovals) {
      if (ap.generation_id === f.id || ap.generation_id === snapshot.generation_id) {
        pendingApprovals.delete(apId);
      }
    }
    if (visible) renderMcpApprovalBanner(f.cid);
    const turn = turns.get(f.cid);
    const version = turn?.versions?.find(v => v.generation_id === f.id);
    if (version && turn.selected_generation_id === f.id) {
      version.output_message_ids = outputs.map(output => output.message_id);
      version.status = snapshot.status;
    }
    if (visible) {
      const list = document.getElementById("messages");
      if (version && turn.selected_generation_id === f.id && list?.dataset.cid === f.cid) {
        lastTurnUI?.bind(list, turn, f.cid);
      }
      if (appendedMissing) window.YanlanNewMessages?.rendered(ui.route());
      if (snapshot.error)
        ui.notice(
          snapshot.error.user_message || "本次回复失败，已保留服务器记录",
        );
      if (snapshot.usage) pendingStatus("回复已结束 · 用量以服务器记录为准");
    }
    void savePreferences({ active: { [f.cid]: null } }).catch(report);
    await refreshChatMessages(f.cid, f.id).catch(report);
    return true;
  }
  let streamPaintRaf = null;
  const pendingStreamPaints = new Map();
  function flushStreamPaints() {
    if (streamPaintRaf) {
      cancelAnimationFrame(streamPaintRaf);
      streamPaintRaf = null;
    }
    if (!ui || !pendingStreamPaints.size) return;
    const batches = [...pendingStreamPaints.entries()];
    pendingStreamPaints.clear();
    for (const [targetCid, mids] of batches) {
      if (mids.has(null)) {
        ui.paint(targetCid);
      } else {
        for (const mid of mids) {
          ui.paint(targetCid, mid);
        }
      }
    }
  }
  function scheduleStreamPaint(cid, messageId = null, immediate = false) {
    if (!ui || !cid) return;
    let mids = pendingStreamPaints.get(cid);
    if (!mids) {
      mids = new Set();
      pendingStreamPaints.set(cid, mids);
    }
    mids.add(messageId || null);
    if (immediate) {
      flushStreamPaints();
      return;
    }
    if (streamPaintRaf) return;
    streamPaintRaf = requestAnimationFrame(() => {
      streamPaintRaf = null;
      flushStreamPaints();
    });
  }
  function processEvent(f, event, data, id) {
    if (flows.get(f.cid) !== f) return;
    if (id && Number(id) <= f.lastSeq) return;
    if (id) f.lastSeq = Number(id);
    if (["generation.completed", "generation.error", "generation.aborted"].includes(event)) diag?.event(event === "generation.error" ? "generation.failed" : event, { category: "generation", severity: event === "generation.error" ? "error" : "info", generationId: f.id, seq: f.lastSeq,completion:data.completion_diagnostics,diagnostic:data.diagnostic,code:data.error?.code || data.code,source:"backend" });
    if (["generation.completed", "generation.error", "generation.aborted"].includes(event)) f.diagnosticTerminal = true;
    if (event === "tool.started" && (data.tool_kind === "mcp" || data.mcp_server_id)) { f.diagnosticMcpCalls ??= new Set();f.diagnosticMcpCalls.add(data.tool_call_id); }
    if (event === "tool.completed" && (data.is_error || data.error || data.status === "failed")) { const mcp = f.diagnosticMcpCalls?.has(data.tool_call_id);diag?.event(mcp ? "mcp.failed" : "tool.failed", { category: mcp ? "mcp" : "tool", severity: "error", generationId: f.id, seq: f.lastSeq,code:data.error?.code || data.error_code || (mcp ? "mcp_error" : "tool_error"),source:"backend" }); }
    const c = state.conversations.find((c) => c.id === f.cid);
    if (!c) return;
    let m = data.message_id && c.messages.find((m) => m.id === data.message_id);
    if (
      [
        "message.started",
        "text.delta",
        "reasoning.delta",
        "message.completed",
      ].includes(event) &&
      data.message_id
    ) {
      if (!m) {
        m = { id: data.message_id, role: "assistant", text: "", thought: "", generationId: f.id, streaming: true };
        c.messages.push(m);
      }
      m.streaming = event !== "message.completed";
      if(data.segments)m.voiceSegments=data.segments;
      if(data.sticker_segments)m.stickerSegments=data.sticker_segments;
      if (event === "text.delta") {
        f.texts ??= {};
        f.texts[data.message_id] =
          typeof data.content === "string"?data.content:(f.texts[data.message_id] || "") + (data.delta || "");
        m.text = f.texts[data.message_id];
      }
      if (event === "reasoning.delta") {
        f.thoughts ??= {};
        f.thoughts[data.message_id] =
          (f.thoughts[data.message_id] || "") + (data.delta || "");
        m.thought = f.thoughts[data.message_id];
      }
      if (event === "message.completed" && typeof data.content === "string")
        m.text = data.content;
      if (typeof scheduleStreamPaint === "function") {
        scheduleStreamPaint(f.cid, data.message_id, event === "message.completed");
      } else {
        ui.paint(f.cid, data.message_id);
      }
    }
    if(event==='tool.completed'&&data.result?.invitation_message_id){
      const invitationId=data.result.invitation_message_id,epoch=sessionEpoch;
      void api('/conversations/'+enc(f.cid)+'/messages?limit=100').then(result=>{
        if(epoch!==sessionEpoch||!authenticated)return;
        const invitation=result.messages?.find(m=>m.id===invitationId&&m.source_event?.kind==='reading_invitation');
        const current=state.conversations.find(c=>c.id===f.cid);
        if(invitation&&current&&!current.messages.some(m=>m.id===invitation.id)){
          current.messages.push(mapMessage(invitation));
          if (typeof scheduleStreamPaint === "function") scheduleStreamPaint(f.cid, invitation.id, true);
          else ui.paint(f.cid, invitation.id);
        }
      }).catch(()=>{});
    }
    if (event.startsWith("tool.") && ui.route().cid === f.cid)
      pendingStatus(
        event === "tool.completed"
          ? "工具已返回，继续回复…"
          : "正在调用工具：" + (data.tool_name || ""),
      );
    if (["message.started", "reasoning.delta", "text.delta", "generation.started"].includes(event) && f.phase !== "stopping") {
      if (event === "text.delta" && data.delta) f.phase = "replying";
      else if (f.phase !== "replying") f.phase = "thinking";
      if (ui.route().cid === f.cid) ui.setGeneration({cid:f.cid,id:f.id,phase:f.phase});
    }
    if (event === "generation.started" && data.input_attachments?.some(a=>a.processing_mode==='placeholder') && ui.route().cid===f.cid)
      ui.notice("部分附件未提供给模型读取，已用附件占位信息继续对话");
    if (event === "tool.approval_required") {
      if (data.kind === "mcp_elicitation") {
        showMcpApprovalSheet(data, f.cid);
      } else {
        ui.showSheet(
          "助手申请更换头像",
          `<p>是否允许本次头像更换？此许可只作用于这一次调用。</p><button data-action="live-approve" data-id="${esc(data.approval_id)}" data-decision="allow_once">允许一次</button><button data-action="live-approve" data-id="${esc(data.approval_id)}" data-decision="deny">拒绝</button>`,
        );
      }
    }
  }
  async function pollEvents(f) {
    let failures = 0;
    diag?.event("sse.recovering", { category: "sse", generationId: f.id, seq: f.lastSeq });
    let recovered = false;
    while (flows.get(f.cid) === f) {
      try {
        const page = await api(
          "/generations/" +
            enc(f.id) +
            "/events?after_seq=" +
            f.lastSeq +
            "&limit=100",
        );
        if (flows.get(f.cid) !== f) return;
        if (!recovered) { diag?.event("sse.recovered", { category: "sse", generationId: f.id, seq: f.lastSeq });recovered = true; }
        for (const e of page.events)
          processEvent(f, e.type, e.payload, String(e.seq));
        failures = 0;
        if (!page.has_more && terminal.has(page.status)) {
          if (await finish(f)) return;
        }
        if (page.has_more) continue;
      } catch (error) {
        if (++failures >= 4) {
          if (!authenticated || error.status === 401 || error.status === 403 || error.status === 404) throw error;
          if (ui.route().cid === f.cid) {
            ui.setGeneration({ cid: f.cid, id: f.id, phase: f.phase });
            pendingStatus("网络中断，正在找回原回复；请勿重复发送");
          }
        }
      }
      await new Promise((r) =>
        setTimeout(r, failures ? Math.min(3000, failures * 750) : 750),
      );
    }
  }
  async function follow(f) {
    if (!f?.id || f.reading) return;
    f.reading = true;
    try {
      if (location.hostname.endsWith(".trycloudflare.com") || f.polling) {
        await pollEvents(f);
        return;
      }
      for (let tries = 0; tries < 4 && flows.get(f.cid) === f; tries++) {
        // The stream replays persisted events, including a terminal event.
        // A snapshot first delays the handshake by a full network round trip.
        f.controller = new AbortController();
        let received = false, lastReceived = Date.now();
        diag?.event(tries ? "sse.recovering" : "sse.connecting", { category: "sse", generationId: f.id, seq: f.lastSeq, retry: tries });
        const watchdog = setInterval(() => {
          // The server heartbeat is 15 seconds. Allow a heartbeat interval
          // plus transit time for the first frame as well as subsequent ones.
          if (Date.now() - lastReceived > 20000) {
            diag?.event("sse.interrupted", { category: "sse", severity: "error", generationId: f.id, seq: f.lastSeq, phase: "unknown" });
            f.polling = true;
            f.controller?.abort();
          }
        }, 500);
        try {
          const r = await fetch(
            "/api/v1/generations/" + enc(f.id) + "/stream",
            {
              credentials: "same-origin",
              cache: "no-store",
              headers: f.lastSeq ? { "Last-Event-ID": String(f.lastSeq) } : {},
              signal: f.controller.signal,
            },
          );
          if (r.status === 401) {
            try { await api("/auth/session"); }
            catch (error) {
              if (error.status === 401 && window.YanlanNative) {
                authenticated = false;
                window.YanlanNative.status(false);
                void nativeReconnect(true).then(() => recoverConnection()).catch(report);
              }
              throw error;
            }
            throw Object.assign(new Error("回复流认证失败，请重新连接"), {status:401});
          }
          if ([403,404].includes(r.status)) throw Object.assign(new Error("当前会话无法读取该回复"), {status:r.status});
          if (!r.ok) { diag?.event("sse.interrupted", { category: "sse", severity: "error", generationId: f.id, status: r.status, seq: f.lastSeq });throw new Error("回复流暂时不可用"); }
          lastReceived = Date.now();
          const reader = r.body.getReader(),
            decoder = new TextDecoder();
          let buffer = "";
          readStream: while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!received) {
              diag?.event(tries ? "sse.recovered" : "sse.connected", { category: "sse", generationId: f.id, seq: f.lastSeq });
              void recoverPendingApprovals(f.cid, f.id);
            }
            received = true;
            lastReceived = Date.now();
            buffer += decoder.decode(value, { stream: true });
            buffer = buffer.replace(/\r\n/g, "\n");
            let end;
            while ((end = buffer.indexOf("\n\n")) >= 0) {
              const frame = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              let event = "",
                id = "",
                data = [];
              for (const line of frame.split("\n")) {
                if (line.startsWith("event:")) event = line.slice(6).trim();
                if (line.startsWith("id:")) id = line.slice(3).trim();
                if (line.startsWith("data:"))
                  data.push(line.slice(5).trimStart());
              }
              if (data.length) {
                const payload = JSON.parse(data.join("\n"));
                processEvent(f, event, payload, id);
                if (/^generation\.(completed|aborted|error)$/.test(event)) {
                  if (await finish(f)) return;
                  f.polling = true;
                  f.controller.abort();
                  break readStream;
                }
              }
            }
          }
        } catch (e) {
          if ([401,403,404].includes(e.status)) {
            if (flows.get(f.cid) === f) {
              flows.delete(f.cid);
              if (ui.route().cid === f.cid) ui.setGeneration(null);
            }
            throw e;
          }
          if (e.name === "AbortError" && !f.polling) return;
          diag?.event("sse.interrupted", { category: "sse", severity: "error", generationId: f.id, seq: f.lastSeq, phase: "unknown" });
        } finally {
          clearInterval(watchdog);
        }
        if (f.polling) {
          await pollEvents(f);
          return;
        }
        if (await finish(f)) return;
        diag?.event("sse.recovering", { category: "sse", generationId: f.id, seq: f.lastSeq, retry: tries + 1 });
        pendingStatus("回复连接中断，正在按事件序号恢复…");
        await new Promise((r) => setTimeout(r, 500 * (tries + 1)));
      }
      if (flows.get(f.cid) === f) {
        f.polling = true;
        await pollEvents(f);
      }
    } catch (error) {
      if (flows.get(f.cid) === f && authenticated &&
          ![401, 403, 404].includes(error.status)) {
        f.polling = true;
        await pollEvents(f);
      } else throw error;
    } finally {
      f.reading = false;
      if ([...attempts.values()].some(a => needsReplyCheck(a) && (!flows.has(a.cid) || flows.get(a.cid).id)))
        setTimeout(() => void recoverConnection(), 0);
    }
  }
  async function rendered(route, inlineRoot) {
    if (!inlineRoot) {
      if(route.page==="sessions")refreshSessions();
      window.YanlanNative?.onRendered?.(route);
      window.YanlanNewMessages?.rendered(route);
      if (window.YanlanTheme?.owns(route.page)) return;
    }
    if (!authenticated) {if(route.page==='chat'){const appRoot=document.querySelector('#app');window.YanlanVoiceInput?.mount(appRoot,{cid:route.cid,epoch:sessionEpoch,api,notice:ui.notice,live:window.YanlanDiaryLive});window.YanlanStickers?.mount(appRoot,{cid:route.cid,epoch:sessionEpoch,api,notice:ui.notice,live:window.YanlanDiaryLive});window.YanlanCall?.mount(appRoot,{cid:route.cid,pid:route.pid,epoch:sessionEpoch,api,ui,notice:ui.notice,live:window.YanlanDiaryLive});window.YanlanComposerPet?.mount?.(appRoot,{cid:route.cid,character:state.composerPet});}return;}
    const p = state.partners.find((p) => p.id === route.pid),
      root =
        inlineRoot || document.querySelector("#app main") ||
        document.querySelector("#app .conversation");
    if (route.page === "home") {
      const time = document.querySelector(".home-time");
      if (time)
        time.innerHTML =
          usageTracker?.label() ||
          "今天在檐岚 <small>正在读取使用时长…</small>";
    }
    if(["wakeups","wakeup-detail","wakeup-history","wakeup-run"].includes(route.page)){
      const target=root.querySelector('[data-wakeup-root]'),host={api,ui};
      if(!window.YanlanWakeup)throw Error('唤醒界面未加载，请刷新');
      if(route.page==='wakeups')await window.YanlanWakeup.list(target,route.pid,host);
      if(route.page==='wakeup-detail')await window.YanlanWakeup.detail(target,route.pid,route.wid,host);
      if(route.page==='wakeup-history')await window.YanlanWakeup.runs(target,route.pid,route.wid,host);
      if(route.page==='wakeup-run')await window.YanlanWakeup.record(target,route.pid,route.wid,host);
    }
    if(["rotation-tasks","rotation-detail","rotation-runs","memory-lake"].includes(route.page)){
      const target=root.querySelector('[data-rotation-root]'),host={api,ui};
      if(!window.YanlanRotation)throw Error('上下文轮换界面未加载，请刷新页面');
      const method={"rotation-tasks":"list","rotation-detail":"detail","rotation-runs":"runs","memory-lake":"lake"}[route.page];
      await window.YanlanRotation[method](target,route.pid,host);
    }
    if(route.page==="partner"||route.page==="memory"){
      void api('/agents/'+encodeURIComponent(route.pid)+'/memory-review?limit=1').then(data=>{
        if(!root.isConnected)return;
        if(data.pending_count){const entry=root.querySelector('[data-action="memory"], [data-action="zone"][data-id="lake"]');if(entry){const badge=document.createElement('small');badge.textContent=' · 待审核 '+data.pending_count;entry.append(badge);}}
      }).catch(()=>undefined);
    }
    if(['reading','reading-settings','reading-bindings','reading-select','reading-reader'].includes(route.page)){const target=root.querySelector('[data-reading-root]'),host={api,ui};if(!window.YanlanReading)throw Error('书房尚未加载，请刷新');if(route.page==='reading')await window.YanlanReading.shelf(target,host);if(route.page==='reading-settings')await window.YanlanReading.settings(target,host);if(route.page==='reading-bindings')await window.YanlanReading.bindings(target,host);if(route.page==='reading-select')await window.YanlanReading.selectBinding(target,route,host);if(route.page==='reading-reader')await window.YanlanReading.reader(target,route,host);}
    if (["skills","skill-detail","partner-skills"].includes(route.page)) {
      const target=root.querySelector('[data-skills-root]');
      if(!window.YanlanSkills)throw new Error("Skill 界面未加载，请重新打开页面");
      const host={api,ui};
      if(route.page==="skills")await window.YanlanSkills.library(target,host);
      if(route.page==="skill-detail")await window.YanlanSkills.detail(target,route.sid,host);
      if(route.page==="partner-skills")await window.YanlanSkills.partner(target,route.pid,host);
    }
    if (route.page === "settings") {
      root.insertAdjacentHTML(
        "beforeend",
        '<button class="row" data-action="live-logout">退出当前设备登录</button>',
      );
    }
    if (route.page === "native-permissions") {
      if (!window.YanlanNative) {
        ui.go("settings");
        return;
      }
      const box = root.querySelector("[data-native-permissions]");
      if (box) {
        box.innerHTML =
          '<div class="permission-list"><div class="permission-row paper-switch-row"><span>读取屏幕使用时长</span><label class="switch"><span class="sr-only">读取屏幕使用时长</span><input type="checkbox" name="screen-usage" data-native-screen-usage></label></div></div>';
        window.YanlanPencilSwitch?.enhance(box);
        const input = box.querySelector("[data-native-screen-usage]");
        const syncInput = (s) => {
          if (!box.isConnected || !input) return;
          input.checked = Boolean(s?.enabled && s?.systemGranted);
          window.YanlanPencilSwitch?.sync(input);
        };
        input.onchange = async (event) => {
          event.stopPropagation();
          const wanted = input.checked;
          input.disabled = true;
          try {
            const res = await window.YanlanNative.setScreenUsageEnabled(wanted);
            syncInput(res);
            if (!wanted && res && res.remoteCleared === false) {
              ui.notice("已关闭本机采集，联网后将清除云端统计");
            }
          } catch (err) {
            input.checked = !wanted;
            window.YanlanPencilSwitch?.sync(input);
            ui.notice(err?.message || "原生权限更新未完成");
          } finally {
            if (box.isConnected) {
              input.disabled = false;
              window.YanlanPencilSwitch?.sync(input);
            }
          }
        };
        void window.YanlanNative.getScreenUsageState().then(syncInput).catch(() => {});
        const handle = window.YanlanNative.onUsageStateChange?.(syncInput);
        if (handle) {
          const observer = new MutationObserver(() => {
            if (!box.isConnected) {
              observer.disconnect();
              void handle.remove?.();
            }
          });
          observer.observe(root, { childList: true, subtree: true });
        }
      }
    }
    if(route.page==='gallery')root.querySelector('.fineprint').textContent='';
    if(route.page==='settings'||route.page==='account'){
      const info=root.querySelector('[data-application-info]');
      if(info){info.innerHTML=window.YanlanNative?'<button type="button" class="quiet" disabled>检查 APK 更新</button><p class="fineprint">在线 APK 更新尚未提供，请从受信任的私有构建下载。</p>':'<button class="quiet" type="button" data-pwa-install>安装 PWA</button><p class="fineprint" data-pwa-status></p><button class="quiet" disabled>检查更新</button><p class="fineprint">在线版本检查尚未提供。</p>';window.YanlanInstall?.refresh();}
    }
    if(route.page==='info'){
      root.innerHTML=window.YanlanNative?'<p>檐岚 Android Preview</p><button class="quiet" disabled>检查 APK 更新</button><p class="fineprint">在线 APK 更新尚未提供。</p>':'<section class="pwa-info"><img src="/pwa/icon-192.png" width="80" height="80" alt="檐岚手绘小屋图标"><button class="quiet" data-pwa-install>安装 PWA</button><p data-pwa-status class="fineprint"></p></section>';window.YanlanInstall?.refresh();
    }
    window.YanlanStatus?.paint();
    if(route.page==='memory-retrieval'){const target=root.querySelector('[data-memory-retrieval]');await window.YanlanDiaryResources.memorySettings(target,route.pid,{api,ui});await window.YanlanMemoryChecks.settings(target,route.pid,{api,ui});}
    if(route.page==='memory-todos')await window.YanlanMemoryChecks.todos(root.querySelector('[data-memory-todos]'),route.pid,{api,ui});
    if (route.page === "memory") {
      const settingsButton=document.createElement('button');settingsButton.type='button';settingsButton.className='row';settingsButton.textContent='记忆设置';settingsButton.onclick=()=>ui.go('memory-retrieval',{pid:route.pid});root.append(settingsButton);const todosButton=document.createElement('button');todosButton.type='button';todosButton.className='row';todosButton.textContent='记忆待办';todosButton.onclick=()=>ui.go('memory-todos',{pid:route.pid});root.append(todosButton);
      root
        .querySelectorAll(".memory-dots,.memory-pins,.social-graph,.muted")
        .forEach((n) => n.remove());
    }
    if (route.page === "local-tools") {
      const view = p?._localView;
      fileCreationRow(root,route.pid,view?.artifact);
      if (view?.rotation?.pending) {
        const result = await view.rotation.pending;
        if (!root.isConnected || p._localView !== view) return;
        view.rotation = result;
        if (result.error) {
          const retry = root.querySelector('[data-local-rotation] button');
          if (retry) { retry.textContent="读取失败，重试"; retry.disabled=false; retry.dataset.action="local-tools"; }
          return;
        }
      }
      if(window.YanlanRotation)await window.YanlanRotation.local(root,route.pid,{api,ui,view:view?.rotation});
      root
        .querySelectorAll('.resource-name small:not([role="status"])')
        .forEach((n) => n.remove());
      root.querySelector(":scope > .fineprint")?.remove();
    }
    if (route.page === "tools" || route.page === "local-tools") {
      if (!p?._runtime?.capabilities?.tools)
        root.insertAdjacentHTML(
          "afterbegin",
          '<p class="fineprint">当前模型尚未声明工具调用能力；已保存的伙伴授权不会改变。</p>',
        );
    }
    if (route.page === "model" && p?._runtime) {
      const f = root.querySelector("form"),
        r = p._runtime,
        details = f.querySelector("details"),
        manualWindow = r.capabilities?.context_window_mode === "manual" || (r.capabilities?.context_window_mode === undefined && !!r.capabilities?.context_window_tokens);
      details.innerHTML =
        '<summary>高级参数与能力</summary><label>上下文模式<select name="context_window_mode"><option value="auto" '+(!manualWindow?'selected':'')+'>自动（模型元数据）</option><option value="manual" '+(manualWindow?'selected':'')+'>手动窗口</option></select></label><label>上下文窗口 tokens<input name="context_window_tokens" type="number" min="1" max="16777216" step="1" placeholder="例如 32768、65536、131072" value="'+esc(r.capabilities?.context_window_tokens??'')+'"></label><p class="fineprint">自动使用模型元数据；未知时采用标明未验证的保守预算。手动值须符合真实接口能力，不会改变模型实际窗口。</p><label>模型参数 JSON<textarea name="live_params">' +
        esc(JSON.stringify(r.params || {}, null, 2)) +
        '</textarea></label><label>模型能力 JSON<textarea name="live_capabilities">' +
        esc(JSON.stringify(r.capabilities || {}, null, 2)) +
        "</textarea></label>";
      f.insertAdjacentHTML(
        "afterbegin",
        `<label class="switch">流式回复<input type="checkbox" name="stream" ${r.params?.stream !== false ? "checked" : ""}></label>`,
      );
      window.YanlanPencilSwitch.enhance(f);
    }
    if (route.page === "servers") {
      window.YanlanDiaryResources.servers(root, state.servers, serverSheetHost());
      root
        .querySelectorAll(".row small")
        .forEach(
          (n) =>
            (n.textContent = n.textContent.replace("示例连接", "共享连接")),
        );
    }
    if (document.documentElement.dataset.uiStyle === "physics" && ["server", "server-new"].includes(route.page)) {
      const target = state.servers.find(item => item.id === route.sid);
      const holder = document.createElement("div");
      root.append(holder);
      for (const previous of [...root.children]) {
        if (previous !== holder && !previous.classList.contains("physics-workspace-head")) previous.hidden = true;
      }
      if (route.page === "server" && !target) {
        holder.textContent = "该 MCP 连接不存在或已删除。";
        return;
      }
      await window.YanlanDiaryResources.openServerSheet({
        mode: target ? "edit" : "create", item: target, host: serverSheetHost(), targetEl: holder,
      });
      return;
    }
    if (route.page === "server") {
      const target = state.servers.find((s) => s.id === route.sid);
      await ui.go("servers");
      if (target) {
        await window.YanlanDiaryResources.openServerSheet({
          mode: "edit",
          item: target,
          host: serverSheetHost(),
        });
      }
      return;
    }
    if (route.page === "provider") {
      const item = state.providers.find((r) => r.id === route.rid);
      // Replace the prototype's form with the same diary page, never mount the old workbench.
      root.innerHTML = '<div class="diary-resource-editor"></div>';
      const editor = root.firstElementChild;
      const host = { api, ui, loadModels };
      await window.YanlanDiaryResources[route.page](editor, item, host);
    }

    window.YanlanVoice?.configure({api,ui});
    if (route.page === 'basic') {
      const connections = window.YanlanNative ? undefined : {
        provider_connections: state.providers.filter(r => r.id.startsWith('p:')).map(r => r._raw)
      };
      await window.YanlanVoice?.settings(root, route.pid, connections);
    }
    if(["function-models","function-model-editor"].includes(route.page)){const epoch=sessionEpoch;await window.YanlanDiaryResources.functionModels(root.querySelector("[data-function-models]"),{api,ui,isCurrent:()=>authenticated&&sessionEpoch===epoch&&ui.route()===route},route.function);}
    if (route.page === "storage") await window.YanlanDiaryResources.storage(root, {api,ui});
    if (inlineRoot) return;

    if(route.page==='chat')window.YanlanRecallPanels?.configure({api,notice:ui.notice,isCurrent:cid=>ui.route().page==='chat'&&ui.route().cid===cid,animate:ui.animatePanel,scope:article=>{
      if(article.classList.contains('call-record-message')||article.classList.contains('call-turn-continuation'))return null;
      const current=ui.route();if(current.page!=='chat')return null;
      const c=state.conversations.find(c=>c.id===current.cid);if(!c)return null;
      const m=c.messages.find(m=>m.id===article.dataset.message),f=flows.get(c.id);
      const waiting=article.hasAttribute('data-waiting');
      return {cid:c.id,gid:m?.generationId||(waiting?f?.id:null),mid:article.dataset.message,agentId:c.partner,
        pending:!!f&&(waiting||m?.generationId===f.id),reasoning:m?.thought||''};
    }});
    if (route.page === "chat") {
      decorateChat(route.cid);
      void api('/reading/parent/'+enc(route.cid)).then(data=>{if(!root.isConnected||!data.tasks?.length)return;root.querySelectorAll('.reading-main-card').forEach(n=>n.remove());const card=document.createElement('aside');card.className='reading-main-card';for(const task of data.tasks){const b=document.createElement('button');b.type='button';b.className='quiet reading-summary-link';b.textContent='共读 · '+task.title+' · '+({active:'进行中',queued:'等待阅读',closing:'正在收尾',summary_ready:'摘要待投递',error:'需要查看'}[task.status]||task.status);b.onclick=()=>ui.go('reading');card.append(b);}root.querySelector('.conversation')?.insertBefore(card,root.querySelector('.composer'));}).catch(()=>{});
      if(route.mid){const target=[...root.querySelectorAll('[data-message]')].find(n=>n.dataset.message===route.mid);if(target)requestAnimationFrame(()=>{target.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});target.tabIndex=-1;target.focus({preventScroll:true});});}
      const f = flows.get(route.cid);
      if (f) {
        ui.setGeneration({ cid: f.cid, id: f.id, phase: f.phase });
        if (f.id) void recoverPendingApprovals(route.cid, f.id);
      }
      renderMcpApprovalBanner(route.cid);
      const note = document.querySelector(".composer-note");
      if (note)
        note.textContent = f
          ? f.phase === "stopping"
            ? "正在停止…"
            : f.phase === "confirming" ? "消息已保存，正在等待回复确认…" : f.phase === "sending" ? "发送中…" : "正在回复，点 × 停止"
          : "";
      if (!f) pendingReplyNote(attempts.get(route.cid));
      window.YanlanVoiceInput?.mount(root,{cid:route.cid,epoch:sessionEpoch,api,notice:ui.notice,live:window.YanlanDiaryLive});
      window.YanlanStickers?.mount(root,{cid:route.cid,epoch:sessionEpoch,api,notice:ui.notice,live:window.YanlanDiaryLive});
      const pending = uploads.get(route.cid) || [];
      document.querySelectorAll(".live-uploads").forEach((n) => n.remove());
      if (pending.length) {
        const node = document.createElement("div");
        node.className = "live-uploads";
        for (const a of pending)
          node.insertAdjacentHTML(
            "beforeend",
            `<span>${esc(a.original_name)}<button data-action="live-remove-attachment" data-id="${esc(a.id)}" aria-label="移除附件">×</button></span>`,
          );
        document.querySelector(".composer").prepend(node);
      }
      window.YanlanCall?.mount(root,{cid:route.cid,pid:route.pid,epoch:sessionEpoch,api,ui,notice:ui.notice,live:window.YanlanDiaryLive});
      window.YanlanCall?.syncComposerButton?.();
      window.YanlanComposerPet?.mount?.(root,{cid:route.cid,character:state.composerPet});
    }
  }
  function attachmentLink(a, messageId="") {
    if (!/^\/api\/v1\/attachments\/[^/]+\/content$/.test(a.content_url || '')) return null;
    if(a.kind==='audio'||/^audio\//.test(a.mime_type||''))return window.YanlanVoiceInput?.attachment(a,{api,messageId})||null;
    const link=document.createElement('a');link.href=a.content_url;link.title=a.original_name||'附件';link.className='live-attachment';
    if(/^image\/(png|jpeg|gif|webp|avif)$/.test(a.mime_type||'')){
      link.target='_blank';link.rel='noopener';link.classList.add('image-attachment');
      const image=document.createElement('img');image.src=a.content_url;image.alt=a.original_name||'图片';image.loading='lazy';image.decoding='async';link.append(image);
    }else{
      link.download=a.original_name||'文件';link.classList.add('file-attachment');
      const filename=document.createElement('span');filename.textContent=a.original_name||'文件';
      const detail=document.createElement('small'),extension=(a.original_name||'').split('.').pop().toUpperCase(),bytes=Number(a.size_bytes);
      detail.textContent=extension+' · '+(bytes<1024?bytes+' B':(bytes/1024).toFixed(1)+' KiB')+' · 下载';link.append(filename,detail);
    }
    return link;
  }
  function decorateChat(cid, targetMessageId = null) {
    if (!authenticated || typeof document === "undefined") return;
    const root =
      document.querySelector("#app main") ||
      document.querySelector("#app .conversation");
    if (!root) return;
    const c = state.conversations.find((item) => item.id === cid);
    if (!c) return;
    const articleById = new Map();
    if (targetMessageId) {
      const targetArt = root.querySelector(`article[data-message="${targetMessageId}"]`);
      if (targetArt) articleById.set(targetMessageId, targetArt);
    } else {
      for (const a of root.querySelectorAll("article.message")) {
        if (a.dataset.message) articleById.set(a.dataset.message, a);
      }
    }
    const f = flows.get(cid);
    const messages = c.messages || [];
    const target = targetMessageId && (messages.at(-1)?.id === targetMessageId
      ? messages.at(-1) : messages.find(m => m.id === targetMessageId));
    const messagesToDecorate = targetMessageId ? (target ? [target] : []) : messages;
    for (const m of messagesToDecorate) {
      const article = articleById.get(m.id);
      if (!article) continue;
      if (window.YanlanCall?.isCallMessage?.(m)) {
        const partnerObj = state.partners.find((p) => p.id === c.partner);
        if (article.classList.contains("call-turn-continuation")) {
          article.hidden = true;
          article.setAttribute("aria-hidden", "true");
          const callId = String(m.sourceEvent?.call_id || "");
          const anchor =
            callId &&
            root.querySelector(
              `article.call-record-message[data-call-id="${CSS.escape(callId)}"]`,
            );
          if (anchor) {
            const anchorMsg =
              (c.messages || []).find((x) => x.id === anchor.dataset.message) || m;
            const anchorBody = anchor.querySelector(":scope > .message-text");
            if (anchorBody) {
              window.YanlanCall.renderCallBubble(
                anchorBody,
                anchorMsg,
                c.messages || [],
                partnerObj,
                state.profile,
              );
            }
          }
        } else {
          const body = article.querySelector(":scope > .message-text");
          if (body) {
            window.YanlanCall.renderCallBubble(
              body,
              m,
              c.messages || [],
              partnerObj,
              state.profile,
            );
          }
        }
        continue;
      }
      if (m.role === "user" && !article.querySelector("[data-last-turn-editor]")) {
        const body = article.querySelector(":scope > .message-text");
        if (body) {
          const renderedStickers = window.YanlanStickers?.renderMessageBody?.(body, m, false);
          if (!renderedStickers) {
            const plain = String(m.text ?? "").replace(/\r\n?/g, "\n");
            if (body.childElementCount > 0 || body.textContent !== plain) {
              body.textContent = plain;
            }
          }
        }
      }
      if (m.role === "assistant" && (m.generationId || m.createdAt)) {
        if (!(f && ((f.id && f.id === m.generationId) || article.querySelector(".ink-status")))) {
          window.YanlanReplyUsage?.footer(article, m.usage, m.createdAt, !!m.generationId);
        }
      }
      if (m.readingSummary && !article.querySelector(".reading-summary-link")) {
        const link = document.createElement("button");
        link.type = "button";
        link.className = "quiet reading-summary-link";
        link.textContent = "共读摘要 · 查看书房记录";
        link.onclick = () => ui.go("reading");
        article.append(link);
      }
      article.toggleAttribute('data-attachment-only', m.role === 'user' && !String(m.text ?? '').trim() && Boolean(m.attachments?.length));
      const attachmentSignature = JSON.stringify(m.attachments || []);
      const previousFiles = article.querySelector("[data-message-attachments]");
      if (previousFiles?.dataset.signature !== attachmentSignature) {
        previousFiles?.remove();
        const files = document.createElement("div");
        files.className = "message-attachments";
        files.dataset.messageAttachments = "";
        files.dataset.signature = attachmentSignature;
        for (const a of m.attachments || []) {const link=attachmentLink(a,m.id);if(link)files.append(link);}
        if (files.childElementCount)
          article.insertBefore(files, article.querySelector(".user-message-meta,.reply-footer") || null);
      }
    }
    if (targetMessageId) {
      const recovery = root.querySelector('[data-artifact-recovery]');
      if (recovery?.nextElementSibling) recovery.parentElement.append(recovery);
      return;
    }
    decorateRecovery(root,cid);
    lastTurnUI?.bind(root, turns.get(cid), cid);
  }
  function decorateRecovery(root,cid) {
    root.querySelector('[data-artifact-recovery]')?.remove();
    const recoveryFiles=state.conversations.find(c=>c.id===cid)?.artifactRecovery||[];
    if(recoveryFiles.length){const section=document.createElement('section');section.dataset.artifactRecovery='';section.className='message-attachments';section.setAttribute('aria-label','已生成的文件');for(const item of [...recoveryFiles].reverse()){const link=attachmentLink(item.attachment);if(link)section.append(link);}const conversation=state.conversations.find(c=>c.id===cid);if(conversation?.artifactNextCursor){const more=document.createElement('button');more.type='button';more.className='quiet';more.textContent='更早的文件';more.onclick=async()=>{more.disabled=true;try{const page=await api('/conversations/'+enc(cid)+'/artifacts?before='+enc(conversation.artifactNextCursor));if(ui.route().cid!==cid)return;conversation.artifactRecovery.push(...(page.artifacts||[]).filter(a=>!conversation.artifactRecovery.some(old=>old.attachment.id===a.attachment.id)));conversation.artifactNextCursor=page.next_cursor||null;decorateChat(cid);}catch(e){more.textContent=e.message;more.disabled=false;}};section.append(more);}(root.querySelector('#messages')||root).append(section);}

  }
  // The existing memory editor keeps its data rules; only add the diary home shortcut.
  const memoryObserver = new MutationObserver(() => {
    for (const panel of document.querySelectorAll(".memory-scene")) {
      const header = panel.querySelector("header");
      if (!header || header.querySelector("[data-live-home]")) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.liveHome = "";
      button.className = "home-icon";
      button.setAttribute("aria-label", "回到小屋");
      button.innerHTML =
        '<svg viewBox="0 0 64 64"><path d="M7 30L32 9l25 21M14 26v29h36V26M27 55V36h12v19"/></svg>';
      button.onclick = () => {
        window.YanlanMemoryScene.clearPrivateState();
        void ui.go("home");
      };
      header.lastElementChild.append(button);
    }
  });
  memoryObserver.observe(document.body, { childList: true, subtree: true });
  function rememberUI() {
    window.YanlanNative?.persist(state);
    if (!authenticated) return;
    if (!window.YanlanNative) {
      try {
        sessionStorage.setItem("yanlan.diary.live.drafts.v1", JSON.stringify(state.drafts));
      } catch {}
    }
    const value = JSON.stringify([state.partnerMode, state.homeShortcut]);
    if (value !== remembered) {
      remembered = value;
      void savePreferences({
        partnerMode: state.partnerMode,
        homeShortcut: state.homeShortcut,
      }).catch(report);
    }
  }
  function attach(host) {
    ui = host;
    usageTracker = new window.YanlanDiaryUsage({
      api,
      changed: () => {
        const target = document.querySelector(".home-time");
        if (target) target.innerHTML = usageTracker.label();
      },
    });
    usageTracker.start();
    lastTurnUI = new window.YanlanLastTurnUI({
      ui,
      api,
      reload: loadChat,
      generate: regenerateTurn,
      active: (cid) => flows.has(cid),
      canEdit: (cid) => !flows.get(cid) || !!flows.get(cid).id,
      current: () => ({ cid: ui.route().cid, turn: turns.get(ui.route().cid) }),
    });
    window.YanlanV03Host = {
      api,
      agents: () => state.partners.map((p) => ({ id: p.id, name: p.name })),
      reload: async () => {
        await loadResources();
        ui.render();
      },
    };
    const active = { ...(prefs().active || {}) };
    for (const [cid, turn] of turns) {
      const selected = turn.versions?.find(
        (v) => v.generation_id === turn.selected_generation_id,
      );
      if (
        selected &&
        ["pending", "running", "streaming"].includes(selected.status)
      )
        active[cid] = selected.generation_id;
    }
    for (const [cid, id] of Object.entries(active)) {
      if (!id || flows.has(cid) || !state.conversations.some((c) => c.id === cid)) continue;
      const f = { cid, id, lastSeq: 0, phase: "running" };
      flows.set(cid, f);
      if (ui.route().cid === cid) ui.setGeneration({ cid, id });
      void follow(f).catch(report);
    }
    void recoverConnection(true);
  }
  // A conversation can have another turn running. Only a trigger link to this
  // saved message proves that its generation was accepted.
  async function confirmSavedReply(current) {
    const { cid, message } = current;
    if (!needsReplyCheck(current)) return false;
    const base = "/conversations/" + enc(cid);
    const conversation = state.conversations.find(c => c.id === cid);
    const external = state.partners.find(p => p.id === conversation?.partner)?._runtime?.runtime_type === "external";
    let generation;
    if (!external) {
      const turn = await api(base + "/last-turn");
      if (turn.message_id === message.id)
        generation = turn.versions?.find(v => v.generation_id === turn.selected_generation_id);
    }
    if (!generation) {
      const active = (await api(base + "/generation-state")).active_generation;
      const recent = (await api(base + "/messages?order=desc&limit=10")).messages || [];
      const reply = recent.filter(m => m.role === "assistant" && m.generation_id && m.conversation_seq > message.conversation_seq)
        .sort((a, b) => a.conversation_seq - b.conversation_seq)[0];
      for (const id of new Set([active?.generation_id, reply?.generation_id].filter(Boolean))) {
        const snapshot = (await api("/generations/" + enc(id))).generation;
        if (snapshot.trigger_messages?.some(m => m.message_id === message.id)) {
          generation = snapshot;
          break;
        }
      }
    }
    if (!generation || attempts.get(cid) !== current || !authenticated) return false;
    const id = generation.generation_id;
    const existing = flows.get(cid);
    if (existing && existing.id !== id) return false;
    const flow = existing || { cid, id, phase: "running", lastSeq: 0 };
    flows.set(cid, flow);
    if (current.signature && state.drafts[cid] === current.content) {
      state.drafts[cid] = "";
      window.YanlanNative?.saveDraft?.(cid, "");
    }
    attempts.delete(cid);
    saveAttempt();
    if (ui.route().cid === cid) ui.setGeneration(flow);
    if (current.cancelRequested && !terminal.has(generation.status)) await stopFlow(flow);
    else if (terminal.has(generation.status) && !existing) {
      try { await finish(flow); }
      catch (error) { void follow(flow).catch(report); throw error; }
    }
    else if (!existing) void follow(flow).catch(report);
    return true;
  }
  const nextReceiptCheck = new WeakMap();
  let recovering = false;
  async function recoverConnection(initialBoot = false, receiptsOnly = false) {
    if (!authenticated || !ui || recovering || document.visibilityState === "hidden") return;
    recovering = true;
    try {
      for (const pending of attempts.values()) {
        const flow = flows.get(pending.cid);
        if (!needsReplyCheck(pending) || (flow && !flow.id)) continue;
        const prior = nextReceiptCheck.get(pending);
        if (receiptsOnly && prior && Date.now() < prior.at) continue;
        const delay = Math.min(60000, (prior?.delay || 2500) * 2);
        nextReceiptCheck.set(pending, { delay, at: Date.now() + delay });
        await confirmSavedReply(pending).catch(() => false);
      }
      if (receiptsOnly) return;
      for (const f of flows.values()) if (f.id && !f.reading) void follow(f).catch(report);
      const cid = ui.route().page === "chat" ? ui.route().cid : null;
      if (cid && !flows.has(cid) && !window.YanlanCall?.isCallActive?.() && (!initialBoot || window.YanlanNative)) {
        const list = document.getElementById("messages");
        if (list?.isConnected && list.dataset.cid === cid && typeof ui.reconcileChat === "function") {
          await refreshChatMessages(cid);
        } else {
          await loadChat(cid);
          if (ui.route().page === "chat" && ui.route().cid === cid) ui.render();
        }
      }
    } catch { /* Existing flow/outbox remains available for the next recovery. */ }
    finally { recovering = false; }
  }
  setInterval(() => {
    if ([...attempts.values()].some(a => needsReplyCheck(a) && (!flows.has(a.cid) || flows.get(a.cid).id))) void recoverConnection(false, true);
  }, 5000);
  window.addEventListener("online", () => void recoverConnection());
  window.addEventListener("pageshow", () => void recoverConnection());
  document.addEventListener("visibilitychange", () => void recoverConnection());

  // Legacy management modules consume this host without loading the old chat application.
  window.YanlanV03Host = {
    api,
    agents: () => state.partners.map((p) => ({ id: p.id, name: p.name })),
    reload: async () => {
      await loadResources();
      ui?.render();
    },
  };
  window.YanlanGate6 = {
    state: {
      get authenticated() {
        return authenticated;
      },
    },
  };
  window.showToast = (message) => ui?.notice(message);
  window.YanlanDiaryLive = {
    voiceCommit:async(cid,attachment)=>{
      if(!authenticated||ui.route().cid!==cid||flows.has(cid))throw new Error("请回到原聊天，等待当前回复结束后发送");
      if(state.conversations.find(c=>c.id===cid)?.messages.some(m=>!m.id.startsWith('sending-')&&m.role==='user'&&m.attachments?.some(a=>a.id===attachment.id)))return true;
      if(!attempts.has(cid))uploads.set(cid,[...(uploads.get(cid)||[]).filter(a=>a.id!==attachment.id),attachment]);
      await send(state.drafts[cid]||"");
      const pending=attempts.get(cid);
      const confirmed=pending?.message||state.conversations.find(c=>c.id===cid)?.messages.find(m=>!m.id.startsWith('sending-')&&m.attachments?.some(a=>a.id===attachment.id));
      return !!confirmed;
    },
    voiceDraft:(cid,text)=>{if(ui.route().cid!==cid)return false;state.drafts[cid]=[state.drafts[cid],text].filter(Boolean).join("\n");const ta=document.querySelector('.composer textarea');if(ta){ta.value=state.drafts[cid];ta.dispatchEvent(new Event('input',{bubbles:true}));ta.focus();}return true;},
    bootstrap,
    loadOlderMessages,
    decorateChat,
    accountEpoch:()=>sessionEpoch,
    inlineOpenMcp: targetEl => window.YanlanDiaryResources.openServerSheet({ mode: 'create', host: serverSheetHost(), targetEl }),
    inlineUsage:() => usageTracker?.label() || '',
    inlinePreferences: {
      read(key) {
        if (key === 'inAppNotifications') return prefs().inAppNotifications !== false;
        if (key === 'sparkEnabled') return state.sparkEnabled !== false;
        return state[key];
      },
      preview(key, value) {
        if (key === 'inAppNotifications' || state[key] === value) return;
        state[key] = value;
        if (key === 'partnerMode') { if (ui.route().page === 'partners') ui.render(); }
        else ui.applyAppearance();
      },
      save(key, value) { return savePreferences({ [key]: value }); },
    },
    notificationPreference:()=>prefs().inAppNotifications,
    flowRunning:(cid)=>flows.has(cid)||attempts.has(cid),
    hasPendingUploads:(cid)=>Boolean((uploads.get(cid)||[]).length),
    refreshVisibleChat:async(cid)=>{if(ui.route().page==='chat'&&ui.route().cid===cid){await refreshChatMessages(cid);}},
    nativeContext:()=>({cid:ui?.route().page==='chat'?ui.route().cid:null}),
    nativeOpenNotification:async(event)=>{if(!authenticated)throw new Error('请先登录');if(!event.conversation_id||!event.agent_id)return;await loadConversations(event.agent_id);await ui.go('chat',{cid:event.conversation_id,pid:event.agent_id});},
    nativeReconnect,
    nativeAttach:async(file)=>{if(!authenticated||ui?.route().page!=="chat")throw new Error("请先打开已连接的聊天");await uploadAttachment(file);},
    nativeBack: () => { if(window.YanlanCall?.closeTop())return true;if(window.YanlanStickers?.closeTop())return true;if(window.YanlanVoiceInput?.closeTop())return true;if(window.YanlanMemoryChecks?.closeTop())return true;if (!ui || ui.route().page === "home") return false;void ui.back();return true; },
    nativeOffline: () => { authenticated = false; },
    startupFailed,
    initialRoute,
    attach,
    state,
    localCatalog,
    beforeNavigate,
    committed,
    rendered,
    modelsFor: (r) => r?.models || [],
    opened,
    nameInput,
    fontChanged,
    composerPetChanged,
    switchChanged,
    action,
    submit,
    avatarUpload,
    api,
    rememberUI,
    isAuthenticated: () => authenticated,
  };
})();
