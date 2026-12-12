/* Diary-native shared resource pages. Transport and permissions remain in /api/v1. */
(() => {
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
  const enc = encodeURIComponent;
  const field = (label, name, value = "", type = "text") =>
    `<label>${esc(label)}<input name="${name}" type="${type}" value="${esc(value)}" ${type === "password" ? 'autocomplete="new-password"' : ""} required></label>`;
  function context(root, host) {
    const { api, ui } = host;
    let busy = false;
    const status = () => root.querySelector("[data-resource-status]");
    function bind(el, event, fn) {
      el?.addEventListener(event, async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (busy) return;
        busy = true;
        const controls = [
          ...root.querySelectorAll("button,input,select"),
        ].filter((n) => !n.disabled);
        // Read form values before disabling controls (FormData omits disabled inputs).
        const data = el.tagName === "FORM" ? new FormData(el) : null;
        controls.forEach((n) => (n.disabled = true));
        if (status()) status().textContent = "正在处理…";
        try {
          const message = await fn(e, data);
          if (root.isConnected && status())
            status().textContent =
              typeof message === "string" ? message : "已保存到服务器";
        } catch (error) {
          if (root.isConnected && status())
            status().textContent = error.message;
          ui.notice(error.message);
        } finally {
          busy = false;
          controls.forEach((n) => {
            if (n.isConnected) n.disabled = false;
          });
        }
      });
    }
    function toggle(item, path, name = "enabled") {
      const input = root.querySelector(`[name="${name}"]`);
      input.addEventListener("change", async (e) => {
        e.stopPropagation();
        const wanted = input.checked;
        if (busy) {
          input.checked = item.enabled;
          window.YanlanPencilSwitch.sync(input);
          return;
        }
        if (
          !wanted &&
          !confirm("全局停用会影响使用这个连接的所有伙伴，继续吗？")
        ) {
          input.checked = item.enabled;
          window.YanlanPencilSwitch.sync(input);
          return;
        }
        busy = true;
        input.disabled = true;
        const note = input
          .closest(".pencil-switch")
          ?.querySelector(".switch-save-status");
        if (note) note.textContent = "保存中…";
        try {
          await api(path, { method: "PATCH", body: { enabled: wanted } });
          item.enabled = wanted;
          const oauthButton = root.querySelector("[data-mcp-oauth]");if (oauthButton) { root.dispatchEvent(new Event("mcp-enabled")); }
          if (note) note.textContent = "已保存到服务器";
        } catch (error) {
          input.checked = item.enabled;
          if (note) note.textContent = "未保存";
          ui.notice(error.message);
        } finally {
          busy = false;
          input.disabled = false;
          window.YanlanPencilSwitch.sync(input);
        }
      });
      window.YanlanPencilSwitch.enhance(root);
    }
    return { bind, toggle };
  }
  const scope =
    '<p class="fineprint">全局共享连接 · 伙伴使用权限请到伙伴设置中管理。</p>';
  const status =
    '<p class="inline-status" role="status" data-resource-status></p>';
  async function provider(root, item, host) {
    const { api } = host;
    const path = "/provider-connections/" + enc(item._raw.id);
    if(['elevenlabs','fish-audio'].includes(item.kind)){
      const pref=(await api('/me/preferences')).preferences;
      root.innerHTML=`<form class="form" data-edit-provider>${field("名称","name",item.name)}${field("Base URL","url",item.url,"url")}<div data-tts-model></div><button class="primary">保存连接</button></form><label class="switch">全局启用<input type="checkbox" name="enabled" ${item.enabled?'checked':''}></label>${status}`;
      const models=item.kind==='elevenlabs'?[['eleven_multilingual_v2','Multilingual v2'],['eleven_flash_v2_5','Flash v2.5'],['eleven_turbo_v2_5','Turbo v2.5'],['eleven_v3','Eleven v3'],['eleven_v4','Eleven v4'],['eleven_v4_turbo','Eleven v4 Turbo']]:[['s2.1-pro','S2.1 Pro'],['s2.1-pro-free','S2.1 Pro Free'],['s2-pro','S2 Pro'],['drama-3','Drama 3'],['s1','S1（旧版）']];
      const model=window.YanlanSettings.choice(root.querySelector('[data-tts-model]'),'启用模型',models,pref?.data?.tts_models?.[item._raw.id]||models[0][0]);
      let preferences=pref;
      const c=context(root,host);c.toggle(item,path);c.bind(root.querySelector('form'),'submit',async(_,fd)=>{
        await api(path,{method:'PATCH',body:{name:String(fd.get('name')),base_url:String(fd.get('url'))}});
        try{const saved=await api('/me/preferences',{method:'PUT',body:{version:preferences?.version,data:{tts_models:{[item._raw.id]:model.value}},merge:true}});preferences=saved.preferences;}catch(error){preferences=(await api('/me/preferences')).preferences;throw error;}
      });return;
    }
    if (item.id.startsWith("e:")) {
      root.innerHTML = '<div data-model-list></div><section class="subscription-quota" aria-label="Claude 订阅额度"><div class="quota-heading"><span>订阅额度 · 已用</span><button type="button" data-quota-refresh>刷新</button></div><div data-quota-rows></div><p class="fineprint" role="status" aria-live="polite" data-quota-status>正在读取额度…</p></section>';
      const rows = root.querySelector("[data-quota-rows]"),
        note = root.querySelector("[data-quota-status]"),
        refresh = root.querySelector("[data-quota-refresh]");
      function renderQuota(quota = {}) {
        rows.replaceChildren();
        const labels = [["seven_day", "周额度"], ["five_hour", "5 小时额度"]];
        for(const w of quota.windows || []) { const k=w.kind||w.id;if(/^seven_day_(opus|sonnet|oauth_apps)$/.test(k))labels.push([k,k==='seven_day_opus'?'Opus 周额度':k==='seven_day_sonnet'?'Sonnet 周额度':'OAuth 应用周额度']); }
        for (const [kind, label] of labels) {
          const w = quota.supported === true && Array.isArray(quota.windows)
            ? quota.windows.find((v) => v.kind === kind || v.id === kind) : null;
          const raw = w?.usedPercentage;
          const valid = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 100;
          const row = document.createElement("div");row.className = "quota-row";
          const heading = document.createElement("div");heading.className = "quota-label";
          const title = document.createElement("span");title.textContent = label;
          const value = document.createElement("span");value.textContent = valid ? `${Math.round(raw * 10) / 10}%` : "暂不可用";
          heading.append(title, value);row.append(heading);
          const bar = document.createElement("div");bar.className = "quota-track";
          if (valid) {
            bar.setAttribute("role", "progressbar");bar.setAttribute("aria-label", label + "已用");
            bar.setAttribute("aria-valuemin", "0");bar.setAttribute("aria-valuemax", "100");bar.setAttribute("aria-valuenow", String(raw));
            const fill = document.createElement("span");fill.style.width = raw + "%";bar.append(fill);
          } else { bar.classList.add("quota-unknown");bar.setAttribute("aria-label", label + "暂不可用"); }
          row.append(bar);
          const reset = new Date(w?.resetsAt || "");
          if (Number.isFinite(reset.getTime())) { const t = document.createElement("small");t.textContent = "重置于 " + reset.toLocaleString();row.append(t); }
          rows.append(row);
        }
      }
      renderQuota();
      async function loadQuota() {
        refresh.disabled = true;note.textContent = "正在读取额度…";
        try {
          const { quota } = await api("/external-runtimes/" + enc(item._raw.id) + "/quota");
          if (!root.isConnected) return;
          renderQuota(quota);
          const stamp = new Date(quota?.observedAt || "");
          note.textContent = quota?.supported && quota?.available !== false
            ? (quota.stale ? "上次记录 · 当前读取失败" : "最近更新") + (Number.isFinite(stamp.getTime()) ? " " + stamp.toLocaleString() : "")
            : ["usage_unauthorized","quota_reauthentication_required"].includes(quota?.reason) ? "额度授权已失效或缺少权限，需要重新授权" : quota?.reason === "endpoint_disabled" ? "额度服务尚未启用" : "暂时无法读取订阅额度";
        } catch { if (root.isConnected) note.textContent = "额度读取失败，可稍后重试"; }
        finally { refresh.disabled = false; }
      }
      refresh.addEventListener("click", loadQuota);
      const pending = loadQuota();
      await host.loadModels(item);
      if (root.isConnected)
        root.querySelector("[data-model-list]").innerHTML =
          item.models.map((m) => `<div class="resource-model"><span>${esc(m.name)}</span><small>${esc(m.id)} · ${esc(m.status || "未验证")}</small></div>`).join("") || '<p class="muted">此连接没有可枚举的模型目录。</p>';
      await pending;
      return;
    }
    if (item.kind === "kiro-cli") {
      const formatKiroNote = (s) => {
        if (s?.companion_enabled) {
          const rotation = s.rotation_enabled ? "，上下文轮换已就绪" : "";
          return `受管 Kiro CLI（单路按需，陪伴功能已启用${rotation}）。`;
        }
        if (s?.rotation_enabled) return "受管 Kiro CLI（单路按需，工具桥、记忆与上下文轮换已就绪，唤醒/共读/通话未启用）。";
        if (s?.tools_enabled && s?.memory_enabled) return "受管 Kiro CLI（单路按需，受控工具桥与记忆已就绪，轮换与自动操作已关闭）。";
        if (s?.tools_enabled) return "受管 Kiro CLI（单路按需，受控工具桥已就绪，自动操作已关闭）。";
        return "受管 Kiro CLI（单路按需，工具与自动操作已关闭）。";
      };
      const initialToolsNote = formatKiroNote(item._raw);
      root.innerHTML =
        `<p class="fineprint" data-kiro-note>${initialToolsNote}</p><div data-kiro-status class="fineprint" role="status">正在读取状态…</div><div class="actions"><button type="button" data-kiro-refresh>刷新模型列表</button></div><div data-model-list></div>${status}`;
      const noteBox = root.querySelector("[data-kiro-note]");
      const statusBox = root.querySelector("[data-kiro-status]");
      const listBox = root.querySelector("[data-model-list]");
      const renderKiroStatus = (s) => {
        if (!root.isConnected || !statusBox) return;
        if (s && typeof s.tools_enabled === "boolean") {
          item._raw = {
            ...(item._raw || {}),
            tools_enabled: s.tools_enabled,
            memory_enabled: !!s.memory_enabled,
            rotation_enabled: !!s.rotation_enabled,
            companion_enabled: !!s.companion_enabled,
          };
          if (noteBox) {
            noteBox.textContent = formatKiroNote(item._raw);
          }
        }
        const authText = s?.auth_status === "ready" ? "已授权" : s?.auth_status || "未知";
        const procText = s?.process_state === "running"
          ? `运行中（PSS ${s.memory_pss_mb ?? "—"} MiB / 上限 ${s.memory_max_mb ?? "—"} MiB）`
          : "按需待机（已回收）";
        statusBox.textContent = `认证：${authText} · 进程：${procText}`;
      };
      const renderKiroModels = () => {
        if (!root.isConnected || !listBox) return;
        listBox.innerHTML =
          item.models
            .map((m) => `<div class="resource-model"><span>${esc(m.name)}</span><small>${esc(m.id)} · ${esc(m.status || "可用")}</small></div>`)
            .join("") || '<p class="muted">尚未读取到可用模型。</p>';
      };
      const { bind } = context(root, host);
      bind(root.querySelector("[data-kiro-refresh]"), "click", async () => {
        await api("/kiro-cli/models:refresh", { method: "POST", body: {} });
        await host.loadModels(item);
        renderKiroModels();
        renderKiroStatus(await api("/kiro-cli/status").catch(() => null));
        return `已刷新 ${item.models.length} 个 Kiro 模型`;
      });
      await Promise.all([
        api("/kiro-cli/status").then(renderKiroStatus).catch(() => {
          if (root.isConnected && statusBox) statusBox.textContent = "Kiro 状态读取失败";
        }),
        host.loadModels(item).then(renderKiroModels),
      ]);
      return;
    }
    root.innerHTML =
      scope +
      `<form class="form" data-edit-provider>${field("名称", "name", item.name)}${field("Base URL", "url", item.url, "url")}<button class="primary">保存连接</button></form><div data-provider-enabled><label class="switch">全局启用<input type="checkbox" name="enabled" ${item.enabled ? "checked" : ""}></label></div><p class="fineprint">API Key 由服务器加密保存，不回显。更换 Key 请添加新连接，历史快照仍保留原凭据版本。</p><div class="actions"><button type="button" data-models>读取模型列表</button><button type="button" data-test>连接测试</button>${item.kind === "openai-compatible" ? '<button type="button" data-manual>手动添加模型</button>' : ""}</div><div data-model-list></div>${status}`;
    const { bind, toggle } = context(root, host);
    toggle(item, path);
    bind(
      root.querySelector("[data-edit-provider]"),
      "submit",
      async (_, fd) => {
        const name = String(fd.get("name")).trim(),
          base_url = String(fd.get("url")).trim();
        await api(path, { method: "PATCH", body: { name, base_url } });
        item.name = name;
        item.url = base_url;
      },
    );
    bind(root.querySelector("[data-test]"), "click", async () => {
      const result = await api(path + "/test", { method: "POST" });
      return "连接测试状态：" + (result.test?.status || "未返回状态");
    });
    bind(root.querySelector("[data-models]"), "click", async () => {
      const result = await api(path + "/models:refresh", { method: "POST" });
      if (!root.isConnected) return;
      root.querySelector("[data-model-list]").innerHTML =
        (result.models || [])
          .map(
            (m) =>
              `<div class="resource-model"><span>${esc(m.display_name || m.model || m.id)}</span><small>${esc(m.model || m.id)} · ${m.available === false ? "不可用" : "聊天可用性待验证"}</small></div>`,
          )
          .join("") || '<p class="muted">未返回模型，可手动填写。</p>';
      return result.refresh_error
        ? "上游刷新失败，当前显示缓存目录"
        : "目录已读取；模型聊天可用性待验证";
    });
    root.querySelector("[data-manual]")?.addEventListener("click", () => {
      const list = root.querySelector("[data-model-list]");
      list.innerHTML = `<form class="form" data-manual-model>${field("实际模型 ID", "model")}${field("显示名称", "display_name")}<label class="switch">供应商支持工具调用<input name="supports_tools" type="checkbox"></label><label class="switch">供应商支持图片<input name="image" type="checkbox"></label><button class="primary">保存模型</button></form>`;
      // Capability switches describe this unsaved model and submit with that model only.
      list.addEventListener("change", (e) => e.stopPropagation());
      window.YanlanPencilSwitch.enhance(list);
      bind(list.querySelector("form"), "submit", async (_, fd) => {
        await api(path + "/models/manual", {
          method: "POST",
          body: {
            model: String(fd.get("model")).trim(),
            display_name: String(fd.get("display_name")).trim(),
            supports_tools: fd.has("supports_tools"),
            input_modalities: fd.has("image") ? ["text", "image"] : ["text"],
          },
        });
        list.textContent = "模型已保存，实际可用性仍待聊天验证。";
      });
    });
  }
  const GOOGLE_WORKSPACE_HOSTS = new Set([
    "gmailmcp.googleapis.com",
    "workspace-developer.googleapis.com",
    "calendar-mcp.googleapis.com",
    "drive-mcp.googleapis.com",
    "docs-mcp.googleapis.com",
    "sheets-mcp.googleapis.com",
    "chat-mcp.googleapis.com",
  ]);
  const GMAIL_SCOPES = [
    { id: "gmail.readonly", scope: "https://www.googleapis.com/auth/gmail.readonly", label: "只读邮件 (gmail.readonly)", risk: false },
    { id: "gmail.labels", scope: "https://www.googleapis.com/auth/gmail.labels", label: "标签管理 (gmail.labels)", risk: false },
    { id: "gmail.modify", scope: "https://www.googleapis.com/auth/gmail.modify", label: "读写与标记 (gmail.modify)", risk: true },
    { id: "gmail.send", scope: "https://www.googleapis.com/auth/gmail.send", label: "发送邮件 (gmail.send)", risk: true },
  ];
  const SECRET_EYE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.8"/></svg>';
  const SECRET_EYE_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 6.2A10.7 10.7 0 0 1 12 6c6.5 0 10 6 10 6a16.8 16.8 0 0 1-4 4.5"/><path d="M6.6 6.6C4 8.5 2 12 2 12s3.5 6 10 6a10 10 0 0 0 4.3-.9"/></svg>';
  function parseHostLower(raw) {
    try { return new URL(String(raw || "").trim()).hostname.toLowerCase(); } catch { return ""; }
  }
  function isGoogleWorkspaceUrl(raw) {
    const host = parseHostLower(raw);
    return !!host && (GOOGLE_WORKSPACE_HOSTS.has(host) || host.endsWith("mcp.googleapis.com"));
  }
  function isGmailMcpUrl(raw) {
    return parseHostLower(raw) === "gmailmcp.googleapis.com";
  }
  function sanitizeMcpError(msg) {
    return String(msg || "")
      .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[已隐藏]")
      .replace(/((?:api[_-]?key|token|secret|password|authorization|code|refresh_token)\s*[:=]\s*)[^\s,;&]+/gi, "$1[已隐藏]")
      .slice(0, 240);
  }
  const oauthStarting = new Set(), oauthTimers = new Map();
  const oauthDiscoveryCache = new Map();
  const mcpNonSecretDrafts = new Map();
  let activeMcpSheet = null;
  function clearPrivateState(opts = {}) {
    if (activeMcpSheet) {
      activeMcpSheet.clearSecrets();
    }
    if (!opts.keepDraft) {
      mcpNonSecretDrafts.clear();
      for (const entry of [...oauthTimers.values()]) entry?.stop?.();
      oauthTimers.clear();
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => clearPrivateState({ keepDraft: false }));
  }
  function findMcpRow(id) {
    return [...document.querySelectorAll("[data-mcp-row]")].find(row => row.dataset.mcpRow === id) || null;
  }
  async function authorize(item, host, options = {}) {
    if (!item?.id || oauthStarting.has(item.id)) return;
    oauthTimers.get(item.id)?.stop?.();
    oauthTimers.delete(item.id);
    const useNative = typeof window.YanlanNative?.openExternalUrl === "function";
    const popup = useNative ? null : window.open("about:blank", "_blank");
    if (!useNative && !popup) { host.ui.notice("请允许打开认证网页后重试");return; }
    if (popup) popup.opener = null;
    oauthStarting.add(item.id);
    try {
      const path = "/mcp-servers/" + enc(item.id);
      if (item._raw?.auth_type !== "oauth") {
        await host.api(path + "/oauth/configure", { method: "POST", body: {} });
        if (item._raw) item._raw.auth_type = "oauth";
      }
      const result = await host.api(path + "/oauth/start", { method: "POST", body: options.forceConsent ? { force_consent: true } : {}, signal: AbortSignal.timeout(45000) });
      const url = new URL(result.authorization.url);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("认证地址无效");
      if (useNative) {
        await window.YanlanNative.openExternalUrl(url.href);
      } else {
        popup.location.replace(url.href);
      }
      host.ui.notice("请在认证网页完成授权，然后返回檐岚");
      const began = Date.now();let reading = false;
      const pollOnce = async () => {
        const entry = oauthTimers.get(item.id);
        if (!entry) return;
        const row = findMcpRow(item.id);
        const sheetAlive = activeMcpSheet?.itemId === item.id;
        if ((!row && !sheetAlive) || Date.now() - began > 10 * 60 * 1000) { entry.stop(); return; }
        if (reading) return;
        reading = true;
        try {
          const state = await host.api(path + "/oauth/status");
          if (state.authorization?.connected) {
            entry.stop();
            if (item._raw) item._raw.needs_authorization = false;
            oauthDiscoveryCache.delete(item.id + "|" + item.url);
            if (row) paintMcpAuth(row, { state: "oauth", authenticated: true, provider_profile: state.authorization.provider_profile });
            options.onAuthorized?.(state.authorization);
            activeMcpSheet?.onAuthorized?.(item.id, state.authorization);
            host.ui.notice("OAuth 认证已完成；可以测试连接");
          }
        } catch {
          entry.stop();
        } finally {
          reading = false;
        }
      };
      const onResume = () => { if (!document.hidden) void pollOnce(); };
      const timer = setInterval(() => { if (!document.hidden) void pollOnce(); }, 2000);
      const stop = () => {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", onResume);
        window.removeEventListener("yanlan:native-resumed", onResume);
        oauthTimers.delete(item.id);
      };
      document.addEventListener("visibilitychange", onResume);
      window.addEventListener("yanlan:native-resumed", onResume);
      oauthTimers.set(item.id, { timer, stop });
    } catch (error) {
      popup?.close();
      host.ui.notice(error.message);
    } finally {
      oauthStarting.delete(item.id);
    }
  }
  function paintMcpAuth(row, state) {
    const button = row.querySelector("[data-mcp-oauth]"), toggle = row.querySelector("[data-mcp-toggle]"), note = row.querySelector("[data-oauth-discovery]"), retry = row.querySelector("[data-mcp-check]"), subrow = row.querySelector(".mcp-connection-subrow");
    row._lastDiscovery = state;
    if (!button) return;
    const ready = state.state === "none" || state.state === "manual" || !!state.authenticated;
    const needsConfig = state.state === "oauth" && !state.authenticated && !!state.needs_client_config;
    const blocked = state.state === "oauth" && !state.authenticated && !needsConfig && state.can_authorize === false;
    toggle.hidden = !(ready || (state.state === "unknown" && state.keep_switch !== false));
    button.hidden = state.state !== "oauth" || !!state.authenticated;
    button.disabled = blocked;
    button.textContent = needsConfig ? "配置 OAuth" : "OAuth 认证";
    let noteText = "";
    if (blocked) noteText = state.message || "需管理员一次性配置檐岚回调地址";
    else if (needsConfig) noteText = state.message || "需要先配置 OAuth Client ID";
    else if (!ready && state.state !== "oauth") noteText = state.message || "认证状态未确认";
    note.textContent = noteText;
    retry.hidden = ready || (state.state === "oauth" && state.can_authorize !== false && !needsConfig);
    if (subrow) subrow.hidden = !noteText && retry.hidden;
  }
  async function checkOAuth(row, item, host, force = false) {
    const button = row.querySelector("[data-mcp-oauth]"), note = row.querySelector("[data-oauth-discovery]"), subrow = row.querySelector(".mcp-connection-subrow");
    if (!button || row.dataset.oauthChecking === "true") return;
    row.dataset.oauthChecking = "true";
    const key = item.id + "|" + item.url;
    try {
      if (item._raw?.auth_type === "oauth") {
        const result = await host.api("/mcp-servers/" + enc(item.id) + "/oauth/status");
        if (!row.isConnected) return;
        const auth = result.authorization || {};
        item._raw.needs_authorization = !auth.connected;
        paintMcpAuth(row, {
          state: "oauth",
          authenticated: !!auth.connected,
          can_authorize: auth.can_authorize,
          needs_client_config: !!auth.needs_client_config,
          message: auth.needs_client_config ? "需要先配置 OAuth Client ID" : "需管理员一次性配置檐岚回调地址",
        });
        return;
      }
      note.textContent = "检查认证…";
      if (subrow) subrow.hidden = false;
      let cached = oauthDiscoveryCache.get(key);
      if (force || !cached || Date.now() - cached.at > 60000) {
        const result = await host.api("/mcp-servers/" + enc(item.id) + "/oauth/discover", { method: "POST", body: {}, signal: AbortSignal.timeout(45000) });
        cached = { at: Date.now(), data: result.discovery };
        if (oauthDiscoveryCache.size >= 100) oauthDiscoveryCache.delete(oauthDiscoveryCache.keys().next().value);
        oauthDiscoveryCache.set(key, cached);
      }
      if (row.isConnected) paintMcpAuth(row, cached.data);
    } catch {
      if (row.isConnected) paintMcpAuth(row, { state: "unknown", keep_switch: item._raw?.auth_type !== "oauth", message: "认证状态未确认，连接设置未改变" });
    } finally { row.dataset.oauthChecking = "false"; }
  }
  function servers(root, items, host) {
    const pending = [];
    for (const row of root.querySelectorAll("[data-mcp-row]")) {
      const item = items.find(s => s.id === row.dataset.mcpRow);
      if (!item) continue;
      const { toggle } = context(row, host);
      toggle(item, "/mcp-servers/" + enc(item.id));
      row.querySelector("[data-mcp-oauth]")?.addEventListener("click", () => {
        if (row._lastDiscovery?.needs_client_config) {
          void openServerSheet({ mode: "edit", item, host, expandOAuth: true });
          return;
        }
        void authorize(item, host);
      });
      row.querySelector("[data-mcp-check]")?.addEventListener("click", () => void checkOAuth(row, item, host, true));
      row.addEventListener("mcp-enabled", () => void checkOAuth(row, item, host, true));
      pending.push(() => row.isConnected && checkOAuth(row, item, host));
    }
    // At most two metadata checks at a time; leaving this page stops starting more.
    const work = async () => { while (pending.length && root.isConnected) await pending.shift()(); };
    void work();void work();
    const refreshOAuthRows = () => {
      if (!root.isConnected) return false;
      for (const row of root.querySelectorAll("[data-mcp-row]")) {
        const item = items.find(s => s.id === row.dataset.mcpRow);
        if (item?._raw?.auth_type === "oauth") void checkOAuth(row, item, host, true);
      }
      return true;
    };
    const onNativeResumed = () => {
      if (!refreshOAuthRows()) {
        window.removeEventListener("yanlan:native-resumed", onNativeResumed);
      }
    };
    window.addEventListener("yanlan:native-resumed", onNativeResumed);
    const statusTimer = setInterval(() => {
      if (!root.isConnected) {
        clearInterval(statusTimer);
        window.removeEventListener("yanlan:native-resumed", onNativeResumed);
        return;
      }
      if (document.hidden) return;
      refreshOAuthRows();
    }, 30000);
  }
  async function openServerSheet({ mode = "edit", item = null, host, expandOAuth = false, targetEl = null } = {}) {
    const { api, ui } = host;
    let current = mode === "edit" && item ? item : null;
    const isCreate = () => !current;
    const titleText = current ? "编辑 MCP 连接" : "添加 MCP 连接";
    const markup = `
      <form class="form mcp-sheet-shell" data-edit-mcp data-header-editor novalidate>
        <div class="mcp-sheet-scroll">
          <div class="mcp-load-banner" data-load-banner hidden>
            <p class="inline-status" data-header-status role="status"></p>
            <button class="quiet" type="button" data-retry-headers hidden>重试读取配置</button>
          </div>
          <label class="mcp-field"><span>名称</span><input name="name" type="text" required placeholder="例如 github 或 gmail kebao" autocomplete="off"></label>
          <label class="mcp-field"><span>服务器 URL</span><input name="url" type="url" required placeholder="https://example.com/mcp" autocomplete="off"></label>
          <fieldset class="mcp-header-fieldset" data-header-fields disabled>
            <div data-rows></div>
          </fieldset>
          <details class="mcp-oauth-details" data-oauth-details>
            <summary class="mcp-oauth-summary">
              <span>OAuth（可选）</span>
              <span class="mcp-oauth-badge" data-oauth-badge>未配置</span>
            </summary>
            <div class="mcp-oauth-body">
              <p class="fineprint mcp-oauth-hint" data-oauth-profile-hint></p>
              <label class="mcp-field"><span>Client ID</span><input name="oauth-client-id" type="text" autocomplete="off" spellcheck="false" placeholder="填入预注册 Client ID（可选）"></label>
              <label class="mcp-field"><span>Client Secret</span>
                <div class="mcp-input-row">
                  <input name="oauth-client-secret" type="password" autocomplete="new-password" placeholder="Public 客户端可留空；Confidential 填写">
                  <button type="button" class="mcp-icon-btn" data-toggle-oauth-secret aria-label="显示 Client Secret" aria-pressed="false">${SECRET_EYE_SVG}</button>
                </div>
              </label>
              <div class="mcp-secret-clear-row" data-clear-secret-wrap hidden>
                <button type="button" class="quiet danger" data-clear-oauth-secret>清除已存 Secret</button>
              </div>
              <label class="mcp-field"><span>Scopes（空格或逗号分隔）</span><input name="oauth-scopes" type="text" autocomplete="off" placeholder="https://www.googleapis.com/auth/gmail.readonly"></label>
              <div class="mcp-gmail-chips" data-gmail-scope-chips hidden>
                <span class="fineprint">Google Gmail 常用权限（默认最小权限只读）</span>
                <div class="mcp-chip-list">
                  ${GMAIL_SCOPES.map(s => `<button type="button" class="mcp-chip" data-scope-chip="${esc(s.scope)}" data-risk="${s.risk ? "1" : "0"}">${esc(s.label)}</button>`).join("")}
                </div>
                <p class="fineprint mcp-scope-warn" data-gmail-scope-warn hidden>已勾选修改或发送权限，建议仅在明确需要时开启。</p>
              </div>
              <div class="mcp-redirect-box">
                <span class="fineprint">回调地址（Redirect URI · 只读）</span>
                <div class="mcp-input-row">
                  <input type="text" readonly data-oauth-redirect-uri value="">
                  <button type="button" class="quiet mcp-copy-btn" data-copy-redirect>复制</button>
                </div>
                <p class="fineprint" data-oauth-callback-warn hidden>服务端未配置 MCP_OAUTH_REDIRECT_URI，暂无法完成 OAuth 授权</p>
              </div>
              <div class="mcp-oauth-actions">
                <button type="button" class="quiet" data-sheet-oauth-start hidden>OAuth 认证</button>
                <button type="button" class="quiet danger" data-sheet-oauth-revoke hidden>清除本地授权</button>
              </div>
              <p class="fineprint" data-sheet-oauth-status role="status"></p>
              <p class="fineprint" data-sheet-oauth-remote hidden></p>
            </div>
          </details>
          <div class="mcp-danger-zone" data-delete-wrap hidden>
            <button type="button" class="quiet danger mcp-delete-btn" data-delete-mcp>删除连接</button>
          </div>
        </div>
        <p class="inline-status mcp-sheet-status" role="status" data-test-error data-resource-status></p>
        <div class="mcp-sheet-footer">
          <button type="submit" class="mcp-btn-save" data-save-mcp>保存连接</button>
          <button type="button" class="mcp-btn-test" data-test aria-label="测试连接">测试连接</button>
        </div>
      </form>`;
    let root;
    if (targetEl) {
      targetEl.innerHTML = markup;
      root = targetEl;
    } else {
      ui.showSheet(titleText, markup, "mcp-editor");
      root = document.getElementById("sheet-body");
    }
    const form = root.querySelector("form[data-edit-mcp]");
    const nameInput = form.querySelector("[name=name]");
    const urlInput = form.querySelector("[name=url]");
    const rows = form.querySelector("[data-rows]");
    const fields = form.querySelector("[data-header-fields]");
    const loadBanner = form.querySelector("[data-load-banner]");
    const headerNote = form.querySelector("[data-header-status]");
    const retry = form.querySelector("[data-retry-headers]");
    const oauthDetails = form.querySelector("[data-oauth-details]");
    const oauthBadge = form.querySelector("[data-oauth-badge]");
    const oauthHint = form.querySelector("[data-oauth-profile-hint]");
    const clientIdInput = form.querySelector("[name=oauth-client-id]");
    const clientSecretInput = form.querySelector("[name=oauth-client-secret]");
    const toggleOauthSecretBtn = form.querySelector("[data-toggle-oauth-secret]");
    const clearSecretWrap = form.querySelector("[data-clear-secret-wrap]");
    const clearSecretBtn = form.querySelector("[data-clear-oauth-secret]");
    const scopesInput = form.querySelector("[name=oauth-scopes]");
    const gmailChipsBox = form.querySelector("[data-gmail-scope-chips]");
    const gmailWarn = form.querySelector("[data-gmail-scope-warn]");
    const redirectInput = form.querySelector("[data-oauth-redirect-uri]");
    const copyRedirectBtn = form.querySelector("[data-copy-redirect]");
    const callbackWarn = form.querySelector("[data-oauth-callback-warn]");
    const sheetOauthStart = form.querySelector("[data-sheet-oauth-start]");
    const sheetOauthRevoke = form.querySelector("[data-sheet-oauth-revoke]");
    const sheetOauthStatus = form.querySelector("[data-sheet-oauth-status]");
    const sheetOauthRemote = form.querySelector("[data-sheet-oauth-remote]");
    const deleteWrap = form.querySelector("[data-delete-wrap]");
    const deleteBtn = form.querySelector("[data-delete-mcp]");
    const statusLine = form.querySelector("[data-resource-status]");
    const saveBtn = form.querySelector("[data-save-mcp]");
    const testBtn = form.querySelector("[data-test]");

    let loaded = isCreate();
    let busy = false;
    let testing = false;
    let dirty = false;
    let clearClientSecret = false;
    let oauthConfigState = { configured: false, has_client_secret: false, mode: "none", callback_configured: true, redirect_uri: "" };
    let oauthConnected = !!(current?._raw?.auth_type === "oauth" && !current?._raw?.needs_authorization);
    let testResetTimer = null;

    function toggleEyeButton(btn, input) {
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      btn.setAttribute("aria-pressed", reveal ? "true" : "false");
      btn.setAttribute("aria-label", reveal ? "隐藏内容" : "显示内容");
      btn.innerHTML = reveal ? SECRET_EYE_OFF_SVG : SECRET_EYE_SVG;
    }
    function wipeSecretInputs() {
      if (!form.isConnected) return;
      form.querySelectorAll("[name=header-value], [name=oauth-client-secret]").forEach((input) => {
        input.value = "";
        input.type = "password";
      });
      form.querySelectorAll("[data-toggle-secret], [data-toggle-oauth-secret]").forEach((btn) => {
        btn.setAttribute("aria-pressed", "false");
        btn.innerHTML = SECRET_EYE_SVG;
      });
    }
    const sessionToken = {
      get itemId() { return current?.id || null; },
      isDirty() { return form.isConnected && dirty; },
      clearSecrets() {
        wipeSecretInputs();
        clearTimeout(testResetTimer);
      },
      onAuthorized(id, auth) {
        if (current?.id !== id || !form.isConnected) return;
        oauthConnected = true;
        if (current._raw) {
          current._raw.auth_type = "oauth";
          current._raw.needs_authorization = false;
        }
        syncOAuthUi();
        if (auth) setStatus("OAuth 认证已完成；可点击「测试连接」验证");
      },
    };
    activeMcpSheet = sessionToken;

    function setStatus(msg) {
      if (form.isConnected && statusLine) statusLine.textContent = msg || "";
    }
    function syncHeaderControls() {
      const pairs = [...rows.children];
      pairs.forEach((pair, idx) => {
        const addBtn = pair.querySelector("[data-add]");
        const remBtn = pair.querySelector("[data-remove]");
        if (addBtn) addBtn.hidden = idx !== 0;
        const hasContent = pair.dataset.configured === "true" || pair.querySelector("[name=header-name]")?.value.trim() || pair.querySelector("[name=header-value]")?.value;
        if (remBtn) remBtn.hidden = pairs.length <= 1 && !hasContent;
      });
    }
    function addHeaderRow(h = {}) {
      const row = document.createElement("div");
      row.className = "header-pair mcp-header-row";
      row.dataset.configured = String(!!h.configured);
      row.dataset.originalName = h.name || "";
      row.innerHTML = `
        <label class="mcp-field"><span>Header Name</span>
          <div class="mcp-input-row">
            <input name="header-name" type="text" value="${esc(h.name || "")}" placeholder="Authorization" autocomplete="off">
            <button type="button" class="mcp-icon-btn" data-add aria-label="添加请求头" title="添加请求头">＋</button>
            <button type="button" class="mcp-icon-btn danger" data-remove aria-label="移除请求头" title="移除请求头" hidden>×</button>
          </div>
        </label>
        <label class="mcp-field"><span>Header Value</span>
          <div class="mcp-input-row">
            <input name="header-value" type="password" autocomplete="new-password" placeholder="${h.configured ? "已保存（********）；留空保留原值" : "输入请求头值"}">
            <button type="button" class="mcp-icon-btn" data-toggle-secret aria-label="显示请求头值" aria-pressed="false">${SECRET_EYE_SVG}</button>
          </div>
        </label>`;
      const nameEl = row.querySelector("[name=header-name]");
      const valueEl = row.querySelector("[name=header-value]");
      const toggleBtn = row.querySelector("[data-toggle-secret]");
      row.querySelector("[data-add]").onclick = () => { addHeaderRow(); dirty = true; saveDraft(); };
      row.querySelector("[data-remove]").onclick = () => {
        if (rows.children.length <= 1) {
          row.dataset.configured = "false";
          row.dataset.originalName = "";
          nameEl.value = "";
          valueEl.value = "";
          valueEl.placeholder = "输入请求头值";
        } else {
          row.remove();
        }
        dirty = true;
        saveDraft();
        syncHeaderControls();
      };
      toggleBtn.onclick = () => toggleEyeButton(toggleBtn, valueEl);
      rows.append(row);
      syncHeaderControls();
    }
    function parseScopes(raw) {
      return [...new Set(String(raw || "").split(/[\s,]+/u).map(s => s.trim()).filter(Boolean))];
    }
    function syncGmailChips() {
      const gmail = isGmailMcpUrl(urlInput.value);
      gmailChipsBox.hidden = !gmail;
      if (gmail && !scopesInput.value.trim() && !isGoogleWorkspaceUrl(current?.url) && !oauthConfigState.configured) {
        scopesInput.value = "https://www.googleapis.com/auth/gmail.readonly";
      }
      const active = new Set(parseScopes(scopesInput.value));
      let hasRisk = false;
      gmailChipsBox.querySelectorAll("[data-scope-chip]").forEach((btn) => {
        const on = active.has(btn.dataset.scopeChip);
        btn.classList.toggle("is-active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
        if (on && btn.dataset.risk === "1") hasRisk = true;
      });
      gmailWarn.hidden = !hasRisk;
    }
    function syncOAuthUi() {
      const url = urlInput.value.trim();
      const google = isGoogleWorkspaceUrl(url);
      const clientId = clientIdInput.value.trim();
      const hasSecretInput = clientSecretInput.value !== "";
      const effectiveHasSecret = !clearClientSecret && (hasSecretInput || oauthConfigState.has_client_secret);
      let badge = "未配置";
      if (oauthConnected) badge = "已授权";
      else if (clientId) badge = effectiveHasSecret ? "Confidential" : "Public";
      else if (current?._raw?.auth_type === "oauth") badge = "待授权";
      oauthBadge.textContent = badge;
      oauthHint.textContent = google
        ? "检测到 Google Workspace MCP 端点：请先在 Google Cloud Console 创建 OAuth 客户端并将下方回调地址加入 Authorized redirect URIs，默认仅勾选只读范围 gmail.readonly。"
        : "如果目标 MCP 服务需要预注册 OAuth（无动态注册 DCR），可在此填写 Client ID；通用匿名或仅 Header 连接可保持收起。";
      clearSecretWrap.hidden = !(oauthConfigState.has_client_secret && !clearClientSecret);
      if (clearClientSecret) {
        clientSecretInput.placeholder = "保存后将清除已存 Client Secret";
      } else if (oauthConfigState.has_client_secret) {
        clientSecretInput.placeholder = "已保存（********）；留空保留原值";
      } else {
        clientSecretInput.placeholder = "Public 客户端可留空；Confidential 填写";
      }
      syncGmailChips();
      const showOAuthBtn = !isCreate() && (!!oauthConfigState.configured || !!clientId || current?._raw?.auth_type === "oauth");
      sheetOauthStart.hidden = !showOAuthBtn;
      sheetOauthStart.textContent = oauthConnected ? "重新认证" : "OAuth 认证";
      sheetOauthStart.disabled = oauthConfigState.callback_configured === false;
      sheetOauthRevoke.hidden = isCreate() || (!oauthConnected && current?._raw?.auth_type !== "oauth");
      if (!isCreate() && oauthConnected) {
        sheetOauthStatus.textContent = "已授权（Refresh / Access 凭据已安全存于服务端）";
      } else if (!isCreate() && current?._raw?.auth_type === "oauth") {
        sheetOauthStatus.textContent = clientId || oauthConfigState.configured
          ? "已保存 OAuth 客户端配置，尚未完成用户授权"
          : "需要完成 OAuth 授权";
      } else {
        sheetOauthStatus.textContent = "";
      }
      callbackWarn.hidden = oauthConfigState.callback_configured !== false;
    }
    function saveDraft() {
      const headerNames = [...rows.children].map(r => r.querySelector("[name=header-name]")?.value.trim() || "").filter(Boolean);
      mcpNonSecretDrafts.set(current?.id || "__create__", {
        name: nameInput.value,
        url: urlInput.value,
        headerNames,
        clientId: clientIdInput.value,
        scopes: scopesInput.value,
      });
    }
    function applyCreateDefaults() {
      const draft = mcpNonSecretDrafts.get("__create__");
      nameInput.value = draft?.name || "";
      urlInput.value = draft?.url || "";
      clientIdInput.value = draft?.clientId || "";
      scopesInput.value = draft?.scopes || "";
      rows.replaceChildren();
      const names = draft?.headerNames?.length ? draft.headerNames : [""];
      names.forEach(n => addHeaderRow({ name: n, configured: false }));
      fields.disabled = false;
      loadBanner.hidden = true;
      retry.hidden = true;
      deleteWrap.hidden = true;
      if (expandOAuth || isGoogleWorkspaceUrl(urlInput.value) || draft?.clientId) oauthDetails.open = true;
      syncOAuthUi();
    }
    async function loadExistingConfig() {
      const path = "/mcp-servers/" + enc(current.id);
      fields.disabled = true;
      saveBtn.disabled = true;
      loadBanner.hidden = false;
      headerNote.textContent = "正在读取配置…";
      retry.hidden = true;
      try {
        const [hdrRes, oauthRes] = await Promise.all([
          api(path + "/headers"),
          api(path + "/oauth/config").catch(() => null),
        ]);
        if (!form.isConnected) return;
        rows.replaceChildren();
        (hdrRes.headers?.length ? hdrRes.headers : [{}]).forEach(addHeaderRow);
        const cfg = oauthRes?.oauth_config || current._raw?.oauth_config || {};
        oauthConfigState = {
          configured: !!cfg.configured,
          has_client_secret: !!cfg.has_client_secret,
          mode: cfg.mode || "none",
          callback_configured: cfg.callback_configured !== false,
          redirect_uri: cfg.redirect_uri || redirectInput.value || "",
          client_id: cfg.client_id || "",
          scopes: Array.isArray(cfg.scopes) ? cfg.scopes : [],
        };
        if (oauthConfigState.redirect_uri) redirectInput.value = oauthConfigState.redirect_uri;
        clientIdInput.value = oauthConfigState.client_id || "";
        scopesInput.value = oauthConfigState.scopes.join(" ");
        clearClientSecret = false;
        wipeSecretInputs();
        loaded = true;
        dirty = false;
        fields.disabled = false;
        saveBtn.disabled = false;
        loadBanner.hidden = true;
        headerNote.textContent = "";
        deleteWrap.hidden = false;
        if (expandOAuth || oauthConfigState.configured || current._raw?.auth_type === "oauth" || isGoogleWorkspaceUrl(current.url)) {
          oauthDetails.open = true;
        }
        syncOAuthUi();
      } catch (error) {
        if (!form.isConnected) return;
        loaded = false;
        fields.disabled = true;
        saveBtn.disabled = true;
        loadBanner.hidden = false;
        headerNote.textContent = "配置未读取：" + error.message;
        retry.hidden = false;
      }
    }
    async function loadOAuthMeta() {
      try {
        const meta = await api("/mcp-servers/oauth-meta");
        if (!form.isConnected) return;
        if (meta.redirect_uri) redirectInput.value = meta.redirect_uri;
        oauthConfigState.callback_configured = meta.callback_configured !== false;
        syncOAuthUi();
      } catch {
        // Older mocks without /oauth-meta remain functional.
      }
    }

    retry.onclick = () => void loadExistingConfig();
    toggleOauthSecretBtn.onclick = () => toggleEyeButton(toggleOauthSecretBtn, clientSecretInput);
    clearSecretBtn.onclick = () => {
      clearClientSecret = true;
      clientSecretInput.value = "";
      dirty = true;
      syncOAuthUi();
    };
    gmailChipsBox.querySelectorAll("[data-scope-chip]").forEach((btn) => {
      btn.onclick = () => {
        const list = parseScopes(scopesInput.value);
        const scopeVal = btn.dataset.scopeChip;
        const next = list.includes(scopeVal) ? list.filter(s => s !== scopeVal) : [...list, scopeVal];
        scopesInput.value = next.join(" ");
        dirty = true;
        saveDraft();
        syncOAuthUi();
      };
    });
    copyRedirectBtn.onclick = async () => {
      const val = redirectInput.value.trim();
      if (!val) return;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(val);
        else {
          redirectInput.select();
          document.execCommand?.("copy");
        }
        copyRedirectBtn.textContent = "已复制";
        setTimeout(() => { if (copyRedirectBtn.isConnected) copyRedirectBtn.textContent = "复制"; }, 1800);
      } catch {
        setStatus("请长按或手动复制上方回调地址");
      }
    };
    sheetOauthStart.onclick = () => {
      if (isCreate() || dirty) {
        setStatus("请先点击「保存连接」，再发起 OAuth 认证");
        saveBtn.focus();
        return;
      }
      void authorize(current, host, {
        forceConsent: oauthConnected,
        onAuthorized: () => { oauthConnected = true; syncOAuthUi(); },
      });
    };
    sheetOauthRevoke.onclick = async () => {
      if (isCreate() || busy) return;
      busy = true;
      sheetOauthRevoke.disabled = true;
      try {
        const res = await api("/mcp-servers/" + enc(current.id) + "/oauth/revoke", { method: "POST", body: {} });
        oauthConnected = false;
        if (current._raw) current._raw.needs_authorization = !!oauthConfigState.configured;
        oauthDiscoveryCache.delete(current.id + "|" + current.url);
        const row = findMcpRow(current.id);
        if (row) void checkOAuth(row, current, host, true);
        if (res.authorization?.remote_revoke_url) {
          sheetOauthRemote.hidden = false;
          sheetOauthRemote.innerHTML = `已清除本地授权（保留 Client 配置）。若需彻底撤销云端权限，请打开 <a href="${esc(res.authorization.remote_revoke_url)}" target="_blank" rel="noopener noreferrer">Google 账号权限管理页</a>。`;
        } else {
          sheetOauthRemote.hidden = true;
        }
        syncOAuthUi();
        setStatus("已清除本地授权，已保留 Client ID/Secret 配置");
      } catch (error) {
        setStatus(sanitizeMcpError(error.message));
      } finally {
        busy = false;
        if (sheetOauthRevoke.isConnected) sheetOauthRevoke.disabled = false;
      }
    };
    deleteBtn.onclick = async () => {
      if (isCreate() || busy) return;
      if (!confirm("确认删除该 MCP 连接？此操作会同时删除该连接的凭据与助手授权。")) return;
      busy = true;
      deleteBtn.disabled = true;
      try {
        const deletedId = current.id;
        await api("/mcp-servers/" + enc(deletedId), { method: "DELETE" });
        oauthDiscoveryCache.clear();
        mcpNonSecretDrafts.delete(deletedId);
        if (Array.isArray(host.servers)) {
          const idx = host.servers.findIndex(s => s.id === deletedId);
          if (idx >= 0) host.servers.splice(idx, 1);
        }
        wipeSecretInputs();
        await ui.closeSheet?.();
        host.onServersChanged?.();
        ui.notice("连接已删除");
      } catch (error) {
        setStatus(sanitizeMcpError(error.message));
      } finally {
        busy = false;
        if (deleteBtn.isConnected) deleteBtn.disabled = false;
      }
    };

    form.addEventListener("input", () => {
      dirty = true;
      if (clientSecretInput.value !== "") clearClientSecret = false;
      saveDraft();
      syncHeaderControls();
      syncOAuthUi();
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy) return;
      if (!isCreate() && !loaded) {
        setStatus("配置尚未读取，请先重试读取，避免覆盖已有凭据");
        return;
      }
      const nextName = nameInput.value.trim();
      const nextUrl = urlInput.value.trim();
      if (!nextName) { setStatus("请填写名称"); nameInput.focus(); return; }
      try { const u = new URL(nextUrl); if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(); }
      catch { setStatus("请填写有效的 http:// 或 https:// URL"); urlInput.focus(); return; }

      const headers = [];
      for (const row of [...rows.children]) {
        const hName = row.querySelector("[name=header-name]").value.trim();
        const hVal = row.querySelector("[name=header-value]").value;
        if (!hName && !hVal && row.dataset.configured !== "true") continue;
        if (!hName && hVal) { setStatus("请为请求头填写 Header Name"); return; }
        if (!hVal && hName.toLowerCase() !== row.dataset.originalName.toLowerCase() && row.dataset.configured === "true") {
          setStatus("修改请求头名称后，需要重新填写它的值");
          return;
        }
        headers.push({ name: hName, ...(hVal || row.dataset.configured !== "true" ? { value: hVal } : {}) });
      }

      const clientId = clientIdInput.value.trim();
      const clientSecret = clientSecretInput.value;
      const scopes = parseScopes(scopesInput.value);
      let oauthClientPayload;
      if (clientId) {
        oauthClientPayload = {
          client_id: clientId,
          ...(clientSecret ? { client_secret: clientSecret } : clearClientSecret ? { clear_client_secret: true } : {}),
          ...(scopes.length ? { scopes } : {}),
        };
      } else if (oauthConfigState.configured) {
        oauthClientPayload = { clear: true };
      }

      busy = true;
      saveBtn.disabled = true;
      testBtn.disabled = true;
      saveBtn.textContent = "保存中…";
      setStatus("正在加密保存到服务器…");
      try {
        const payload = { name: nextName, url: nextUrl, headers, ...(oauthClientPayload ? { oauth_client: oauthClientPayload } : {}) };
        let res;
        if (isCreate()) {
          res = await api("/mcp-servers/config", { method: "POST", body: payload });
          const created = res.mcp_server;
          const wrapped = {
            id: created.id,
            name: created.name,
            url: created.url,
            enabled: created.enabled === 1 || created.enabled === true,
            _raw: created,
          };
          current = wrapped;
          mcpNonSecretDrafts.delete("__create__");
          if (Array.isArray(host.servers)) host.servers.unshift(wrapped);
          const heading = document.getElementById("sheet-title");
          if (heading && !targetEl) heading.textContent = "编辑 MCP 连接";
          deleteWrap.hidden = false;
        } else {
          res = await api("/mcp-servers/" + enc(current.id) + "/config", { method: "PUT", body: payload });
          const updated = res.mcp_server;
          current.name = updated.name;
          current.url = updated.url;
          current.enabled = updated.enabled === 1 || updated.enabled === true;
          current._raw = updated;
          oauthDiscoveryCache.delete(current.id + "|" + current.url);
          mcpNonSecretDrafts.delete(current.id);
        }
        oauthConnected = !!(current._raw?.auth_type === "oauth" && !current._raw?.needs_authorization);
        wipeSecretInputs();
        dirty = false;
        await loadExistingConfig();
        host.onServersChanged?.();
        setStatus("连接已安全保存");
      } catch (error) {
        setStatus(sanitizeMcpError(error.message));
        ui.notice?.(error.message);
      } finally {
        busy = false;
        if (saveBtn.isConnected) {
          saveBtn.disabled = !isCreate() && !loaded;
          saveBtn.textContent = "保存连接";
        }
        if (testBtn.isConnected) testBtn.disabled = false;
      }
    });

    testBtn.onclick = async () => {
      if (testing || busy) return;
      if (isCreate() || dirty) {
        setStatus("请先点击「保存连接」，再测试连接");
        saveBtn.focus();
        return;
      }
      testing = true;
      clearTimeout(testResetTimer);
      testBtn.disabled = true;
      saveBtn.disabled = true;
      testBtn.textContent = "测试中…";
      setStatus("正在测试连接与发现工具…");
      try {
        const result = await api("/mcp-servers/" + enc(current.id) + "/test", {
          method: "POST",
          body: { allow_disabled_probe: true },
        });
        if (result.test?.status !== "connected") {
          throw new Error(result.test?.detail || result.test?.status || "MCP initialize 未完成");
        }
        const toolCount = result.test?.tools?.tool_count ?? result.test?.tools?.toolCount;
        const protoVal = result.test?.handshake?.protocol ?? result.test?.handshake?.protocolVersion;
        const proto = protoVal ? `协议 ${protoVal} · ` : "";
        let note = `连接成功 · ${proto}${typeof toolCount === "number" ? `发现 ${toolCount} 个工具` : "握手完成"}`;
        if (!current.enabled) {
          note += "（当前已停用；可随时开启）";
        } else {
          try {
            const refreshed = await api("/mcp-servers/" + enc(current.id) + "/tools/refresh", { method: "POST" });
            if (refreshed.refresh?.status === "error") note = "连接成功，但工具目录尚未刷新；请稍后重试测试连接";
          } catch {
            note = "连接成功，但工具目录尚未刷新；请稍后重试测试连接";
          }
        }
        testBtn.textContent = "✓";
        testBtn.setAttribute("aria-label", "测试连接成功");
        setStatus(note);
      } catch (error) {
        testBtn.textContent = "×";
        testBtn.setAttribute("aria-label", "测试连接失败");
        setStatus(sanitizeMcpError(error.message));
      } finally {
        testing = false;
        if (testBtn.isConnected) testBtn.disabled = false;
        if (saveBtn.isConnected) saveBtn.disabled = !isCreate() && !loaded;
        testResetTimer = setTimeout(() => {
          if (testBtn.isConnected) {
            testBtn.textContent = "测试连接";
            testBtn.setAttribute("aria-label", "测试连接");
          }
        }, 5000);
      }
    };

    if (isCreate()) {
      applyCreateDefaults();
      void loadOAuthMeta();
    } else {
      nameInput.value = current.name || "";
      urlInput.value = current.url || "";
      await Promise.all([loadExistingConfig(), loadOAuthMeta()]);
    }
  }
  async function server(root, item, host) {
    return openServerSheet({ mode: "edit", item, host, targetEl: root });
  }
  async function storage(root, host) {
    const bytes = n => Number(n) >= 1073741824 ? (n / 1073741824).toFixed(2) + " GiB" : Number(n) >= 1048576 ? (n / 1048576).toFixed(2) + " MiB" : (n / 1024).toFixed(1) + " KiB";
    root.innerHTML = '<p data-storage-summary role="status">正在读取…</p><p class="fineprint">云端附件用量，不含头像与本机缓存。聊天或生成快照仍使用的文件暂受保护；删除对应聊天后可清理。删除只影响选中的附件。</p><button class="quiet" data-storage-refresh>刷新</button><div data-storage-files></div><button class="quiet" data-storage-more hidden>更多文件</button>';
    const list=root.querySelector('[data-storage-files]'), summary=root.querySelector('[data-storage-summary]'), more=root.querySelector('[data-storage-more]');let cursor=null,busy=false;
    async function load(append=false) {
      if(busy)return;busy=true;more.disabled=true;
      try {
        const data=await host.api('/attachments/storage'+(append&&cursor?'?cursor='+enc(cursor):''));if(!root.isConnected)return;
        summary.textContent='已用 '+bytes(data.storage.used_bytes)+' / '+bytes(data.storage.total_bytes)+' · 单文件 '+bytes(data.storage.max_file_bytes);
        if(!append)list.replaceChildren();
        for(const file of data.files){
          const row=document.createElement('div');row.className='storage-file row';row.dataset.file=file.id;
          const unavailable = file.referenced ? '使用中' : file.status==='delete_pending' ? '清理中' : '暂不可删';
          row.innerHTML='<div class="row-body"><strong>'+esc(file.original_name || '未命名附件')+'</strong><small>'+esc(bytes(file.size_bytes))+' · '+esc(file.referenced?'请先删除引用它的聊天':file.status==='ready'?'未被聊天引用':file.status==='delete_pending'?'清理中':file.status)+'</small></div><button type="button" class="quiet danger" data-storage-delete '+(file.can_delete?'':'disabled')+'>'+esc(file.can_delete?'删除':unavailable)+'</button>';
          row.querySelector('button').onclick=async()=>{
            const button=row.querySelector('button');if(button.disabled)return;button.disabled=true;button.textContent='删除中…';
            try{await host.api('/attachments/'+enc(file.id),{method:'DELETE'});await load();}
            catch(error){host.ui.notice(error.message);button.disabled=false;button.textContent='删除';}
          };list.append(row);
        }
        if(!list.children.length)list.innerHTML='<p class="zero">还没有附件，小屋很轻。</p>';
        cursor=data.storage.next_cursor;more.hidden=!cursor;
      }catch(error){if(root.isConnected)summary.textContent='读取失败：'+error.message;}
      finally{busy=false;more.disabled=false;}
    }
    root.querySelector('[data-storage-refresh]').onclick=()=>void load();more.onclick=()=>void load(true);await load();
  }
  const functionMounts=new WeakMap();
  async function functionModels(target,host,section){
    if(!target||functionMounts.has(target))return functionMounts.get(target);
    const task=(async()=>{
      const {api,ui}=host;
      const current=()=>target.isConnected&&(!host.isCurrent||host.isCurrent());
      target.setAttribute('aria-busy','true');
      const loading=document.createElement('p');loading.className='fineprint';loading.setAttribute('role','status');loading.textContent='正在读取功能模型…';target.replaceChildren(loading);
      const loaded=await Promise.allSettled(['/function-models','/function-models/stt','/function-models/memory','/function-models/stickers'].map(path=>api(path)));
      if(!current())return;
      const root=document.createElement('div');
      const errorBlock=(label,error)=>{const node=document.createElement('p');node.className='fineprint';node.setAttribute('role','status');node.textContent=label+' · '+(error?.message||'暂时无法读取，请返回重试');return node;};
    let data=loaded[0].status==='fulfilled'?loaded[0].value:null;
    if(!data){root.append(errorBlock('工具搜索模型',loaded[0].reason));}else{
    root.innerHTML='<details class="paper-fold"><summary>工具搜索模型</summary><div class="paper-fold-body" data-selector></div></details>';
    const body=root.querySelector('[data-selector]');
    let connection=data.selection?.connection_id||'',model=data.selection?.model||'',pending=Promise.resolve(),serial=0;
    const providers=window.YanlanSettings.choice(body,'提供商',[['','未选择'],...data.connections.map(c=>[c.id,c.name])],connection);
    const modelRoot=document.createElement('div');body.append(modelRoot);
    function autoSave(){
      const selection=connection&&model?{connection_id:connection,model}:null,revision=++serial;
      pending=pending.then(async()=>{
        root.setAttribute('aria-busy','true');
        try{data=await api('/function-models',{method:'PUT',body:{selection,version:data.version}});}
        catch(e){
          ui.notice(e.message);
          try{data=await api('/function-models');}catch{/* Preserve last confirmed state if offline. */}
          if(revision===serial&&root.isConnected){connection=data.selection?.connection_id||'';model=data.selection?.model||'';providers.value=connection;renderModels();}
        }finally{root.removeAttribute('aria-busy');}
      });
    }
    function renderModels(){
      modelRoot.replaceChildren();const items=data.connections.find(c=>c.id===connection)?.models||[];
      const models=window.YanlanSettings.choice(modelRoot,'模型',[['','未选择'],...items.map(m=>[m.id,m.name])],model);
      models.addEventListener('change',()=>{model=models.value;if(!model){connection='';providers.value='';renderModels();}autoSave();});
    }
    providers.addEventListener('change',()=>{connection=providers.value;model='';renderModels();if(!connection)autoSave();});renderModels();
    }
    let stt=loaded[1].status==='fulfilled'?loaded[1].value:null;
    if(!stt||!data){root.append(errorBlock('语音转文字模型',loaded[1].reason));}else{const future=window.YanlanSettings.fold(root,'语音转文字模型');
    const label=document.createElement('p');label.className='fineprint';label.textContent='仅保存配置，语音识别尚未接线';future.append(label);
    const cp=window.YanlanSettings.choice(future,'提供商',[['','未选择'],...data.connections.map(c=>[c.id,c.name])],stt.selection?.connection_id||'');const mr=document.createElement('div');future.append(mr);let save=Promise.resolve();
    function sttModels(){mr.replaceChildren();const m=window.YanlanSettings.choice(mr,'模型',[['','未选择'],...(data.connections.find(c=>c.id===cp.value)?.models||[]).map(m=>[m.id,m.name])],stt.selection?.model||'');m.onchange=()=>{const selection=cp.value&&m.value?{connection_id:cp.value,model:m.value}:null;save=save.then(async()=>{try{stt=await api('/function-models/stt',{method:'PUT',body:{selection,version:stt.version}});}catch(e){ui.notice(e.message);stt=await api('/function-models/stt');cp.value=stt.selection?.connection_id||'';sttModels();}});};}
    cp.onchange=()=>{stt={...stt,selection:null};sttModels();};sttModels();
    }
    if(loaded[2].status==='fulfilled')await memoryModels(root,{api,ui},loaded[2].value);else root.append(errorBlock('记忆功能模型',loaded[2].reason));
    if(loaded[3]?.status==='fulfilled')await stickerEmbeddingModel(root,{api,ui},loaded[3].value);else if(loaded[3])root.append(errorBlock('表情包 Embedding 模型',loaded[3].reason));

      if(!current())return;
      if(section){
        const headings={stt:'语音转文字模型',reviewer:'记忆召回审核模型',inspector:'记忆整理员模型',embedding:'记忆 Embedding 模型',stickers:'表情包 Embedding 模型'};
        const matching=[...root.children].find(node=>node.querySelector(':scope > summary')?.textContent?.trim()===headings[section]);
        if(matching)root.replaceChildren(matching.querySelector('.paper-fold-body'));
        else {
          const error=[...root.children].find(node=>node.getAttribute('role')==='status'&&
            (node.textContent.startsWith(headings[section])||node.textContent.startsWith('记忆功能模型')));
          root.replaceChildren(error||errorBlock(headings[section],null));
        }
      }
      target.replaceChildren(root);target.dataset.functionModelsMounted='true';target.removeAttribute('aria-busy');
    })();functionMounts.set(target,task);return task;
  }
  async function stickerEmbeddingModel(root,host,loaded){
    let data=loaded??await host.api('/function-models/stickers');
    let model=data.model??{purpose:'sticker_embedding',version:0,selection:null,status:'unconfigured'};
    const body=window.YanlanSettings.fold(root,'表情包 Embedding 模型');
    const hint=document.createElement('p');hint.className='fineprint';hint.textContent='可选增强 · 仅用于表情包名称语义匹配，与记忆 Embedding 完全独立；未配置时使用本地精确与模糊匹配。';body.append(hint);
    const form=document.createElement('form');form.className='form';form.dataset.stickerEmbeddingForm='true';body.append(form);
    const available=(data.connections||[]).filter(c=>c.embedding_adapter);
    const provider=window.YanlanSettings.choice(form,'提供商',[['','未选择'],...available.map(c=>[c.id,c.name])],model.selection?.connection_id||'');
    form.insertAdjacentHTML('beforeend',field('实际模型 ID','model',model.selection?.model||'')+'<label>输出维度（可留空）<input name="dimensions" type="number" min="1" max="16000" value="'+esc(model.selection?.dimensions||'')+'"></label><button class="primary">保存模型</button><p class="fineprint" data-model-state role="status"></p>');
    const note=form.querySelector('[data-model-state]');
    form.elements.model.required=false;
    const statusLabel=s=>({verified:'已验证',unverified:'首次使用时自动校验',connection_unavailable:'连接已失效，已自动回退本地匹配',unconfigured:'未配置（当前使用本地匹配）'}[s]||'未配置');
    note.textContent=statusLabel(model.status);
    provider.addEventListener('change',()=>{form.elements.model.value='';form.elements.dimensions.value='';note.textContent=provider.value?'尚未保存 · 请填写实际模型 ID':'尚未保存 · 保存后将仅使用本地匹配';});
    for(const input of form.querySelectorAll('input'))input.addEventListener('input',()=>{note.textContent='尚未保存';});
    form.onsubmit=async e=>{
      e.preventDefault();
      const value=form.elements.model.value.trim(),dim=form.elements.dimensions?.value;
      if(provider.value&&!value){note.textContent='请选择或填写实际模型 ID';return;}
      const selection=provider.value&&value?{connection_id:provider.value,model:value,...(dim?{dimensions:Number(dim)}:{})}:null;
      const controls=[...form.querySelectorAll('button,input')];controls.forEach(n=>n.disabled=true);note.textContent='保存中…';
      try{
        const result=await host.api('/function-models/stickers',{method:'PUT',body:{selection,version:model.version}});
        model=result.model;
        note.textContent='已保存 · '+statusLabel(model.status);
      }catch(error){
        try{
          const current=await host.api('/function-models/stickers');
          model=current.model;
          provider.value=model.selection?.connection_id||'';
          form.elements.model.value=model.selection?.model||'';
          form.elements.dimensions.value=model.selection?.dimensions||'';
        }catch{/* Keep failed edits visible offline. */}
        note.textContent=error.message;
      }finally{controls.forEach(n=>n.disabled=false);}
    };
  }
  async function memoryModels(root,host,loaded){
    const data=loaded??await host.api('/function-models/memory');
    for(const purpose of ['embedding','inspector','reviewer']){
      let model=data.models.find(m=>m.purpose===purpose)??{purpose,version:0,selection:null,status:'unconfigured'};
      const body=window.YanlanSettings.fold(root,purpose==='embedding'?'记忆 Embedding 模型':purpose==='reviewer'?'记忆召回审核模型':'记忆整理员模型');
      const form=document.createElement('form');form.className='form';body.append(form);
      const available=data.connections.filter(c=>purpose!=='embedding'||c.embedding_adapter);
      const provider=window.YanlanSettings.choice(form,'提供商',[['','未选择'],...available.map(c=>[c.id,c.name])],model.selection?.connection_id||'');
      form.insertAdjacentHTML('beforeend',field('实际模型 ID','model',model.selection?.model||'')+(purpose==='embedding'?'<label>输出维度（可留空）<input name="dimensions" type="number" min="1" max="16000" value="'+esc(model.selection?.dimensions||'')+'"></label>':'')+'<button class="primary">保存模型</button><p class="fineprint" data-model-state role="status"></p>');
      const note=form.querySelector('[data-model-state]');
      form.elements.model.required=false;
      let inspectorModel=null;

      if(purpose==='embedding')provider.addEventListener('change',()=>{form.elements.model.value='';form.elements.dimensions.value='';note.textContent='尚未保存 · 请填写实际模型 ID';});
      if(purpose!=='embedding'){
        form.elements.model.closest('label').remove();const target=document.createElement('div');form.insertBefore(target,form.firstChild.nextSibling);
        let chosen=model.selection?.model||'';
        const draw=()=>{target.replaceChildren();inspectorModel=window.YanlanSettings.choice(target,'模型',[['','未选择'],...(data.connections.find(c=>c.id===provider.value)?.models||[]).filter(m=>purpose!=='reviewer'||m.reviewer_compatible!==false).map(m=>[m.id,m.name])],chosen);};provider.addEventListener('change',()=>{chosen='';draw();});draw();
      }

      note.textContent=purpose==='reviewer'?(model.status==='connection_unavailable'?'连接或模型已失效，请重新选择；不会调用审核器':'用于新 V1 与影子对照'):purpose==='inspector'?'用于记忆体检':({verified:'已验证',unverified:'首次使用时自动校验',connection_unavailable:'连接已失效',unconfigured:'未配置'}[model.status]);
      if(purpose==='embedding')for(const input of form.querySelectorAll('input'))input.addEventListener('input',()=>{note.textContent='尚未保存';});
      form.onsubmit=async e=>{e.preventDefault();const value=purpose!=='embedding'?inspectorModel.value:form.elements.model.value.trim(),dim=form.elements.dimensions?.value;if(provider.value&&!value){note.textContent='请选择或填写实际模型 ID';return;}const selection=provider.value&&value?{connection_id:provider.value,model:value,...(dim?{dimensions:Number(dim)}:{})}:null;
        const controls=[...form.querySelectorAll('button,input')];controls.forEach(n=>n.disabled=true);note.textContent='保存中…';
        try{const result=await host.api('/function-models/memory/'+purpose,{method:'PUT',body:{selection,version:model.version}});model=result.models.find(m=>m.purpose===purpose);note.textContent='已保存';}
        catch(error){try{const current=await host.api('/function-models/memory');model=current.models.find(m=>m.purpose===purpose);provider.value=model.selection?.connection_id||'';if(form.elements.model)form.elements.model.value=model.selection?.model||'';else {provider.dispatchEvent(new Event('change'));inspectorModel.value=model.selection?.model||'';}if(form.elements.dimensions)form.elements.dimensions.value=model.selection?.dimensions||'';}catch{/* Keep failed edits visible offline. */}note.textContent=error.message;}
        finally{controls.forEach(n=>n.disabled=false);}
      };
    }
  }
  async function memorySettings(root,pid,host){
    const path='/agents/'+enc(pid)+'/memory-recall-reviewer';
    let data=await host.api(path),busy=false;
    if(!root.isConnected)return;
    root.classList.add('paper-settings','memory-settings-page');
    const form=document.createElement('form');form.className='form memory-recall-simple';
    const mode=window.YanlanSettings.choice(form,'召回方式',[['classic','经典关键词'],['v1','新召回 V1']],data.formal_mode||'classic');
    const shadow=document.createElement('label');shadow.className='switch memory-shadow-row';shadow.append(document.createTextNode('影子对照'));
    const toggle=document.createElement('input');toggle.type='checkbox';toggle.name='shadow';toggle.checked=data.config.mode==='shadow';shadow.append(toggle);form.append(shadow);
    form.insertAdjacentHTML('beforeend','<div class="actions memory-actions"><button type="submit" class="primary">保存</button><button type="button" class="quiet" data-models>功能模型</button></div><p class="fineprint inline-status" role="status" data-state></p>');
    const note=form.querySelector('[data-state]');form.querySelector('[data-models]').onclick=()=>host.ui.go('function-models');
    const details=window.YanlanSettings.fold(form,'对照与诊断');
    const refresh=document.createElement('button');refresh.type='button';refresh.className='quiet';refresh.textContent='刷新';details.append(refresh);
    const recent=document.createElement('div');recent.className='memory-reviewer-recent';details.append(recent);
    root.replaceChildren(form);
    const labels={model_unconfigured:'审核模型未配置',model_unavailable:'审核连接不可用',queued:'排队中',running:'检索中',completed:'已完成',failed:'未完成',uncertain:'执行结果待核对，未重复调用',skipped:'已跳过',selected:'审核完成',empty:'审核完成 · 零条',no_candidates:'没有相关候选',reviewer_model_unconfigured:'审核模型未配置',reviewer_model_unavailable:'审核连接不可用',embedding_model_unconfigured:'Embedding 模型未配置',reviewer_source_changed:'本轮输入或周期已变化',reviewer_output_exhausted:'上游输出已耗尽',reviewer_cancelled:'已取消',reviewer_context_limit:'审核模型窗口不足',reviewer_invalid_json:'审核返回格式无效',reviewer_invalid_schema:'审核返回结构无效',reviewer_invalid_ids:'审核返回了未提供的编号',reviewer_rate_limit:'提供商限流',reviewer_stream_interrupted:'审核连接中断',reviewer_provider_failed:'审核上游异常',reviewer_provider_overloaded:'审核上游过载',reviewer_unexpected_tool:'审核触发了意外工具调用',reviewer_empty_response:'审核返回为空',reviewer_timeout:'审核超时',execution_uncertain_no_retry:'执行结果待核对，未重复调用'};
    const label=value=>labels[value]||value;
    function paint(){
      mode.value=data.formal_mode||'classic';toggle.checked=data.config.mode==='shadow';
      note.textContent=label(data.state==='ready'?'审核就绪':data.state==='off'?'':data.state)+(data.state!=='off'&&data.embedding_state==='model_unconfigured'?' · Embedding 未配置':'');
      recent.replaceChildren();
      if(host.diagnosticsOnly){
        const index=document.createElement('p');index.className='fineprint';
        const labels={ready:'可用',failed:'失败',queued:'排队中',running:'处理中',stale:'需更新'};
        index.textContent='索引状态 · '+(data.index??[]).map(row=>(labels[row.state]??row.state)+' '+row.n).join(' · ');
        recent.append(index);
      }
      if(data.index?.some(x=>x.state==='failed'&&x.n)){const retry=document.createElement('button');retry.type='button';retry.className='quiet';retry.textContent='重试失败索引';retry.onclick=async()=>{retry.disabled=true;try{const result=await host.api('/agents/'+enc(pid)+'/memory-retrieval/reindex',{method:'POST',body:{}});note.textContent=result.queued?'已安排重试':'没有可安全重试的请求；结果不明的调用已保留';}catch(e){note.textContent=e.message;}finally{retry.disabled=false;}};recent.append(retry);}
      if(!data.recent.length){const empty=document.createElement('p');empty.className='fineprint';empty.textContent='还没有记录';recent.append(empty);}
      for(const r of data.recent){
        const item=document.createElement('details');item.className='paper-fold memory-run-item';
        const title=document.createElement('summary'),m=r.metrics||{};
        title.textContent=new Date(r.created_at).toLocaleString()+' · '+label(m.reason||r.status);item.append(title);
        const body=document.createElement('div');body.className='paper-fold-body';item.append(body);
        const status=document.createElement('p');status.className='fineprint';
        const parts=['候选 '+(m.candidate_count??'—'),'送审 '+(m.sent_count??'—'),'初选 '+(m.reviewer_selected_count??m.selected_count??'—'),'生效 '+(m.effective_recall_units??m.selected_count??'—')];
        if(m.included_dependencies)parts.push('关联人物 '+m.included_dependencies);
        if(m.skipped_same_epoch)parts.push('同周期去重 '+m.skipped_same_epoch);
        if(m.cutoff_excluded)parts.push('同轮隔离 '+m.cutoff_excluded);
        if(m.batch_count)parts.push((m.batches_completed??0)+'/'+m.batch_count+' 批'+(m.batches_failed?'（失败 '+m.batches_failed+'）':'')+(m.batches_uncertain?'（未知 '+m.batches_uncertain+'）':''));
        status.textContent=parts.join(' · ');body.append(status);
        if(m.vector_reason&&m.vector_reason!=='current_query'){const vector=document.createElement('p');vector.className='fineprint';vector.textContent='向量：'+label(m.vector_reason)+' · 保留关键词检索';body.append(vector);}
        if(m.partial_source_evidence){const partial=document.createElement('p');partial.className='fineprint';partial.textContent='早期上下文存在部分缺损，已安全忽略'+(m.skipped_history_count?'（'+m.skipped_history_count+' 条）':'');body.append(partial);}
        if(r.conversation_id){
          const diagnostics=document.createElement('div');diagnostics.className='recall-diagnostics';body.append(diagnostics);
          item.addEventListener('toggle',async()=>{if(!item.open||item.dataset.loaded)return;item.dataset.loaded='true';diagnostics.textContent='读取中…';try{
            const d=await host.api('/conversations/'+enc(r.conversation_id)+'/generations/'+enc(r.generation_id)+'/memory-compare/diagnostics');if(!item.isConnected)return;
            diagnostics.replaceChildren();const usage=document.createElement('p');usage.className='fineprint';usage.textContent='输入 '+(d.metrics?.input_tokens??'—')+' / 输出 '+(d.metrics?.output_tokens??'—')+' Token'+(d.metrics?.total_duration_ms!==undefined?' · '+Math.round(d.metrics.total_duration_ms/1000)+' 秒':'');diagnostics.append(usage);
            for(const c of d.evidence?.candidates||[]){const line=document.createElement('p');line.className='fineprint';line.textContent=(c.title||c.id)+' · BM25 #'+(c.bm25_rank||'—')+' · 向量 #'+(c.vector_rank||'—')+' · 分数 '+(typeof c.score==='number'?c.score.toFixed(3):'—');diagnostics.append(line);}
            if(d.next_cursor){const more=document.createElement('button');more.type='button';more.className='quiet';more.textContent='继续查看';diagnostics.append(more);let cursor=d.next_cursor;more.onclick=async()=>{more.disabled=true;try{const next=await host.api('/conversations/'+enc(r.conversation_id)+'/generations/'+enc(r.generation_id)+'/memory-compare/diagnostics?after='+enc(cursor));for(const c of next.evidence?.candidates||[]){const line=document.createElement('p');line.className='fineprint';line.textContent=(c.title||c.id)+' · 分数 '+(typeof c.score==='number'?c.score.toFixed(3):'—');diagnostics.insertBefore(line,more);}cursor=next.next_cursor;if(!cursor)more.remove();}catch(e){note.textContent=e.message;}finally{more.disabled=false;}};}
          }catch(e){diagnostics.textContent=e.message;delete item.dataset.loaded;}});
        }
        recent.append(item);
      }
      if(data.next_cursor){const more=document.createElement('button');more.type='button';more.className='quiet';more.textContent='更早记录';recent.append(more);more.onclick=async()=>{if(busy)return;busy=true;more.disabled=true;try{const older=await host.api(path+'?before='+enc(data.next_cursor));data={...data,recent:[...data.recent,...older.recent],next_cursor:older.next_cursor};if(root.isConnected){const draft=mode.value,comparison=toggle.checked;paint();mode.value=draft;toggle.checked=comparison;window.YanlanPencilSwitch?.sync(toggle);}}catch(e){note.textContent=e.message;}finally{busy=false;more.disabled=false;}};}
      window.YanlanPencilSwitch?.enhance(form);window.YanlanPencilSwitch?.sync(toggle);
    }
    form.addEventListener('change',()=>{note.textContent='尚未保存';});
    async function action(save){if(busy)return;busy=true;const controls=[...form.querySelectorAll('button,input')];controls.forEach(n=>n.disabled=true);note.textContent=save?'保存中…':'读取中…';try{data=save?await host.api(path,{method:'PUT',body:{version:data.config.version,mode:toggle.checked?'shadow':'off',formal_mode:mode.value,retrieval_version:data.retrieval_version}}):await host.api(path);if(root.isConnected){paint();if(save)note.textContent=data.state==='off'||data.state==='ready'&&data.embedding_state!=='model_unconfigured'?'已保存':note.textContent+' · 已保存';}}catch(e){note.textContent=e.message;}finally{busy=false;controls.forEach(n=>n.disabled=false);}}
    form.onsubmit=e=>{e.preventDefault();void action(true);};refresh.onclick=()=>void action(false);paint();if(host.diagnosticsOnly){const section=details.closest('details');for(const child of form.children)child.hidden=child!==section&&child!==note;if(section)section.open=true;}
  }
  window.YanlanDiaryResources = { inlineMcpDirty: () => Boolean(activeMcpSheet?.isDirty?.()), provider, server, servers, authorize, openServerSheet, clearPrivateState, storage, functionModels, memoryModels, memorySettings };
})();
