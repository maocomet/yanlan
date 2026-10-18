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
    if (item.id.startsWith("e:")) {
      root.innerHTML =
        scope +
        "<p>由独立 Worker 提供连接。请在伙伴基础信息中选择模型；这里不修改 Worker 或运行凭证。</p><div data-model-list></div>";
      await host.loadModels(item);
      if (root.isConnected)
        root.querySelector("[data-model-list]").innerHTML =
          item.models
            .map(
              (m) =>
                `<div class="resource-model"><span>${esc(m.name)}</span><small>${esc(m.id)} · ${esc(m.status || "未验证")}</small></div>`,
            )
            .join("") || '<p class="muted">此连接没有可枚举的模型目录。</p>';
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
  async function server(root, item, host) {
    const { api } = host,
      path = "/mcp-servers/" + enc(item.id);
    root.innerHTML =
      scope +
      `<form class="form" data-edit-mcp>${field("名称", "name", item.name)}${field("服务器 URL", "url", item.url, "url")}<button class="primary">保存连接</button></form><div data-live-global-mcp><label class="switch">全局启用连接<input type="checkbox" name="live-global-mcp" ${item.enabled ? "checked" : ""}></label></div><section class="resource-headers" data-header-editor><h2>自定义请求头</h2><p class="fineprint">值由服务器加密保存，重新打开只显示名称。留空保留已保存的值。Authorization 仅适用于无内置认证的连接。</p><p class="inline-status" data-header-status role="status">正在读取请求头…</p><button class="quiet" type="button" data-retry-headers hidden>重试读取请求头</button><form data-headers><fieldset disabled data-header-fields><div data-rows></div><div class="actions"><button type="button" data-add>＋ 添加请求头</button><button class="primary">加密保存请求头</button></div></fieldset></form></section><div class="actions"><button type="button" data-test>连接测试</button><button type="button" data-discover>发现工具</button></div><div data-discovered-tools></div>${status}`;
    const { bind, toggle } = context(root, host);
    toggle(item, path, "live-global-mcp");
    bind(root.querySelector("[data-edit-mcp]"), "submit", async (_, fd) => {
      const name = String(fd.get("name")).trim(),
        url = String(fd.get("url")).trim();
      await api(path, { method: "PATCH", body: { name, url } });
      item.name = name;
      item.url = url;
    });
    const rows = root.querySelector("[data-rows]");
    const fields = root.querySelector("[data-header-fields]");
    const headerStatus = root.querySelector("[data-header-status]");
    const retryHeaders = root.querySelector("[data-retry-headers]");
    let loadingHeaders = false;
    async function loadHeaders() {
      if (loadingHeaders) return;
      loadingHeaders = true;
      fields.disabled = true;
      retryHeaders.hidden = true;
      headerStatus.textContent = "正在读取请求头…";
      try {
        const headers = (await api(path + "/headers")).headers || [];
        if (!root.isConnected) return;
        rows.replaceChildren();
        (headers.length ? headers : [{}]).forEach(add);
        fields.disabled = false;
        headerStatus.textContent = "请求头已读取；敏感值不回显";
      } catch (error) {
        if (!root.isConnected) return;
        headerStatus.textContent = "请求头未读取，暂时不能编辑：" + error.message;
        retryHeaders.hidden = false;
      } finally {
        loadingHeaders = false;
      }
    }
    const add = (h = {}) => {
      const row = document.createElement("div");
      row.className = "header-pair";
      row.dataset.configured = String(!!h.configured);
      row.innerHTML =
        field("Header Name", "header-name", h.name) +
        `<label>Header Value<input name="header-value" type="password" autocomplete="new-password" placeholder="${h.configured ? "已保存；留空保留原值" : "输入请求头值"}"></label><button type="button" data-remove>移除此请求头</button>`;
      row.querySelector("[data-remove]").onclick = () => row.remove();
      rows.append(row);
    };
    retryHeaders.onclick = () => void loadHeaders();
    root.querySelector("[data-add]").onclick = () => add();
    bind(root.querySelector("[data-headers]"), "submit", async () => {
      const headers = [...rows.children].map((row) => {
        const name = row.querySelector("[name=header-name]").value.trim(),
          value = row.querySelector("[name=header-value]").value;
        return {
          name,
          ...(value || row.dataset.configured !== "true" ? { value } : {}),
        };
      });
      try {
        await api(path + "/headers", { method: "PUT", body: { headers } });
      } finally {
        rows
          .querySelectorAll("[name=header-value]")
          .forEach((n) => (n.value = ""));
      }
      if (!root.isConnected) return;
      await loadHeaders();
    });
    bind(root.querySelector("[data-test]"), "click", async () => {
      const result = await api(path + "/test", { method: "POST" });
      return "连接测试状态：" + (result.test?.status || "未返回状态");
    });
    bind(root.querySelector("[data-discover]"), "click", async () => {
      const result = await api(path + "/tools/refresh", { method: "POST" });
      if (root.isConnected)
        root.querySelector("[data-discovered-tools]").textContent =
          "工具发现状态：" +
          (result.refresh?.status || "未返回状态") +
          (Number.isInteger(result.refresh?.tool_count) &&
          result.refresh.tool_count >= 0
            ? " · " + result.refresh.tool_count + " 个工具"
            : "") +
          "。伙伴授权页会重新读取工具目录。";
      return "工具发现请求已完成，请查看上述状态";
    });
    // Bind independent actions before awaiting optional header metadata. A lost
    // metadata read must never leave visible buttons without event handlers.
    await loadHeaders();
  }
  window.YanlanDiaryResources = { provider, server };
})();
