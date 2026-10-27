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
    `<label>${esc(label)}<input name="${name}" type="${type}" ${type === "number" ? 'step="any"' : ""} value="${esc(value)}" autocomplete="off"></label>`;
  const area = (label, name, value = "") =>
    `<label>${esc(label)}<textarea name="${name}">${esc(value)}</textarea></label>`;
  const modes = { off: "未启用", managed: "已启用", ob: "旧模式未启用" };
  let panel = null,
    id = "",
    page = "home",
    epoch = 0,
    busy = false,
    dirty = false,
    previousFocus = null;
  function clearPrivateState() {
    epoch++;
    panel?.remove();
    panel = null;
    id = "";
    busy = false;
    dirty = false;
  }
  function close() {
    if (busy) return;
    if (dirty && !confirm("还有未保存的修改，确定返回吗？")) return;
    clearPrivateState();
    previousFocus?.focus();
  }
  async function open(agentId) {
    if (busy) return;
    clearPrivateState();
    id = agentId;
    page = "home";
    previousFocus = document.activeElement;
    panel = document.createElement("section");
    panel.className = "contact-editor";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "联系人设置");
    document.body.append(panel);
    await render();
  }
  function message(text, error = false) {
    const status = panel?.querySelector("[data-status]");
    if (status) {
      status.textContent = text;
      status.setAttribute("role", error ? "alert" : "status");
    }
  }
  async function action(fn) {
    if (busy) return;
    busy = true;
    const ticket = epoch,
      current = panel;
    const controls = [
      ...current.querySelectorAll("button,input,select,textarea"),
    ].filter((el) => !el.disabled);
    controls.forEach((el) => (el.disabled = true));
    message("保存中…");
    try {
      await fn();
      if (ticket !== epoch) return;
      dirty = false;
      await host.reload();
      if (ticket !== epoch) return;
      await render();
      message("已保存");
    } catch (e) {
      if (ticket === epoch)
        message("未全部完成，请检查并重试：" + (e.message || "请求失败"), true);
    } finally {
      if (panel === current) busy = false;
      controls.forEach((el) => {
        if (el.isConnected) el.disabled = false;
      });
    }
  }
  async function navigate(next) {
    if (busy) return;
    if (dirty && !confirm("还有未保存的修改，确定离开吗？")) return;
    dirty = false;
    page = next;
    await render();
  }
  const base = () => `/agents/${enc(id)}`;
  async function load() {
    const [detail, settings, catalog, servers, links, avatar] =
      await Promise.all([
        api(base()),
        api(base() + "/settings"),
        api(base() + "/tool-catalog"),
        api("/mcp-servers"),
        api(base() + "/mcp-links"),
        api(base() + "/avatar"),
      ]);
    return {
      detail,
      cfg: settings.settings,
      tools: catalog.tools || [],
      servers: servers.mcp_servers || [],
      links: links.mcp_links || [],
      avatar: avatar.avatar,
    };
  }
  async function saveGrants(values, agentId) {
    const path = `/agents/${enc(agentId)}`;
    const current = (await api(path + "/settings")).settings;
    await api(path + "/settings", {
      method: "PUT",
      body: {
        memory: current.memory === "managed" ? "managed" : "off",
        tools: { ...current.tools, ...values },
      },
    });
  }
  const count = (d, kind) =>
    d.detail.runtime_config?.capabilities?.tools
      ? d.tools.filter((t) => t.kind === kind && t.effective).length
      : 0;
  async function render() {
    const ticket = ++epoch,
      target = id,
      path = `/agents/${enc(id)}`;
    const titles = {
      home: "联系人设置",
      prompt: "提示词",
      memory: "记忆",
      local: "本地工具",
      mcp: "MCP 工具",
      other: "其他设置",
    };
    panel.innerHTML = `<header><button type="button" data-back aria-label="返回">‹ 返回</button><h1>${titles[page]}</h1><span></span></header><main><p data-status role="status"></p><div data-content>正在读取设置…</div></main>`;
    panel.querySelector("[data-back]").onclick = () =>
      page === "home" ? close() : navigate("home");
    panel.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (page === "home") close();
        else void navigate("home");
      }
      if (e.key === "Tab") {
        const list = [
          ...panel.querySelectorAll("button,input,select,textarea,a[href]"),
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
    let d;
    try {
      d = await load();
    } catch (e) {
      if (ticket === epoch) message(e.message, true);
      return;
    }
    if (ticket !== epoch || target !== id || !panel) return;
    const content = panel.querySelector("[data-content]"),
      a = d.detail.agent,
      p = d.detail.profile || {};
    if (page === "home") {
      content.innerHTML = `<form class="contact-identity"><div class="contact-portrait">${d.avatar?.avatar_asset_id ? `<img alt="当前联系人头像" src="/api/v1/avatar-assets/${enc(d.avatar.avatar_asset_id)}/content">` : `<span>${esc(p.avatar_emoji || a.name.slice(0, 1))}</span>`}</div><h2>${esc(a.name)}</h2><details><summary>修改名称与头像</summary>${field("名称", "name", a.name)}${field("备用头像表情", "avatar", p.avatar_emoji || "")}<p class="contact-note">图片头像保留原助手选图及确认流程；备用表情不会覆盖当前图片。</p><button type="submit">保存名称与表情</button></details></form><nav class="contact-settings">${[
        ["prompt", "提示词", ""],
        ["memory", "记忆", modes[d.cfg.memory] || "未启用"],
        ["local", "本地工具", count(d, "builtin") + " 个启用"],
        ["mcp", "MCP 工具", count(d, "mcp") + " 个启用"],
        ["other", "其他设置", ""],
      ]
        .map(
          ([key, label, state]) =>
            `<button type="button" data-route="${key}"><span>${label}</span><small>${state}</small><span aria-hidden="true">›</span></button>`,
        )
        .join("")}</nav>`;
      content.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const f = e.currentTarget;
        void action(async () => {
          await api(path, {
            method: "PATCH",
            body: { name: f.elements.name.value },
          });
          await api(path + "/profile", {
            method: "PATCH",
            body: { avatar_emoji: f.elements.avatar.value.trim() || null },
          });
        });
      };
    } else if (page === "prompt") {
      content.innerHTML = `<form>${area("系统提示词", "prompt", p.system_prompt || "")}<button type="submit">保存提示词</button></form>`;
      content.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        void action(() =>
          api(path + "/profile", {
            method: "PATCH",
            body: { system_prompt: e.currentTarget.elements.prompt.value },
          }),
        );
      };
    } else if (page === "memory") {
      content.innerHTML = `<form><label class="contact-switch"><span>启用此联系人的记忆</span><input name="enabled" type="checkbox" ${d.cfg.memory === "managed" ? "checked" : ""}></label><p class="contact-note">只控制当前联系人，不删除已保存的记忆。</p><button type="submit">保存记忆设置</button></form><button type="button" data-world>进入记忆世界 ›</button>`;
      content.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const enabled = e.currentTarget.elements.enabled.checked;
        void action(async () => {
          const fresh = (await api(path + "/settings")).settings;
          await api(path + "/settings", {
            method: "PUT",
            body: { memory: enabled ? "managed" : "off", tools: fresh.tools },
          });
        });
      };
      content.querySelector("[data-world]").onclick = () =>
        window.YanlanMemoryScene?.open(id);
    } else if (page === "local" || page === "mcp") {
      const local = page === "local";
      const toolRow = (t) =>
        `<label class="contact-tool"><span><b>${esc(t.name)}</b><small>${esc(t.description || "")}${!t.available ? " · " + esc(t.unavailable_reason) : ""}</small></span><input type="checkbox" data-tool="${esc(t.name)}" data-origin="${esc(t.server_id || "")}" ${d.cfg.tools[t.name] !== false ? "checked" : ""} ${!t.available && t.kind === "mcp" ? "disabled" : ""}></label>`;
      content.innerHTML = `<p class="contact-note">${local ? "只列出当前系统已有工具。授权按联系人独立保存。" : "这里管理当前联系人的授权，不启停全局连接。关闭服务器会保留工具选择。"}</p>${d.detail.runtime_config?.capabilities?.tools ? "" : '<p class="contact-note">模型工具总开关尚未开启，请在「其他设置」开启；下方选择仍可保存。</p>'}<form>${
        local
          ? d.tools
              .filter((t) => t.kind === "builtin")
              .map(toolRow)
              .join("")
          : d.servers
              .map((server) => {
                const tools = d.tools.filter((t) => t.server_id === server.id);
                const enabled = d.links.some(
                  (l) => l.mcp_server_id === server.id && l.enabled,
                );
                return `<details class="contact-server" data-server="${esc(server.id)}"><summary>${esc(server.name)} <small>${esc(server.status)} · ${tools.length} 个已发现</small></summary><label class="contact-switch"><span>允许此联系人使用</span><input type="checkbox" data-server-toggle="${esc(server.id)}" ${enabled ? "checked" : ""}></label><div data-server-tools>${tools.map(toolRow).join("") || '<p class="contact-note">没有已发现工具，请到全局 MCP 管理中发现工具。</p>'}</div></details>`;
              })
              .join("")
      }<button type="submit">保存${local ? "本地工具" : "MCP 授权"}</button></form>`;
      const applyServer = (group) => {
        const enabled = group.querySelector("[data-server-toggle]").checked;
        group.querySelectorAll("[data-tool]").forEach((input) => {
          const t = d.tools.find(
            (t) =>
              t.server_id === group.dataset.server &&
              t.name === input.dataset.tool,
          );
          input.disabled = !enabled || !t?.available;
        });
      };
      content.querySelectorAll("[data-server]").forEach((group) => {
        applyServer(group);
        group.querySelector("[data-server-toggle]").onchange = () =>
          applyServer(group);
      });
      content.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        const f = e.currentTarget,
          grants = {};
        f.querySelectorAll("[data-tool]").forEach((el) => {
          const t = d.tools.find(
            (t) =>
              t.name === el.dataset.tool &&
              (t.server_id || "") === el.dataset.origin,
          );
          if (t?.kind === "mcp" && !t.available) return;
          grants[el.dataset.tool] = el.checked;
        });
        const changes = [...f.querySelectorAll("[data-server-toggle]")]
          .filter(
            (el) =>
              el.checked !==
              d.links.some(
                (l) => l.mcp_server_id === el.dataset.serverToggle && l.enabled,
              ),
          )
          .map((el) => ({ id: el.dataset.serverToggle, enabled: el.checked }));
        void action(async () => {
          await saveGrants(grants, target);
          try {
            for (const c of changes)
              await api(path + "/mcp-links/" + enc(c.id), {
                method: "PUT",
                body: { enabled: c.enabled },
              });
          } catch (error) {
            throw new Error(
              "工具选择已保存，部分服务器授权未保存，请重试：" + error.message,
            );
          }
        });
      };
    } else if (page === "other") {
      await other(content, d, ticket);
    }
    if (ticket !== epoch || !panel) return;
    content
      .querySelectorAll("[data-route]")
      .forEach((el) => (el.onclick = () => navigate(el.dataset.route)));
    content.querySelectorAll("input,textarea,select").forEach((el) =>
      el.addEventListener("input", () => {
        dirty = true;
        message("有未保存的修改");
      }),
    );
  }
  async function other(content, d, ticket) {
    const [providers, external] = await Promise.all([
      api("/provider-connections"),
      api("/external-runtimes"),
    ]);
    if (ticket !== epoch) return;
    const path = `/agents/${enc(d.detail.agent.id)}`;
    const a = d.detail.agent,
      p = d.detail.profile || {},
      r = d.detail.runtime_config || {};
    const choices = [
      ...(providers.provider_connections || []).map((c) => ({
        ...c,
        key: "p:" + c.id,
        type: c.provider,
      })),
      ...(external.external_runtimes || []).map((c) => ({
        ...c,
        key: "e:" + c.id,
        type: "external",
        adapter: c.capabilities?.adapter,
      })),
    ];
    content.innerHTML = `<form>${field("标识 slug", "slug", a.slug)}${field("一句简介", "tagline", p.tagline || "")}${area("Persona / 说明", "about", p.about || "")}<label>运行连接<select name="runtime">${choices.map((c) => `<option value="${esc(c.key)}">${esc(c.name)}${c.enabled ? "" : "（已停用）"}</option>`).join("")}</select></label>${field("默认模型 ID", "model", r.model || "")}<datalist id="contactModels"></datalist><p class="contact-note" data-model-status></p>${field("温度（留空用默认）", "temperature", r.params?.temperature ?? "", "number")}${field("最长回复 Token 数", "max_tokens", r.params?.max_tokens ?? "", "number")}<label class="contact-switch"><span>允许模型使用已授权工具</span><input type="checkbox" name="allow_tools" ${r.capabilities?.tools ? "checked" : ""}></label><label class="contact-switch"><span>流式回复</span><input type="checkbox" name="stream" ${r.params?.stream !== false ? "checked" : ""}></label><details><summary>高级参数与能力</summary>${area("模型参数 JSON", "params", JSON.stringify(r.params || {}, null, 2))}${area("能力 JSON", "capabilities", JSON.stringify(r.capabilities || {}, null, 2))}</details><button type="submit">保存其他设置</button></form><button type="button" data-history>查看历史会话 ›</button>`;
    const f = content.querySelector("form");
    f.elements.runtime.value = r.provider_connection_id
      ? "p:" + r.provider_connection_id
      : r.external_runtime_config_id
        ? "e:" + r.external_runtime_config_id
        : choices[0]?.key || "";
    f.elements.model.setAttribute("list", "contactModels");
    const fill = async () => {
      const choice = choices.find((c) => c.key === f.elements.runtime.value);
      let models = [];
      try {
        if (choice?.adapter === "claude-code") {
          models = (await api("/claude-code/models")).models || [];
          if (ticket === epoch)
            content.querySelector("[data-model-status]").textContent = models
              .map(
                (m) =>
                  m.display_name +
                  " · " +
                  (m.availability === "unverified" ? "未验证" : m.availability),
              )
              .join("；");
        } else if (choice && choice.type !== "external")
          models =
            (await api("/provider-connections/" + enc(choice.id) + "/models"))
              .models || [];
      } catch {
        if (ticket === epoch)
          content.querySelector("[data-model-status]").textContent =
            "模型列表未读取，可填写模型 ID。";
      }
      if (ticket === epoch)
        f.querySelector("datalist").innerHTML = models
          .map(
            (m) =>
              `<option value="${esc(m.id || m.model)}">${esc(m.display_name || m.model)}</option>`,
          )
          .join("");
    };
    f.elements.runtime.onchange = () => void fill();
    await fill();
    f.onsubmit = (e) => {
      e.preventDefault();
      void action(async () => {
        const c = choices.find((c) => c.key === f.elements.runtime.value);
        if (!c) throw new Error("请先选择运行连接");
        const params = JSON.parse(f.elements.params.value),
          capabilities = JSON.parse(f.elements.capabilities.value);
        if (
          !params ||
          Array.isArray(params) ||
          typeof params !== "object" ||
          !capabilities ||
          Array.isArray(capabilities) ||
          typeof capabilities !== "object"
        )
          throw new Error("参数和能力须为 JSON 对象");
        for (const key of ["temperature", "max_tokens"]) {
          const raw = f.elements[key].value;
          if (raw === "") delete params[key];
          else {
            const value = Number(raw);
            if (
              !Number.isFinite(value) ||
              (key === "temperature" && (value < 0 || value > 2)) ||
              (key === "max_tokens" && (!Number.isInteger(value) || value < 1))
            )
              throw new Error("温度须为 0～2，Token 数须为正整数");
            params[key] = value;
          }
        }
        params.stream = f.elements.stream.checked;
        capabilities.tools = f.elements.allow_tools.checked;
        if (c.adapter === "claude-code") params.adapter = "claude-code";
        await api(path, {
          method: "PATCH",
          body: { slug: f.elements.slug.value },
        });
        await api(path + "/profile", {
          method: "PATCH",
          body: {
            tagline: f.elements.tagline.value || null,
            about: f.elements.about.value || null,
          },
        });
        await api(path + "/runtime", {
          method: "PUT",
          body: {
            runtime_type: c.type,
            model: f.elements.model.value,
            params,
            capabilities,
            ...(c.type === "external"
              ? { external_runtime_config_id: c.id }
              : { provider_connection_id: c.id }),
          },
        });
        if (a.configuration_state !== "ready")
          await api(path + "/configuration/complete", {
            method: "POST",
            body: {},
          });
      });
    };
    content.querySelector("[data-history]").onclick = () => {
      const agent = host.agents().find((a) => a.id === id);
      if (agent) {
        close();
        window.openAgentHistory(agent);
      }
    };
  }
  window.YanlanContacts = Object.freeze({ open, clearPrivateState });
})();
