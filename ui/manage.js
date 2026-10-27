(() => {
  "use strict";
  const host = window.YanlanV03Host;
  if (!host) return;
  const api = host.api;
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
  const names = {
    AI_PROFILE: "助手固定资料",
    USER_PROFILE: "你的固定资料",
    ANNIVERSARIES: "纪念日",
    AGREEMENTS: "约定",
    INTIMACY: "亲密关系",
    AI_OPINIONS: "助手观点",
    USER_OPINIONS: "用户观点",
    DAILY: "日常记忆",
    ALWAYS: "始终读取",
    RECALL: "关键词召回",
    MANUAL: "仅手动读取",
    off: "关闭",
    managed: "檐岚新记忆",
    ob: "旧 OB 隔离兼容",
  };
  const label = (v) => names[v] || v;
  const enc = encodeURIComponent;
  let panel,
    content,
    agentId = "",
    tab = "assistant",
    selectedServer = "";
  let epoch=0;
  function clearPrivateState(){epoch++;panel?.remove();panel=null;content=null;agentId="";selectedServer="";busy=false;}
  const json = (v) => JSON.stringify(v ?? {}, null, 2);
  function error(e) {
    const el = panel?.querySelector("[data-error]");
    if (el) el.textContent = e.message || "操作未完成";
  }
  let busy = false;
  function action(fn) {
    return async (e) => {
      e?.preventDefault();
      if (busy) return;
      busy = true;
      const operationEpoch=epoch;
      const current = panel;
      const controls = [
        ...current.querySelectorAll("button,[data-agents],[data-server]"),
      ].filter((el) => !el.disabled);
      for (const el of controls) el.disabled = true;
      current.setAttribute("aria-busy", "true");
      try {
        current.querySelector("[data-error]").textContent = "";
        await fn(e);
      } catch (x) {
        error(x);
      } finally {
        if(epoch===operationEpoch)busy = false;
        for (const el of controls) if (el.isConnected) el.disabled = false;
        if (current.isConnected) current.removeAttribute("aria-busy");
      }
    };
  }
  function field(label, name, value = "", type = "text") {
    return `<label>${esc(label)}<input name="${esc(name)}" type="${type}" value="${esc(value)}" autocomplete="off"></label>`;
  }
  function area(label, name, value = "") {
    return `<label>${esc(label)}<textarea name="${esc(name)}">${esc(value)}</textarea></label>`;
  }
  const button = (label, attr = "") =>
    `<button type="button" class="action" ${attr}>${esc(label)}</button>`;
  async function open(options = {}) {
    if(options.tab==='mcp'){tab='mcp';selectedServer=options.serverId||'';}
    const ticket=++epoch;busy=false;
    panel?.remove();
    panel = document.createElement("section");
    panel.className = "v03-panel";
    panel.dataset.scope=options.tab==='mcp'?'mcp':'all';
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "星空工作台");
    panel.innerHTML =
      '<div class="v03-panel-inner"><div class="v03-actions"><h1 style="flex:1">星空工作台</h1><button type="button" data-close aria-label="关闭工作台">关闭 ×</button></div><p class="v03-hint">每一位助手，都有自己的轨道。</p><label>当前助手<select data-agents></select></label><nav class="v03-tabs" aria-label="管理类别"></nav><p class="v03-error" role="alert" data-error></p><div data-content></div></div>';
    if(options.tab==='mcp'){panel.querySelector('h1').textContent='MCP 连接设置';panel.querySelector('.v03-hint').textContent='这里配置共享连接与加密请求头；联系人授权在联系人设置中独立管理。';panel.querySelector('[data-agents]').closest('label').hidden=true;panel.querySelector('nav').hidden=true;}
    document.body.append(panel);
    const previousFocus = document.activeElement;
    const close = () => {
      panel?.remove();
      panel = null;
      previousFocus?.focus();
    };
    panel.querySelector("[data-close]").onclick = close;
    panel.onkeydown = (e) => {
      if (e.key === "Escape") close();
      if (e.key === "Tab") {
        const list = [
          ...panel.querySelectorAll("button,input,select,textarea,a[href]"),
        ].filter((x) => !x.disabled && x.offsetParent !== null);
        if (e.shiftKey && document.activeElement === list[0]) {
          e.preventDefault();
          list.at(-1)?.focus();
        } else if (!e.shiftKey && document.activeElement === list.at(-1)) {
          e.preventDefault();
          list[0]?.focus();
        }
      }
    };
    panel.querySelector("[data-close]").focus();
    const agents = (await api("/agents")).agents || [];
    if(ticket!==epoch||!panel)return;
    if (!agents.some((a) => a.id === agentId)) agentId = agents[0]?.id || "";
    const select = panel.querySelector("[data-agents]");
    select.innerHTML = agents.length
      ? agents
          .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`)
          .join("")
      : '<option value="">尚无助手，请先创建</option>';
    select.value = agentId;
    select.onchange = action(async () => {
      agentId = select.value;
      await render();
    });
    for (const [key, label] of [
      ["assistant", "助手"],
      ["memory", "记忆"],
      ["social", "人物"],
      ["provider", "API 提供商"],
      ["mcp", "MCP 连接"],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.dataset.tab = key;
      b.onclick = action(async () => {
        tab = key;
        await render();
      });
      panel.querySelector("nav").append(b);
    }
    content = panel.querySelector("[data-content]");
    await render();
  }
  async function render() {
    panel
      .querySelectorAll("[data-tab]")
      .forEach((b) =>
        b.setAttribute("aria-selected", String(b.dataset.tab === tab)),
      );
    content.innerHTML = '<p class="v03-hint">正在读取这片星空…</p>';
    if (["assistant", "memory", "social"].includes(tab) && !agentId) {
      content.innerHTML = button("创建第一位助手", "data-create");
      content.querySelector("[data-create]").onclick = () => {
        panel.remove();
        window.YanlanGate75?.openCreate();
      };
      return;
    }
    await {
      assistant: assistant,
      memory: memories,
      social: social,
      provider: providers,
      mcp: mcps,
    }[tab]();
  }
  async function assistant() {
    const base = `/agents/${enc(agentId)}`;
    const [detail, settings, connections, external, mcps, links, catalog, avatarData] =
      await Promise.all([
        api(base),
        api(base + "/settings"),
        api("/provider-connections"),
        api("/external-runtimes"),
        api("/mcp-servers"),
        api(base + "/mcp-links"),
        api(base + "/tool-catalog"),
        api(base + "/avatar"),
      ]);
    const a = detail.agent || {};
    const p = detail.profile || {};
    const r = detail.runtime_config || detail.runtime || {};
    const cfg = settings.settings;
    const choices = [
      ...(connections.provider_connections || [])
        .filter((x) => x.enabled)
        .map((x) => ({
          value: "p:" + x.id,
          label: x.name,
          type: x.provider,
          id: x.id,
        })),
      ...(external.external_runtimes || [])
        .filter((x) => x.enabled)
        .map((x) => ({
          value: "e:" + x.id,
          label: x.name,
          type: "external",
          id: x.id,
          adapter: x.capabilities?.adapter,
        })),
    ];
    const active = new Set(
      (links.mcp_links || [])
        .filter((x) => x.enabled)
        .map((x) => x.mcp_server_id),
    );
    content.innerHTML = `<form data-assistant>${field("助手名称", "name", a.name)}<div class="v03-card">${avatarData.avatar?.avatar_asset_id?`<img width="64" height="64" style="border-radius:16px;object-fit:cover" alt="当前助手头像" src="/api/v1/avatar-assets/${enc(avatarData.avatar.avatar_asset_id)}/content">`:`<span style="font-size:36px">${esc(p.avatar_emoji||a.name?.slice(0,1)||"✧")}</span>`}<p class="v03-hint">图片头像沿用助手选图与确认流程；可在工具权限中独立控制。</p>${field("备用头像表情","avatar",p.avatar_emoji||"")}</div>${area("系统提示词", "prompt", p.system_prompt || "")}<label>运行连接<select name="runtime">${choices.map((x) => `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join("")}</select></label>${field("默认模型 ID", "model", r.model || "")}<datalist id="v03Models"></datalist><p class="v03-hint" data-model-hint>显示名称与实际模型 ID 分开；未验证不会冒充可用。</p>${field("温度（留空采用默认）", "temperature", r.params?.temperature ?? "", "number")}${field("最长回复 Token 数（留空采用默认）", "max_tokens", r.params?.max_tokens ?? "", "number")}<label><input type=checkbox name=allow_tools ${r.capabilities?.tools ? "checked" : ""}> 允许此助手使用已授权工具</label><label><input type=checkbox name=allow_stream ${r.params?.stream !== false ? "checked" : ""}> 实时流式回复（不支持时关闭）</label><details><summary>高级模型参数与能力</summary>${area("额外参数（JSON）", "params", json(r.params))}${area("额外能力（JSON）", "capabilities", json(r.capabilities))}</details><label>记忆系统<select name="memory"><option value="off">关闭</option><option value="managed">檐岚新记忆 · ALWAYS / RECALL</option></select></label><h2>MCP Server 授权</h2><p class="v03-hint">连接是共享资源，下列勾选只授权当前助手。</p>${(mcps.mcp_servers || []).map((m) => `<label><input type="checkbox" name="server" value="${esc(m.id)}" ${active.has(m.id) ? "checked" : ""} ${!m.enabled ? "disabled" : ""}> ${esc(m.name)} · ${esc(m.status)}</label>`).join("")}<h2>工具权限</h2>${(catalog.tools || []).map((t) => `<label><input type="checkbox" name="tool" value="${esc(t.name)}" ${cfg.tools[t.name] !== false ? "checked" : ""}> ${esc(t.name)}</label>`).join("")}<div class="v03-actions"><button type="submit" class="action">保存当前助手</button>${button("简介与创建向导", "data-avatar")}</div><p class="v03-hint">逐项保存失败时会提示；其他助手配置不受影响。</p></form>`;
    const form = content.querySelector("form");
    form.elements.namedItem("runtime").value = r.provider_connection_id
      ? "p:" + r.provider_connection_id
      : r.external_runtime_config_id
        ? "e:" + r.external_runtime_config_id
        : choices[0]?.value || "";
    form.elements.namedItem("memory").value = cfg.memory;
    form.elements.namedItem("model").setAttribute("list", "v03Models");
    const fill = async () => {
      const c = choices.find(
        (x) => x.value === form.elements.namedItem("runtime").value,
      );
      let models = [];
      if (c?.adapter === "claude-code") {
        models = (await api("/claude-code/models")).models;
        content.querySelector("[data-model-hint]").textContent = models
          .map(
            (m) =>
              m.display_name +
              "：" +
              (m.availability === "unverified"
                ? "当前账号未验证"
                : m.availability),
          )
          .join("；");
      } else if (c?.type !== "external" && c) {
        try {
          models =
            (await api(`/provider-connections/${enc(c.id)}/models`)).models ||
            [];
        } catch {
          content.querySelector("[data-model-hint]").textContent =
            "无法读取模型列表，可手动填写已知模型 ID。";
        }
      }
      form.querySelector("datalist").innerHTML = models
        .map(
          (m) =>
            `<option value="${esc(m.id || m.model)}">${esc(m.display_name || m.id || m.model)}</option>`,
        )
        .join("");
    };
    form.elements.namedItem("runtime").onchange = action(fill);
    await fill();
    form.onsubmit = action(async () => {
      const c = choices.find(
        (x) => x.value === form.elements.namedItem("runtime").value,
      );
      if (!c) throw new Error("请先配置运行连接");
      const params = JSON.parse(form.elements.namedItem("params").value);
      const capabilities = JSON.parse(
        form.elements.namedItem("capabilities").value,
      );
      if (
        !params ||
        Array.isArray(params) ||
        typeof params !== "object" ||
        !capabilities ||
        Array.isArray(capabilities) ||
        typeof capabilities !== "object"
      )
        throw new Error("参数和能力必须为 JSON 对象");
      for (const name of ["temperature", "max_tokens"]) {
        const raw = form.elements.namedItem(name).value;
        if (raw !== "") {
          const value = Number(raw);
          if (
            !Number.isFinite(value) ||
            (name === "temperature" && (value < 0 || value > 2)) ||
            (name === "max_tokens" && (!Number.isInteger(value) || value < 1))
          )
            throw new Error("温度须在 0～2，Token 数须为正整数");
          params[name] = value;
        } else delete params[name];
      }
      capabilities.tools = form.elements.namedItem("allow_tools").checked;
      params.stream = form.elements.namedItem("allow_stream").checked;
      if (c.adapter === "claude-code") params.adapter = "claude-code";
      await api(base, {
        method: "PATCH",
        body: { name: form.elements.namedItem("name").value },
      });
      await api(base + "/profile", {
        method: "PATCH",
        body: { system_prompt: form.elements.namedItem("prompt").value,avatar_emoji:form.elements.namedItem("avatar").value.trim()||null },
      });
      await api(base + "/runtime", {
        method: "PUT",
        body: {
          runtime_type: c.type,
          model: form.elements.namedItem("model").value,
          params,
          capabilities,
          ...(c.type === "external"
            ? { external_runtime_config_id: c.id }
            : { provider_connection_id: c.id }),
        },
      });
      const grants = { ...cfg.tools };
      for (const el of form.querySelectorAll("[name=tool]"))
        grants[el.value] = el.checked;
      await api(base + "/settings", {
        method: "PUT",
        body: {
          memory: form.elements.namedItem("memory").value,
          tools: grants,
        },
      });
      const selected = new Set(
        [...form.querySelectorAll("[name=server]:checked")].map((e) => e.value),
      );
      for (const m of mcps.mcp_servers || [])
        if (m.enabled)
          await api(base + "/mcp-links/" + enc(m.id), {
            method: "PUT",
            body: { enabled: selected.has(m.id) },
          });
      await host.reload();
      await render();
    });
    form.querySelector("[data-avatar]").onclick = () => {
      panel.remove();
      window.YanlanGate75?.openEdit(agentId);
    };
  }
  async function memories() {
    const base = `/agents/${enc(agentId)}/memories`;
    const cfg = (await api(`/agents/${enc(agentId)}/settings`)).settings;
    content.innerHTML = `<p class="v03-hint">当前模式：${esc(label(cfg.memory))}。固定资料始终读取；RECALL 只按关键词触发；删除保留后台审计，不影响其他助手。</p><form data-search>${field("搜索正文、标题和关键词", "query")}<button class="action">搜索</button></form><div data-memory-list></div><h2>写下一条新记忆</h2><form data-new>${field("标题", "title")}${area("内容", "content")}<label>分类<select name="section">${["DAILY", "AGREEMENTS", "INTIMACY", "AI_OPINIONS", "USER_OPINIONS"].map((s) => `<option value="${s}">${label(s)}</option>`).join("")}</select></label><label>读取规则<select name="read_policy"><option value="RECALL">关键词召回</option><option value="ALWAYS">始终读取</option><option value="MANUAL">仅手动读取</option></select></label>${field("关键词（逗号分隔）", "keywords")}<button class="action">创建记忆</button></form>`;
    const list = async (query = "") => {
      const rows = (await api(base + "?query=" + enc(query))).memories || [];
      const wrap = content.querySelector("[data-memory-list]");
      wrap.innerHTML = rows.length
        ? ""
        : '<p class="v03-hint">这里还没有记忆。</p>';
      for (const m of rows) {
        const fixed=m.fixed_slot||(m.section==='INTIMACY'&&m.keywords.includes('__yanlan_intimacy_preferences')?'INTIMACY':null);
        const card = document.createElement("article");
        card.className = "v03-card";
        card.innerHTML = `<strong>${esc(fixed ? label(fixed) : m.title)}</strong><p class="v03-hint">${esc(label(m.section))} · ${esc(label(m.read_policy))}</p><p style="white-space:pre-wrap">${esc(m.content)}</p><div class="v03-actions">${button("查看与编辑", "data-edit")}</div>`;
        card.querySelector("[data-edit]").onclick = action(async () => {
          const detail = (await api(base + "/" + enc(m.id))).memory;
          card.innerHTML = `<h2>${esc(fixed ? label(fixed) : m.title)}</h2><form>${!fixed ? field("标题", "edit-title", m.title) + field("关键词（逗号分隔）", "edit-keywords", m.keywords.join("，")) + "<label>读取规则<select name=edit-policy>" + ["ALWAYS", "RECALL", "MANUAL"].map((p) => "<option value=" + p + " " + (p === m.read_policy ? "selected" : "") + ">" + label(p) + "</option>").join("") + "</select></label>" : ""}${area("记忆正文", "body", detail.content)}${area("追加内容", "append")} ${m.type === "OPINION" ? area("观点变更原因（必填）", "reason") : ""}<div class="v03-actions"><button class="action">${m.type === "OPINION" ? "修订观点" : "保存正文"}</button>${button("追加", "data-append")}${button(fixed ? "清空固定资料" : "删除这条记忆", "data-delete")}</div></form><details><summary>追加记录与最近三次观点修订</summary><pre style="white-space:pre-wrap">${esc(json({ appends: detail.appends, revisions: detail.revisions }))}</pre></details>`;
          const f = card.querySelector("form");
          f.onsubmit = action(async () => {
            await api(
              base + "/" + (m.type === "OPINION" ? "change_opinion" : "update"),
              {
                method: "POST",
                body:
                  m.type === "OPINION"
                    ? {
                        id: m.id, expected_version:detail.version,
                        new_content: f.elements.namedItem("body").value, change_kind:"change",
                        reason: f.elements.namedItem("reason").value,
                        title: f.elements.namedItem("edit-title").value,
                        keywords: f.elements
                          .namedItem("edit-keywords")
                          .value.split(/[,，]/)
                          .map((x) => x.trim())
                          .filter(Boolean),
                        read_policy: f.elements.namedItem("edit-policy").value,
                      }
                    : {
                        id: m.id, expected_version:detail.version,
                        content: f.elements.namedItem("body").value,
                        ...(!fixed
                          ? {
                              title: f.elements.namedItem("edit-title").value,
                              keywords: f.elements
                                .namedItem("edit-keywords")
                                .value.split(/[,，]/)
                                .map((x) => x.trim())
                                .filter(Boolean),
                              read_policy:
                                f.elements.namedItem("edit-policy").value,
                            }
                          : {}),
                      },
              },
            );
            await list();
          });
          f.querySelector("[data-append]").onclick = action(async () => {
            await api(base + "/append", {
              method: "POST",
              body: { id: m.id, expected_version:detail.version, content: f.elements.namedItem("append").value },
            });
            await list();
          });
          f.querySelector("[data-delete]").onclick = action(async () => {
            if (
              !confirm(
                fixed
                  ? "清空此固定资料？槽位会保留。"
                  : "删除这条记忆？此操作只影响当前助手。",
              )
            )
              return;
            await api(base + "/" + (fixed ? "clear" : "delete"), {
              method: "POST",
              body: { id: m.id, expected_version:detail.version },
            });
            await list();
          });
        });
        wrap.append(card);
      }
    };
    content.querySelector("[data-search]").onsubmit = action(async (e) =>
      list(e.target.elements.namedItem("query").value),
    );
    content.querySelector("[data-new]").onsubmit = action(async (e) => {
      const f = e.target;
      await api(base + "/create", {
        method: "POST",
        body: {
          title: f.elements.namedItem("title").value,
          content: f.elements.namedItem("content").value,
          section: f.elements.namedItem("section").value,
          read_policy: f.elements.namedItem("read_policy").value,
          keywords: f.elements
            .namedItem("keywords")
            .value.split(/[,，]/)
            .map((x) => x.trim())
            .filter(Boolean),
        },
      });
      f.reset();
      await list();
    });
    await list();
  }
  async function social() {
    const base = `/agents/${enc(agentId)}/social/`;
    const people =
      (await api(base + "person_search", { method: "POST", body: {} }))
        .result || [];
    content.innerHTML = `<h2>人物与关系</h2><p class="v03-hint">人物姓名、别名及事件关键词用于条件召回；人物与事件都属于当前助手。</p><div data-people></div><form data-person><h2>认识一个人</h2>${field("姓名", "name")}${field("别名（逗号分隔）", "aliases")}<label>归属<select name="owner"><option value="ASSISTANT">助手认识的人</option><option value="USER">用户认识的人</option></select></label>${area("第一印象", "first_impression")}${area("当前看法", "opinion")}${field("认识方式", "met_how")}${field("联系方式（可选）", "contact")}<button class="action">保存人物</button></form>`;
    const wrap = content.querySelector("[data-people]");
    for (const p of people) {
      const card = document.createElement("article");
      card.className = "v03-card";
      card.innerHTML = `<strong>${esc(p.data.name)}</strong><p>${esc(p.data.opinion)}</p>${button("人物详情与事件", "data-detail")}`;
      card.querySelector("button").onclick = action(async () => {
        const d = (
          await api(base + "person_get", { method: "POST", body: { id: p.id } })
        ).result;
        card.innerHTML = `<form data-edit-person>${field("姓名", "name", d.data.name)}${field("别名（逗号分隔）", "aliases", (d.data.aliases || []).join("，"))}${area("第一印象", "first_impression", d.data.first_impression)}${area("当前看法", "opinion", d.data.opinion)}${field("认识方式", "met_how", d.data.met_how)}${field("联系方式", "contact", d.data.contact)}<button class="action">保存人物修改</button>${button("删除人物", "data-delete-person")}</form><h2>相关事件</h2><div data-events></div><form data-event>${field("事件标题", "title")}${area("事件内容", "content")}${field("关键词（逗号分隔）", "keywords")}<button class="action">添加事件</button></form>`;
        card.querySelector("[data-edit-person]").onsubmit = action(
          async (e) => {
            await api(base + "person_update", {
              method: "POST",
              body: {
                id: p.id, expected_version:d.version,
                ...Object.fromEntries(new FormData(e.target)),
                aliases: e.target.elements
                  .namedItem("aliases")
                  .value.split(/[,，]/)
                  .map((x) => x.trim())
                  .filter(Boolean),
              },
            });
            await render();
          },
        );
        card.querySelector("[data-delete-person]").onclick = action(
          async () => {
            if (!confirm("删除当前助手的此人物？其事件将退出召回。")) return;
            await api(base + "person_delete", {
              method: "POST",
              body: { id: p.id, expected_version:d.version },
            });
            await render();
          },
        );
        for (const event of d.events || []) {
          const el = document.createElement("div");
          el.className = "v03-card";
          el.innerHTML = `<form>${field("事件标题", "title", event.title)}${area("事件内容", "content", event.content)}<button class="action">保存事件</button>${button("删除事件", "data-delete-event")}</form>`;
          el.querySelector("form").onsubmit = action(async (e) => {
            await api(base + "event_update", {
              method: "POST",
              body: {
                id: event.id, expected_version:event.version,
                title: e.target.elements.namedItem("title").value,
                content: e.target.elements.namedItem("content").value,
              },
            });
            await render();
          });
          el.querySelector("[data-delete-event]").onclick = action(async () => {
            if (!confirm("删除此事件？")) return;
            await api(base + "event_delete", {
              method: "POST",
              body: { id: event.id, expected_version:event.version },
            });
            await render();
          });
          card.querySelector("[data-events]").append(el);
        }
        card.querySelector("[data-event]").onsubmit = action(async (e) => {
          const f = e.target;
          await api(base + "event_create", {
            method: "POST",
            body: {
              person_id: p.id,
              title: f.elements.namedItem("title").value,
              content: f.elements.namedItem("content").value,
              keywords: f.elements
                .namedItem("keywords")
                .value.split(/[,，]/)
                .map((x) => x.trim())
                .filter(Boolean),
            },
          });
          await render();
        });
      });
      wrap.append(card);
    }
    content.querySelector("[data-person]").onsubmit = action(async (e) => {
      const f = e.target;
      const data = Object.fromEntries(new FormData(f));
      data.aliases = data.aliases
        .split(/[,，]/)
        .map((x) => x.trim())
        .filter(Boolean);
      await api(base + "person_create", { method: "POST", body: data });
      await render();
    });
  }
  async function providers(target=content,embedded=false,onlyId=null) {
    let localBusy=false;const bindAction=embedded?(fn=>async e=>{e?.preventDefault();if(localBusy)return;localBusy=true;const controls=[...target.querySelectorAll('button,input,select')].filter(el=>!el.disabled);controls.forEach(el=>el.disabled=true);try{await fn(e);}catch(error){window.showToast?.(error.message);}finally{localBusy=false;controls.forEach(el=>{if(el.isConnected)el.disabled=false;});}}):action;
    const connections =
      (await api("/provider-connections")).provider_connections || [];
    if(!target?.isConnected||(embedded&&!window.YanlanGate6?.state.authenticated))return;
    target.innerHTML = `<p class="v03-hint">共享连接的 API Key 仅写入服务器加密存储，保存后不会回显。兼容服务只允许公开 HTTPS 域名。</p><div data-providers></div><h2>添加兼容提供商</h2><form data-provider>${field("名称", "name")}${field("Base URL，例如 https://api.example.com/v1", "url", "", "url")}${field("API Key", "key", "", "password")}<button class="action">加密保存连接</button></form>`;
    if(embedded){target.querySelector('[data-provider]').hidden=true;target.querySelector('h2').hidden=true;}
    for (const p of connections.filter(p=>onlyId?p.id===onlyId:(!embedded||p.provider==='openai-compatible'))) {
      const c = document.createElement("article");
      c.className = "v03-card";
      c.innerHTML = `<strong>${esc(p.name)}</strong><p class="v03-hint">${esc(p.provider)} · ${esc(p.status)}</p><div class="v03-actions">${button("读取模型列表", "data-models")}${button("连接测试（不发聊天请求）", "data-test")}${p.provider === "openai-compatible" ? button("手动添加模型", "data-manual") : ""}</div><div data-model-list></div><details><summary>修改连接</summary><form data-edit-provider>${field("名称", "name", p.name)}${field("Base URL", "url", p.base_url || "", "url")}<label><input type=checkbox name=enabled ${p.enabled ? "checked" : ""}>启用此连接</label><button class="action">保存连接修改</button><p class="v03-hint">更换 API Key 请创建新连接，再为助手选择新连接；旧快照会保留原凭据版本。</p></form></details>`;
      c.querySelector("[data-edit-provider]").onsubmit = bindAction(async (e) => {
        const f = e.target;
        await api("/provider-connections/" + enc(p.id), {
          method: "PATCH",
          body: {
            name: f.elements.namedItem("name").value,
            base_url: f.elements.namedItem("url").value,
            enabled: f.elements.namedItem("enabled").checked,
          },
        });
        await providers(target,embedded,onlyId);
      });
      c.querySelector("[data-test]").onclick = bindAction(async () => {
        await api("/provider-connections/" + enc(p.id) + "/test", {
          method: "POST",
        });
        await providers(target,embedded,onlyId);
      });
      c.querySelector("[data-models]").onclick = bindAction(async () => {
        const result = await api(
          "/provider-connections/" + enc(p.id) + "/models:refresh",
          { method: "POST" },
        );
        c.querySelector("[data-model-list]").textContent =
          (result.models || []).map((m) => m.model || m.id).join(" · ") ||
          "上游未返回模型，可手动填写。";
      });
      c.querySelector("[data-manual]")?.addEventListener("click", () => {
        const target = c.querySelector("[data-model-list]");
        target.innerHTML = `<form>${field("实际模型 ID", "model")}${field("显示名称", "display_name")}<label><input name="supports_tools" type="checkbox"> 供应商确认支持工具调用</label><label><input name="image" type="checkbox"> 供应商确认支持图片</label><button class="action">保存模型</button></form>`;
        target.querySelector("form").onsubmit = bindAction(async (e) => {
          const f = e.target;
          await api("/provider-connections/" + enc(p.id) + "/models/manual", {
            method: "POST",
            body: {
              model: f.elements.namedItem("model").value,
              display_name: f.elements.namedItem("display_name").value,
              supports_tools: f.elements.namedItem("supports_tools").checked,
              input_modalities: f.elements.namedItem("image").checked
                ? ["text", "image"]
                : ["text"],
            },
          });
          target.textContent = "模型已保存，实际可用性仍待聊天验证。";
        });
      });
      target.querySelector("[data-providers]").append(c);
    }
    target.querySelector("[data-provider]").onsubmit = bindAction(async (e) => {
      const f = e.target;
      try {
        await api("/provider-connections", {
          method: "POST",
          body: {
            provider: "openai-compatible",
            name: f.elements.namedItem("name").value,
            base_url: f.elements.namedItem("url").value,
            api_key: f.elements.namedItem("key").value,
          },
        });
      } finally {
        f.elements.namedItem("key").value = "";
      }
      await providers(target,embedded,onlyId);
    });
  }
  async function mcps() {
    const servers = (await api("/mcp-servers")).mcp_servers || [];
    if (!servers.some((s) => s.id === selectedServer))
      selectedServer = servers[0]?.id || "";
    content.innerHTML = `<p class="v03-hint">共享 MCP 连接的 Header 值全部加密，查询只返回名称。Authorization 自定义头仅可用于“无内置认证”的连接。</p><label>连接<select data-server>${servers.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} · ${esc(s.auth_type)}</option>`).join("")}</select></label><div data-header-editor></div><h2>新建 HTTP MCP</h2><form data-new-mcp>${field("名称", "name")}${field("服务器 URL", "url", "", "url")}<button class="action">创建连接</button></form>`;
    content.querySelector("[data-new-mcp]").onsubmit = action(async (e) => {
      const f = e.target;
      const r = await api("/mcp-servers", {
        method: "POST",
        body: {
          name: f.elements.namedItem("name").value,
          url: f.elements.namedItem("url").value,
          transport: "streamable-http",
          auth_type: "none",
          enabled: true,
        },
      });
      selectedServer = r.mcp_server?.id || "";
      await render();
    });
    const select = content.querySelector("[data-server]");
    select.value = selectedServer;
    select.onchange = action(async () => {
      selectedServer = select.value;
      await render();
    });
    if (!selectedServer) return;
    const current = servers.find((s) => s.id === selectedServer);
    const connection = document.createElement("details");
    connection.innerHTML = `<summary>修改当前 MCP 连接</summary><form>${field("名称", "name", current.name)}${field("服务器 URL", "url", current.url, "url")}<button class="action">保存连接修改</button></form>`;
    content.querySelector("[data-header-editor]").before(connection);
    connection.querySelector("form").onsubmit = action(async (e) => {
      const f = e.target;
      await api("/mcp-servers/" + enc(selectedServer), {
        method: "PATCH",
        body: {
          name: f.elements.namedItem("name").value,
          url: f.elements.namedItem("url").value,
        },
      });
      await render();
    });
    const headers =
      (await api("/mcp-servers/" + enc(selectedServer) + "/headers")).headers ||
      [];
    const editor = content.querySelector("[data-header-editor]");
    editor.innerHTML = `<form data-headers><div data-rows></div><div class="v03-actions">${button("添加请求头", "data-add")}<button class="action">加密保存请求头</button>${button("连接测试", "data-test")}${button("发现工具", "data-discover")}</div></form>`;
    const add = (h = { name: "", configured: false }) => {
      const row = document.createElement("div");
      row.className = "v03-card";
      row.innerHTML = `${field("Header Name", "header-name", h.name)}<label>Header Value<input name="header-value" type="password" autocomplete="new-password" placeholder="${h.configured ? "已保存；留空保留原值" : "输入请求头值"}"></label>${button("移除此请求头", "data-remove")}`;
      row.dataset.configured = String(h.configured);
      row.querySelector("[data-remove]").onclick = () => row.remove();
      editor.querySelector("[data-rows]").append(row);
    };
    headers.forEach(add);
    if(!headers.length)add();

    editor.querySelector("[data-add]").onclick = () => add();
    editor.querySelector("form").onsubmit = action(async () => {
      const values = [...editor.querySelectorAll(".v03-card")].map((row) => {
        const name = row.querySelector("[name=header-name]").value;
        const value = row.querySelector("[name=header-value]").value;
        return {
          name,
          ...(value || row.dataset.configured !== "true" ? { value } : {}),
        };
      });
      try {
        await api("/mcp-servers/" + enc(selectedServer) + "/headers", {
          method: "PUT",
          body: { headers: values },
        });
      } finally {
        editor
          .querySelectorAll("[name=header-value]")
          .forEach((el) => (el.value = ""));
      }
      await render();
    });
    editor.querySelector("[data-test]").onclick = action(async () => {
      await api("/mcp-servers/" + enc(selectedServer) + "/test", {
        method: "POST",
      });
      await render();
    });
    editor.querySelector("[data-discover]").onclick = action(async () => {
      await api("/mcp-servers/" + enc(selectedServer) + "/tools/refresh", {
        method: "POST",
      });
      await render();
    });
  }
  const entry = document.createElement("button");
  entry.type = "button";
  entry.className = "action";
  entry.textContent = "✧ 管理";
  entry.setAttribute("aria-label", "打开星空工作台");
  entry.style.cssText = "color:var(--a);padding:8px;font-size:13px";
  entry.onclick = () => void open().catch(error);
  document.querySelector(".topbar")?.append(entry);
  window.YanlanV03 = Object.freeze({ open,clearPrivateState,renderProviders:providers });
  window.addEventListener("pagehide",clearPrivateState);
})();
