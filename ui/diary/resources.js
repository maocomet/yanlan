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
  const oauthStarting = new Set(), oauthTimers = new Map();
  async function authorize(item, host) {
    if (oauthStarting.has(item.id)) return;
    clearInterval(oauthTimers.get(item.id));oauthTimers.delete(item.id);
    const popup = window.open("about:blank", "_blank");
    if (!popup) { host.ui.notice("请允许打开认证网页后重试");return; }
    popup.opener = null;oauthStarting.add(item.id);
    try {
      const path = "/mcp-servers/" + enc(item.id);
      if (item._raw.auth_type !== "oauth") {
        await host.api(path + "/oauth/configure", { method: "POST", body: {} });
        item._raw.auth_type = "oauth";
      }
      const result = await host.api(path + "/oauth/start", { method: "POST", body: {}, signal: AbortSignal.timeout(45000) });
      const url = new URL(result.authorization.url);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("认证地址无效");
      popup.location.replace(url.href);
      host.ui.notice("请在认证网页完成授权，然后返回檐岚");
      const began = Date.now();let reading = false;
      const timer = setInterval(async () => {
        const row = [...document.querySelectorAll("[data-mcp-row]")].find(row => row.dataset.mcpRow === item.id);
        if (!row || Date.now() - began > 10 * 60 * 1000) { clearInterval(timer);oauthTimers.delete(item.id);return; }
        if (document.hidden || reading) return;reading = true;
        try {
          const state = await host.api(path + "/oauth/status");
          if (state.authorization?.connected) {
            clearInterval(timer);oauthTimers.delete(item.id);item._raw.needs_authorization = false;
            paintMcpAuth(row, { state: "oauth", authenticated: true });
            host.ui.notice("OAuth 认证已完成；可以测试连接");
          }
        } catch { clearInterval(timer);oauthTimers.delete(item.id); } finally { reading = false; }
      }, 2000);oauthTimers.set(item.id, timer);
    } catch (error) { popup.close();host.ui.notice(error.message); } finally { oauthStarting.delete(item.id); }
  }
  const oauthDiscoveryCache = new Map();
  function paintMcpAuth(row, state) {
    const button = row.querySelector("[data-mcp-oauth]"), toggle = row.querySelector("[data-mcp-toggle]"), note = row.querySelector("[data-oauth-discovery]"), retry = row.querySelector("[data-mcp-check]");
    if (!button) return;
    const ready = state.state === "none" || state.state === "manual" || state.authenticated;
    toggle.hidden = !(ready || (state.state === "unknown" && state.keep_switch !== false));button.hidden = state.state !== "oauth" || !!state.authenticated;
    button.disabled = state.can_authorize === false;button.textContent = "OAuth 认证";
    note.textContent = ready || (state.state === "oauth" && state.can_authorize !== false) ? "" : state.message || "认证状态未确认";
    retry.hidden = ready || (state.state === "oauth" && state.can_authorize !== false);
  }
  async function checkOAuth(row, item, host, force = false) {
    const button = row.querySelector("[data-mcp-oauth]"), note = row.querySelector("[data-oauth-discovery]");
    if (!button || row.dataset.oauthChecking === "true") return;
    row.dataset.oauthChecking = "true";
    const key = item.id + "|" + item.url;
    try {
      if (item._raw.auth_type === "oauth") {
        const result = await host.api("/mcp-servers/" + enc(item.id) + "/oauth/status");
        if (!row.isConnected) return;
        item._raw.needs_authorization = !result.authorization?.connected;
        paintMcpAuth(row, { state: "oauth", authenticated: !!result.authorization?.connected, can_authorize: result.authorization?.can_authorize, message: "需管理员一次性配置檐岚回调地址" });
        return;
      }
      note.textContent = "检查认证…";
      let cached = oauthDiscoveryCache.get(key);
      if (force || !cached || Date.now() - cached.at > 60000) {
        const result = await host.api("/mcp-servers/" + enc(item.id) + "/oauth/discover", { method: "POST", body: {}, signal: AbortSignal.timeout(45000) });
        cached = { at: Date.now(), data: result.discovery };
        if (oauthDiscoveryCache.size >= 100) oauthDiscoveryCache.delete(oauthDiscoveryCache.keys().next().value);
        oauthDiscoveryCache.set(key, cached);
      }
      if (row.isConnected) paintMcpAuth(row, cached.data);
    } catch {
      if (row.isConnected) paintMcpAuth(row, { state: "unknown", keep_switch: item._raw.auth_type !== "oauth", message: "认证状态未确认，连接设置未改变" });
    } finally { row.dataset.oauthChecking = "false"; }
  }
  function servers(root, items, host) {
    const pending = [];
    for (const row of root.querySelectorAll("[data-mcp-row]")) {
      const item = items.find(s => s.id === row.dataset.mcpRow);
      const { toggle } = context(row, host);
      toggle(item, "/mcp-servers/" + enc(item.id));
      row.querySelector("[data-mcp-oauth]")?.addEventListener("click", () => void authorize(item, host));
      row.querySelector("[data-mcp-check]")?.addEventListener("click", () => void checkOAuth(row, item, host, true));
      row.addEventListener("mcp-enabled", () => void checkOAuth(row, item, host, true));
      pending.push(() => row.isConnected && checkOAuth(row, item, host));
    }
    // At most two metadata checks at a time; leaving this page stops starting more.
    const work = async () => { while (pending.length && root.isConnected) await pending.shift()(); };
    void work();void work();
    const statusTimer = setInterval(() => {
      if (!root.isConnected) { clearInterval(statusTimer);return; }
      if (document.hidden) return;
      for (const row of root.querySelectorAll("[data-mcp-row]")) {
        const item = items.find(s => s.id === row.dataset.mcpRow);
        if (item?._raw.auth_type === "oauth") void checkOAuth(row, item, host);
      }
    }, 30000);
  }
  async function server(root, item, host) {
    const { api } = host, path = "/mcp-servers/" + enc(item.id);
    root.innerHTML = `<form class="form" data-edit-mcp data-header-editor>${field("名称", "name", item.name)}${field("服务器 URL", "url", item.url, "url")}<fieldset disabled data-header-fields><div data-rows></div><button class="quiet" type="button" data-add>＋ 添加请求头</button></fieldset><p class="inline-status" data-header-status role="status"></p><button class="quiet" type="button" data-retry-headers hidden>重试读取请求头</button><button class="primary" type="submit">保存连接</button></form><button type="button" class="mcp-test-button" data-test aria-label="测试连接">测试连接</button><p class="inline-status mcp-test-error" role="status" data-test-error></p>${status}`;
    const { bind } = context(root, host), rows = root.querySelector("[data-rows]"), fields = root.querySelector("[data-header-fields]"), note = root.querySelector("[data-header-status]"), retry = root.querySelector("[data-retry-headers]");
    let loaded = false;
    const add = (h = {}) => {
      const row = document.createElement("div");row.className = "header-pair";row.dataset.configured = String(!!h.configured);row.dataset.originalName = h.name || "";
      row.innerHTML = field("Header Name", "header-name", h.name) + `<label>Header Value<input name="header-value" type="password" autocomplete="new-password" placeholder="${h.configured ? "已保存；留空保留原值" : "输入请求头值"}"></label><button type="button" class="quiet" data-remove>移除</button>`;
      row.querySelector("[name=header-name]").required = false;
      row.querySelector("[data-remove]").onclick = () => row.remove();rows.append(row);
    };
    async function loadHeaders() {
      fields.disabled = true;retry.hidden = true;
      try {
        const data = await api(path + "/headers");if (!root.isConnected) return;
        rows.replaceChildren();(data.headers?.length ? data.headers : [{}]).forEach(add);loaded = true;fields.disabled = false;note.textContent = "";
      } catch (error) { loaded = false;note.textContent = "请求头未读取：" + error.message;retry.hidden = false; }
    }
    retry.onclick = () => void loadHeaders();root.querySelector("[data-add]").onclick = () => add();
    bind(root.querySelector("form"), "submit", async (_, fd) => {
      if (!loaded) throw new Error("请求头尚未读取，请重试，避免覆盖已有配置");
      const headers = [...rows.children].map(row => {
        const name = row.querySelector("[name=header-name]").value.trim(), value = row.querySelector("[name=header-value]").value;
        if (!name && !value && row.dataset.configured !== "true") return null;
        if (!value && name.toLowerCase() !== row.dataset.originalName.toLowerCase() && row.dataset.configured === "true") throw new Error("修改请求头名称后，需要重新填写它的值");
        return { name, ...(value || row.dataset.configured !== "true" ? { value } : {}) };
      }).filter(Boolean);
      oauthDiscoveryCache.delete(item.id + "|" + item.url);
      try { await api(path + "/headers", { method: "PUT", body: { headers } }); }
      finally { rows.querySelectorAll("[name=header-value]").forEach(input => input.value = ""); }
      try {
        await api(path, { method: "PATCH", body: { name: String(fd.get("name")).trim(), url: String(fd.get("url")).trim() } });
      } catch { await loadHeaders();throw new Error("请求头已保存；名称或 URL 未保存，请检查后重试"); }
      item.name = String(fd.get("name")).trim();item.url = String(fd.get("url")).trim();await loadHeaders();return "连接已保存";
    });
    const test = root.querySelector("[data-test]"), errorLine = root.querySelector("[data-test-error]");let testing = false, timer;
    test.onclick = async () => {
      if (testing) return;testing = true;const controls = [...root.querySelectorAll("input,button")].filter(n=>!n.disabled);controls.forEach(n=>n.disabled=true);test.disabled = true;clearTimeout(timer);test.textContent = "测试中…";errorLine.textContent = "";
      try {
        const result = await api(path + "/test", { method: "POST" });
        if (result.test?.status !== "connected") throw new Error(result.test?.detail || "MCP initialize 未完成");
        try { const refreshed = await api(path + "/tools/refresh", { method: "POST" });if (refreshed.refresh?.status === "error") throw new Error("tool discovery failed"); }
        catch { errorLine.textContent = "连接成功，但工具目录尚未刷新；请稍后重试测试连接"; }
        test.textContent = "✓";test.setAttribute("aria-label", "测试连接成功");
      } catch (error) {
        test.textContent = "×";test.setAttribute("aria-label", "测试连接失败");
        errorLine.textContent = String(error.message).replace(/(Bearer\s+)[^\s,;]+/gi, "$1[已隐藏]").replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)[^\s,;&]+/gi,"$1[已隐藏]").slice(0, 240);
      } finally {
        testing = false;controls.forEach(n=>{if(n.isConnected)n.disabled=false;});test.disabled = false;
        timer = setTimeout(() => { if (root.isConnected) { test.textContent = "测试连接";test.setAttribute("aria-label", "测试连接");errorLine.textContent = ""; } }, 5000);
      }
    };
    await loadHeaders();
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
  async function functionModels(target,host){
    if(!target||functionMounts.has(target))return functionMounts.get(target);
    const task=(async()=>{
      const {api,ui}=host;
      const current=()=>target.isConnected&&(!host.isCurrent||host.isCurrent());
      target.setAttribute('aria-busy','true');
      const loading=document.createElement('p');loading.className='fineprint';loading.setAttribute('role','status');loading.textContent='正在读取功能模型…';target.replaceChildren(loading);
      const loaded=await Promise.allSettled(['/function-models','/function-models/stt','/function-models/memory'].map(path=>api(path)));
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

      if(!current())return;
      target.replaceChildren(root);target.dataset.functionModelsMounted='true';target.removeAttribute('aria-busy');
    })();functionMounts.set(target,task);return task;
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
      let inspectorModel=null,probeDetails=null;
      const resetProbe=dirty=>{if(!probeDetails)return;probeDetails.querySelector('[data-probe-consent]').checked=false;probeDetails.querySelector('[data-probe]').disabled=dirty;probeDetails.querySelector('[data-probe-state]').textContent='';};
      if(purpose==='embedding')provider.addEventListener('change',()=>{form.elements.model.value='';form.elements.dimensions.value='';note.textContent='尚未保存 · 请填写实际模型 ID';resetProbe(true);});
      if(purpose!=='embedding'){
        form.elements.model.closest('label').remove();const target=document.createElement('div');form.insertBefore(target,form.firstChild.nextSibling);
        let chosen=model.selection?.model||'';
        const draw=()=>{target.replaceChildren();inspectorModel=window.YanlanSettings.choice(target,'模型',[['','未选择'],...(data.connections.find(c=>c.id===provider.value)?.models||[]).filter(m=>purpose!=='reviewer'||m.reviewer_compatible!==false).map(m=>[m.id,m.name])],chosen);};provider.addEventListener('change',()=>{chosen='';draw();});draw();
      }

      note.textContent=purpose==='reviewer'?(model.status==='connection_unavailable'?'连接或模型已失效，请重新选择；不会调用审核器':'仅保存模型；需在伙伴记忆设置中独立同意外发并开启审核影子'):purpose==='inspector'?'只读体检 · 需伙伴独立授权与开关':({verified:'已验证',unverified:'能力未验证',connection_unavailable:'连接已失效',unconfigured:'未配置'}[model.status]);
      if(purpose==='embedding'){
        const details=window.YanlanSettings.fold(body,'能力校验');
        probeDetails=details;
        details.innerHTML='<p class="fineprint">只发送一条虚构校验文本，可能产生费用。保存模型不会调用接口。其他预置连接的 Embedding 能力尚未适配，可添加兼容连接。</p><label class="switch">同意本次校验调用<input type="checkbox" data-probe-consent></label><button type="button" data-probe>校验能力</button><p class="fineprint" data-probe-state role="status"></p>';
        details.querySelector('[data-probe]').onclick=async()=>{const button=details.querySelector('button'),state=details.querySelector('[data-probe-state]');if(!details.querySelector('input').checked){state.textContent='请先同意本次校验';return;}button.disabled=true;try{const result=await host.api('/function-models/memory/verify',{method:'POST',body:{confirm:true}});model=result.models.find(m=>m.purpose===purpose);state.textContent='已验证 · '+model.dimensions+' 维';note.textContent='已验证';}catch(e){state.textContent=e.message;}finally{button.disabled=false;}};
      }
      if(purpose==='embedding')for(const input of form.querySelectorAll('input'))input.addEventListener('input',()=>{resetProbe(true);note.textContent='尚未保存';});
      form.onsubmit=async e=>{e.preventDefault();const value=purpose!=='embedding'?inspectorModel.value:form.elements.model.value.trim(),dim=form.elements.dimensions?.value;if(provider.value&&!value){note.textContent='请选择或填写实际模型 ID';return;}const selection=provider.value&&value?{connection_id:provider.value,model:value,...(dim?{dimensions:Number(dim)}:{})}:null;
        const controls=[...form.querySelectorAll('button,input')];controls.forEach(n=>n.disabled=true);note.textContent='保存中…';
        try{const result=await host.api('/function-models/memory/'+purpose,{method:'PUT',body:{selection,version:model.version}});model=result.models.find(m=>m.purpose===purpose);resetProbe(false);note.textContent=purpose==='embedding'?'已保存 · 尚未验证':'已保存 · 仍需伙伴独立授权';}
        catch(error){try{const current=await host.api('/function-models/memory');model=current.models.find(m=>m.purpose===purpose);provider.value=model.selection?.connection_id||'';if(form.elements.model)form.elements.model.value=model.selection?.model||'';else {provider.dispatchEvent(new Event('change'));inspectorModel.value=model.selection?.model||'';}if(form.elements.dimensions)form.elements.dimensions.value=model.selection?.dimensions||'';resetProbe(false);}catch{/* Keep failed edits visible offline. */}note.textContent=error.message;}
        finally{controls.forEach(n=>n.disabled=false);}
      };
    }
  }
  async function memorySettings(root,pid,host){
    const path='/agents/'+enc(pid)+'/memory-retrieval';const loaded=await Promise.allSettled([host.api(path),host.api('/agents/'+enc(pid)+'/memory-recall-reviewer')]);if(loaded[0].status!=='fulfilled')throw loaded[0].reason;if(!root.isConnected)return;let data=loaded[0].value,cursor='';
    root.classList.add('paper-settings','memory-settings-page');
    const overview=document.createElement('header');overview.className='memory-settings-overview';
    const formal=document.createElement('p');formal.className='recall-formal-mode';formal.textContent='召回方式 · 经典关键词（当前正式）';
    const budget=document.createElement('p');budget.className='fineprint';budget.textContent='每轮至多 4 条 RECALL · 约 4000 Token · ALWAYS 独立';
    overview.append(formal,budget);

    const reviewRoot=document.createElement('section');reviewRoot.className='memory-settings-section';
    const retrievalSection=document.createElement('section');retrievalSection.className='memory-settings-section memory-retrieval-section';
    const retrievalTitle=document.createElement('h2');retrievalTitle.className='memory-section-title';retrievalTitle.textContent='向量索引与外发';
    const form=document.createElement('form');form.className='form memory-retrieval-form';
    const mode=document.createElement('input');mode.type='hidden';mode.value='off';form.append(mode);
    const information=document.createElement('p');information.className='fineprint memory-section-sub';form.append(information);

    const scopes=window.YanlanSettings.fold(form,'授权与每日限额');
    const names=[['index','记忆索引','正文与追加，用于建索引'],['query','即时查询','V1 影子开启时外发原句'],['inspector','夜间检查','只读体检，可能计费']];
    for(const[key,title,description]of names){
      scopes.insertAdjacentHTML('beforeend','<div class="memory-toggle-item"><label class="switch">'+title+'<input type="checkbox" name="'+key+'"></label><p class="fineprint">'+description+'</p></div>');
    }
    scopes.insertAdjacentHTML('beforeend','<p class="fineprint" data-consent-destinations></p>');
    const limits=document.createElement('div');limits.className='recall-limits';scopes.append(limits);
    limits.innerHTML='<label>每日输入 Token (UTC)<input name="daily_tokens" type="number" min="1000" max="1000000" inputmode="numeric"></label><label>每日请求数 (UTC)<input name="daily_requests" type="number" min="1" max="1000" inputmode="numeric"></label>';
    form.insertAdjacentHTML('beforeend','<div class="actions memory-actions"><button class="primary" type="submit">保存设置</button></div><p class="fineprint inline-status" data-retrieval-status role="status"></p>');
    const note=form.querySelector('[data-retrieval-status]');
    const markRetrievalDirty=e=>{e.stopPropagation();note.textContent='尚未保存';};
    form.addEventListener('change',markRetrievalDirty);
    form.addEventListener('input',markRetrievalDirty);

    const maintenance=document.createElement('details');maintenance.className='paper-fold memory-maintenance';
    maintenance.innerHTML='<summary>索引与维护</summary><div class="paper-fold-body"><div class="actions memory-actions"><button type="button" data-reindex>建立一批索引</button><button type="button" class="quiet" data-refresh>刷新状态</button></div><p class="fineprint" data-index-stats role="status"></p><details class="paper-fold memory-danger-fold"><summary>清理向量</summary><div class="paper-fold-body"><p class="fineprint">仅清理派生索引，不删除正式记忆。</p><div class="actions memory-actions"><button type="button" class="danger" data-erase>确认清理向量</button></div></div></details></div>';
    const actions=maintenance.querySelector('.actions');
    const stats=maintenance.querySelector('[data-index-stats]');
    retrievalSection.append(retrievalTitle,form,maintenance);
    root.replaceChildren(overview,reviewRoot,retrievalSection);

    const recallState=reason=>({hybrid:'混合召回',embedding_timeout:'查询超时，已回退关键词',query_not_authorized:'未授权查询，使用关键词',configuration_changed:'配置已变化，使用关键词',query_plan_changed:'上下文已变化，使用关键词',vector_unavailable:'向量不可用，使用关键词',embedding_quota_or_consent:'额度或并发受限，使用关键词',retrieval_unavailable:'查询不可用，使用关键词',preflight_unavailable:'查询未就绪，使用关键词'}[reason]|| (reason?'关键词回退 · '+reason:'暂无'));
    function paint(){
      scopes.querySelector('[data-consent-destinations]').textContent='接收方：索引 / 查询 → '+(data.model?data.model.name+' · '+data.model.model:'未配置')+'；夜间检查 → '+(data.inspector?data.inspector.name+' · '+data.inspector.model:'未配置')+'。独立授权，撤回仅停止新调用。';
      mode.value='off';
      for(const[key]of names){
        const consent=data.config.consents[key],target=key==='inspector'?data.inspector:data.model;
        form.elements[key].checked=consent?.allowed===true&&!!target&&consent.fingerprint===target.fingerprint;
        form.elements[key].closest('label').title=target?target.name+' · '+target.model:'尚未配置对应模型';
      }
      form.elements.daily_tokens.value=data.config.daily_tokens;form.elements.daily_requests.value=data.config.daily_requests;
      for(const input of form.querySelectorAll('input[type=checkbox]'))window.YanlanPencilSwitch?.sync(input);
      information.textContent=(data.model?data.model.name+' · '+data.model.model:'未配置 Embedding 模型')+' · '+(data.config.version>0&&data.config.embedding_enabled===false?'旧授权已保留，请确认独立授权并保存':!data.model?.verified?'能力待验证':data.vector_available?'向量库可用':'向量库不可用，继续关键词召回');
      stats.textContent='已就绪 '+(data.index.find(i=>i.state==='ready')?.n||0)+' · 最近影子检索 '+(data.recent[0]?.metrics?.reason||'暂无')+' · 最近自动召回 '+recallState(data.automatic?.[0]?.metrics?.reason)+(data.automatic?.[0]?.metrics?' · 新增 '+(data.automatic[0].metrics.injectedCount??0)+' 条':'');
    }
    await reviewerSettings(reviewRoot,pid,host,loaded[1]);
    let busy=false;
    async function run(fn){if(busy)return;busy=true;const controls=[...root.querySelectorAll('button,input')];controls.forEach(n=>n.disabled=true);note.textContent='处理中…';try{await fn();if(!root.isConnected)return;data=await host.api(path);paint();note.textContent='已保存';}catch(error){note.textContent=error.message;try{data=await host.api(path);if(root.isConnected)paint();}catch{/* Preserve visible values on connection failure. */}}finally{busy=false;controls.forEach(n=>n.disabled=false);}}
    form.onsubmit=e=>{e.preventDefault();const body={embedding_protocol:2,version:data.config.version,mode:mode.value,consents:Object.fromEntries(names.map(([key])=>[key,form.elements[key].checked])),daily_tokens:Number(form.elements.daily_tokens.value),daily_requests:Number(form.elements.daily_requests.value)};void run(()=>host.api(path,{method:'PUT',body}));};
    actions.querySelector('[data-refresh]').onclick=()=>void run(async()=>{});
    actions.querySelector('[data-reindex]').onclick=()=>void run(async()=>{const result=await host.api(path+'/reindex',{method:'POST',body:{cursor}});cursor=result.next_cursor||'';actions.querySelector('[data-reindex]').textContent=cursor?'继续下一批索引':'建立一批索引';});
    maintenance.querySelector('[data-erase]').onclick=()=>void run(()=>host.api(path+'/index',{method:'DELETE'}));window.YanlanPencilSwitch?.enhance(root);paint();
  }
  async function reviewerSettings(root,pid,host,loaded){
    const path='/agents/'+enc(pid)+'/memory-recall-reviewer';let data;
    const box=document.createElement('div');box.className='memory-reviewer-settings';root.append(box);
    try{if(loaded){if(loaded.status==='rejected')throw loaded.reason;data=loaded.value;}else data=await host.api(path);if(!box.isConnected)return;}catch(e){box.textContent='召回审核影子 · '+e.message;return;}
    const heading=document.createElement('h2');heading.className='memory-section-title';heading.textContent='新召回 V1 · 影子测试';
    const sub=document.createElement('p');sub.className='fineprint memory-section-sub';sub.textContent='仅后台对照，不影响当前聊天。';
    const form=document.createElement('form');form.className='form memory-reviewer-form';
    box.append(heading,sub,form);
    const mode=window.YanlanSettings.choice(form,'影子模式',[['off','关闭'],['shadow','开启']],data.config.mode);
    form.insertAdjacentHTML('beforeend','<div class="actions memory-actions"><button class="primary" type="submit">保存审核设置</button><button type="button" class="quiet" data-reviewer-refresh>刷新状态</button><button type="button" class="quiet danger" data-reviewer-stop>关闭并撤回授权</button></div><p class="fineprint inline-status" data-reviewer-status role="status"></p>');
    const auth=window.YanlanSettings.fold(form,'审核授权与限额');
    auth.insertAdjacentHTML('beforeend','<p class="fineprint" data-reviewer-destination></p><div class="memory-toggle-item"><label class="switch">同意本伙伴审核外发<input type="checkbox" name="reviewer_consent"></label><p class="fineprint">发送原句、指代片段及至多 12 条摘要（上限 4096 输入 / 8192 总输出 Token，思考仍可能计费；撤回只停止新调用）。</p></div><div class="recall-limits"><label>每日调用 (UTC, ≤50)<input name="reviewer_requests" type="number" min="1" max="50" inputmode="numeric"></label><label>每日输入 Token (UTC)<input name="reviewer_tokens" type="number" min="1000" max="100000" inputmode="numeric"></label></div><div class="memory-sub-actions"><button type="button" class="quiet" data-reviewer-models>功能模型 ›</button></div>');
    auth.querySelector('[data-reviewer-models]').onclick=()=>host.ui.go('function-models');
    const diagnostics=window.YanlanSettings.fold(form,'最近审核记录');
    const recentBox=document.createElement('div');recentBox.className='fineprint memory-reviewer-recent';recentBox.setAttribute('data-reviewer-recent','');diagnostics.append(recentBox);
    const note=form.querySelector('[data-reviewer-status]');
    const labels={off:'已关闭',ready:'审核就绪',not_authorized:'未授权当前审核模型',budget_reconsent_required:'输出预算已调整，请重新确认审核授权',reviewer_budget_consent_required:'输出预算待重新授权',model_unconfigured:'未配置审核模型',model_unavailable:'审核连接或模型不可用',no_candidates:'没有候选',rules_only_no_consent:'规则评分完成 · 未外发',selected:'审核完成',empty:'审核完成 · 零条',reviewer_daily_limit:'达到每日上限',reviewer_candidate_changed:'记忆已变化，结果作废',reviewer_source_changed:'会话已变化，结果作废',reviewer_not_authorized:'授权或模型已变化',reviewer_context_limit:'审核模型窗口不足',reviewer_output_exhausted:'审核输出额度不足',reviewer_empty_response:'审核模型没有返回正文',reviewer_context_budget_exceeded:'审核提供商窗口不足',reviewer_invalid_json:'审核返回格式无效',reviewer_invalid_ids:'审核返回编号无效',reviewer_timeout_or_cancelled:'审核超时或已取消',reviewer_rate_limit:'审核提供商限流',reviewer_stream_interrupted:'审核连接中断',reviewer_timeout:'审核连接超时',reviewer_unexpected_tool:'审核模型返回了不允许的工具调用',queue_expired_no_retry:'排队已过期，未重试',execution_uncertain_no_retry:'执行状态未知，未自动重试'};
    const paint=()=>{
      mode.value=data.config.mode;form.elements.reviewer_consent.checked=data.config.consent&&data.model?.fingerprint===data.config.fingerprint;
      form.elements.reviewer_requests.value=data.config.daily_requests;form.elements.reviewer_tokens.value=data.config.daily_tokens;
      form.querySelector('[data-reviewer-destination]').textContent='审核接收方：'+(data.model?data.model.name+' · '+data.model.model:'未配置');
      note.textContent=(labels[data.state]||data.state)+(data.state==='ready'?' · '+({authorized:'向量已授权，完整性以逐轮记录为准',model_unconfigured:'尚未配置 Embedding',model_unverified:'Embedding 待校验',not_authorized:'Embedding 独立授权待确认',vector_unavailable:'向量库不可用'}[data.embedding_state]||'向量状态待核对'):'');
      recentBox.replaceChildren();
      const summaryParts=['今日 '+(data.usage?.requests||0)+' 次 · 预留 '+(data.usage?.reserved_tokens||0)+' Token'];
      if(data.summary)summaryParts.push('近 7 天 '+data.summary.runs+' 次（失败 '+data.summary.failed+' · 零选择 '+(data.summary.reviewed?Math.round(data.summary.empty/data.summary.reviewed*100)+'%':'—')+'）');
      const usage=document.createElement('p');usage.textContent=summaryParts.join(' · ');recentBox.append(usage);
      if(!data.recent.length){const empty=document.createElement('p');empty.textContent='还没有审核记录。';recentBox.append(empty);}
      for(const r of data.recent){
        const item=document.createElement('div');item.className='memory-run-item';
        const p=document.createElement('p'),m=r.metrics||{};
        p.textContent=new Date(r.created_at).toLocaleString()+' · '+(labels[m.reason]||m.reason||({queued:'排队中',running:'审核中',failed:'审核失败',skipped:'已跳过'}[r.status])||r.status)+' · 候选 '+(m.candidate_count??'—')+' · 选中 '+(m.selected_count??0);
        item.append(p);
        const meta=[];
        if(m.estimated_input!==undefined)meta.push('用量 '+(m.input_tokens??'—')+'/'+(m.output_tokens??'—')+' Token');
        if(typeof m.actual_cost==='number')meta.push(m.actual_cost+' '+(m.currency||''));
        if(m.visible_output_budget!==undefined)meta.push('正文 '+(m.visible_output_tokens??'—')+' / 思考 '+(m.reasoning_tokens??'—')+'（上限 '+m.output_limit+(m.output_budget_source==='unverified-output-compatibility-limit'?' 兼容':'')+'）');
        if(m.legacy_selected_overlap!==undefined)meta.push('重合 '+m.legacy_selected_overlap);
        if(m.total_duration_ms!==undefined)meta.push(m.total_duration_ms+'ms');
        else if(m.scoring_wall_ms!==undefined)meta.push('评分 '+m.scoring_wall_ms+'ms');
        if(meta.length){const subLine=document.createElement('p');subLine.textContent=meta.join(' · ');item.append(subLine);}
        if(r.generation_id&&r.conversation_id){
          const fold=document.createElement('details'),foldHeading=document.createElement('summary'),foldBody=document.createElement('div');
          fold.className='paper-fold';foldHeading.textContent='详细对照';foldBody.className='paper-fold-body';fold.append(foldHeading,foldBody);item.append(fold);
          fold.addEventListener('toggle',async()=>{if(!fold.open||fold.dataset.loaded)return;fold.dataset.loaded='true';const output=document.createElement('div');output.className='recall-diagnostics';foldBody.replaceChildren(output);try{const d=await host.api('/conversations/'+enc(r.conversation_id)+'/generations/'+enc(r.generation_id)+'/memory-compare/diagnostics');if(!fold.isConnected)return;const status=document.createElement('p');status.textContent='本轮 '+d.status+' · 向量 '+(d.evidence?.vector_status||'不可用');output.append(status);for(const c of d.evidence?.candidates||[]){const line=document.createElement('p');line.textContent=c.id+' · BM25 #'+(c.bm25_rank||'—')+' · 向量 #'+(c.vector_rank||'—')+' · 分数 '+(c.score??'—')+' · RRF #'+(c.bm25_rrf_rank||'—')+' · '+(d.status==='completed'&&['selected','empty'].includes(d.metrics?.reason)&&(d.evidence.selected_ids||[]).includes(c.id)?'最终选中':c.reasons?.join('、')||'审核未选中');output.append(line);}}catch(e){output.textContent=e.message;delete fold.dataset.loaded;}});
        }
        recentBox.append(item);
      }
      window.YanlanPencilSwitch?.enhance(form);
    };
    let busy=false;const action=async(body)=>{if(busy)return;busy=true;const buttons=[...form.querySelectorAll('button,input')];buttons.forEach(b=>b.disabled=true);try{data=body?await host.api(path,{method:'PUT',body}):await host.api(path);if(box.isConnected)paint();}catch(e){note.textContent=e.message;try{data=await host.api(path);if(box.isConnected){paint();note.textContent=e.message;}}catch{/* keep the error and confirmed view */}}finally{busy=false;buttons.forEach(b=>b.disabled=false);}};
    const markReviewerDirty=e=>{e.stopPropagation();note.textContent='尚未保存';};
    form.addEventListener('change',markReviewerDirty);
    form.addEventListener('input',markReviewerDirty);
    form.onsubmit=e=>{e.preventDefault();void action({version:data.config.version,mode:mode.value,consent:form.elements.reviewer_consent.checked,output_policy:'visible-v2-8192-total',fingerprint:data.model?.fingerprint??null,daily_requests:Number(form.elements.reviewer_requests.value),daily_tokens:Number(form.elements.reviewer_tokens.value)});};
    form.querySelector('[data-reviewer-stop]').onclick=()=>void action({version:data.config.version,mode:'off',consent:false,fingerprint:null,daily_requests:data.config.daily_requests,daily_tokens:data.config.daily_tokens});
    form.querySelector('[data-reviewer-refresh]').onclick=()=>void action();paint();
  }
  window.YanlanDiaryResources = { provider, server, servers, authorize, storage, functionModels, memoryModels, memorySettings };
})();
