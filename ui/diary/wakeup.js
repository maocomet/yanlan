(() => {
  "use strict";
  const node = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const button = (text, fn, cls = "quiet") => {
    const b = node("button", text, cls);
    b.type = "button";
    b.onclick = fn;
    return b;
  };
  const base = (id) => "/agents/" + encodeURIComponent(id) + "/wakeups",
    statusNames = {
      queued: "等待执行",
      waiting: "暂缓等待",
      running: "执行中",
      sent: "已发送消息",
      silent: "已完成 · 选择沉默",
      skipped: "已跳过",
      cancelled: "已取消",
      failed: "执行失败",
    };
  const reasons = {
    cancellation_unconfirmed: "等待 Worker 确认旧运行已停止；尚未释放 Session，也不会重复生成",
    quiet_hours: "免打扰时段",
    daily_limit: "本计划每日额度已用尽",
    agent_daily_limit: "伙伴24小时保护额度已用尽",
    chat_busy: "普通聊天优先",
    agent_busy: "这位伙伴正在执行其他唤醒",
    rotation_busy: "等待上下文轮换",
    cooldown: "主动消息冷却中",
    foreground_priority: "用户聊天优先",
    new_user_activity: "已有新的用户消息",
    plan_changed: "计划已修改",
    plan_disabled: "计划已暂停",
    plan_deleted: "计划已删除",
    target_unavailable: "绑定聊天或伙伴不可用",
    max_delay_exceeded: "超过最大延迟，未补执行",
    execution_uncertain_no_retry: "执行状态不确定，未自动重复请求",
    decision_missing: "模型没有明确决定发送或沉默",
    tool_failed_or_incomplete: "工具失败或尚未完成",
    execution_failed: "执行未完成；请检查模型配置或诊断",
    generation_not_completed: "生成未正常完成",
    cancel_requested: "请求取消",
    user_cancelled: "用户取消",
  };
  const time = (v) => (v ? new Date(v).toLocaleString() : "尚未安排");
  function notice(root) {
    const n = node("p", "", "inline-status");
    n.setAttribute("role", "status");
    root.append(n);
    return n;
  }
  function error(n, e) {
    n.textContent = e.user_message || e.message || "操作失败，请稍后重试";
  }
  function field(root, label, type, value) {
    const l = node("label", label),
      i = node(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") i.type = ["number", "time", "date"].includes(type) ? "text" : type;
    if (type === "number") i.inputMode = "numeric";
    if (type === "time") { i.placeholder = "HH:mm"; i.autocomplete = "off"; }
    if (type === "date") { i.placeholder = "YYYY-MM-DD"; i.autocomplete = "off"; }
    i.value = value ?? "";
    i.setAttribute("aria-label", label);
    l.append(i);
    root.append(l);
    return i;
  }
  const select = (...args) => window.YanlanSettings.choice(...args);
  function toggle(on, label, fn) {
    const l = node("label", undefined, "switch wakeup-switch"),
      i = node("input");
    i.type = "checkbox";
    i.checked = on;
    i.setAttribute("aria-label", label);
    i.onchange = () => fn(i);
    l.append(node("span",label,"sr-only"),i);
    return l;
  }
  function enhance(root) {
    window.YanlanPencilSwitch?.enhance(root);
  }
  function confirmUsage(root) {
    return new Promise((resolve) => {
      const mask = node("div", undefined, "wakeup-mask"),
        card = node("section", undefined, "wakeup-confirm");
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-label", "确认测试唤醒");
      card.append(
        node("h2", "测试一次唤醒？"),
        node(
          "p",
          "会在已保存的绑定聊天中运行真实模型，可能产生模型用量；模型可以选择沉默。这次测试不会重置空闲倒计时。",
        ),
      );
      const old = document.activeElement;
      const close = (v) => {
        mask.remove();
        old?.focus();
        resolve(v);
      };
      card.append(
        button("取消", () => close(false)),
        button("确认测试", () => close(true), "primary"),
      );
      mask.append(card);
      root.append(mask);
      mask.onclick = (e) => {
        if (e.target === mask) close(false);
      };
      mask.onkeydown = (e) => {
        if (e.key === "Escape") { e.stopPropagation(); close(false); }
        if (e.key === "Tab") {
          const b = [...card.querySelectorAll("button")];
          if (e.shiftKey && document.activeElement === b[0]) {
            e.preventDefault();
            b.at(-1).focus();
          } else if (!e.shiftKey && document.activeElement === b.at(-1)) {
            e.preventDefault();
            b[0].focus();
          }
        }
      };
      card.querySelector("button").focus();
    });
  }
  async function list(root, agent, host) {
    root.replaceChildren(); root.classList.add("paper-settings");
    const s = notice(root);
    try {
      const data = await host.api(base(agent));
      if (!root.isConnected) return;
      for (const p of data.plans) {
        const row = node("div", undefined, "permission-row"),
          name = button(
            p.config.name,
            () => host.ui.go("wakeup-detail", { pid: agent, wid: p.id }),
            "resource-name",
          );
        name.append(
          node(
            "small",
            (p.latest_run
              ? (statusNames[p.latest_run.status] || p.latest_run.status) +
                " · "
              : "") +
              "预计：" +
              time(p.next_at),
          ),
        );
        row.append(
          name,
          toggle(p.enabled, "启用 " + p.config.name, async (i) => {
            i.disabled = true;
            try {
              await host.api(base(agent) + "/" + p.id, {
                method: "PUT",
                body: {
                  expected_version: p.version,
                  config: { ...p.config, enabled: i.checked },
                },
              });
              await list(root, agent, host);
            } catch (e) {
              i.checked = !i.checked;
              error(s, e);
              i.disabled = false;
            }
          }),
        );
        root.append(row);
      }
      if (!data.plans.length)
        root.append(node("p", "还没有唤醒计划。", "fineprint"));
      root.append(
        button("＋ 添加定时唤醒", () =>
          host.ui.go("wakeup-detail", { pid: agent, wid: null }),
        ),
      );
      enhance(root);
    } catch (e) {
      error(s, e);
    }
  }
  async function detail(root, agent, id, host) {
    root.replaceChildren();
    root.classList.add("paper-settings");
    const msg = notice(root);
    let data;
    try {
      data = await host.api(base(agent));
    } catch (e) {
      error(msg, e);
      return;
    }
    if (!root.isConnected) return;
    let plan = data.plans.find((p) => p.id === id);
    if (id && !plan) {
      msg.textContent = "计划已删除；历史记录仍保留。";
      return;
    }
    let c = structuredClone(plan?.config || data.defaults);
    const form = node("form", undefined, "form wakeup-form");
    form.onsubmit = (e) => e.preventDefault();
    root.append(form);
    const mode = select(form, "唤醒模式", [["fixed", "固定时间"], ["idle", "空闲随机"]], plan ? c.mode : "");
    mode.open = !plan;
    const settings = node("div", undefined, "wakeup-config");
    form.append(settings);
    settings.hidden = !mode.value;
    const name = field(settings, "名称", "text", c.name);
    name.maxLength = 80;
    const conv = select(
      settings,
      "绑定聊天",
      data.conversations.map((v) => [v.id, v.title + " · …" + v.id.slice(-6)]),
      c.conversation_id,
    );
    if (!c.conversation_id) conv.value = "";
    const en = toggle(c.enabled, "启用定时唤醒", () => dirty());
    const enableRow = node("div", undefined, "paper-switch-row");
    enableRow.append(node("span", "启用状态"), en); settings.append(enableRow);
    const fixed = node("section", undefined, "wakeup-mode"),
      idle = node("section", undefined, "wakeup-mode");
    settings.append(fixed, idle);
    function paintMode() {
      settings.hidden = !mode.value;
      fixed.hidden = mode.value !== "fixed";
      idle.hidden = mode.value !== "idle";
      actions.hidden = !mode.value;
    }
    mode.onchange = () => {
      if (prompt.value === data.prompts[c.mode] || (!plan && prompt.value === data.defaults.prompt))
        prompt.value = data.prompts[mode.value];
      c.mode = mode.value;
      paintMode();
    };
    const repeat = select(
        fixed,
        "重复方式",
        [
          ["once", "单次"],
          ["daily", "每日"],
          ["weekly", "每周指定星期"],
        ],
        c.fixed.repeat,
      ),
      date = field(fixed, "日期", "date", c.fixed.date || ""),
      at = field(fixed, "当地时间", "time", c.fixed.time),
      week = node("fieldset");
    week.append(node("legend", "每周星期"));
    const days = [];
    for (let n = 1; n <= 7; n++) {
      const l = node(
          "label",
          ["", "一", "二", "三", "四", "五", "六", "日"][n],
        ),
        i = node("input");
      i.type = "checkbox";
      i.checked = c.fixed.weekdays.includes(n);
      i.dataset.weekday = n;
      l.prepend(i);
      days.push(i);
      week.append(l);
    }
    const weekdays = node("details", undefined, "paper-choice"), daySummary = node("summary", "每周星期");
    weekdays.name = "paper-plan-choices";
    weekdays.append(daySummary, week); fixed.append(weekdays);
    const paintDays = () => { daySummary.textContent = "每周星期 · " + (days.filter(i => i.checked).map(i => ["", "一", "二", "三", "四", "五", "六", "日"][Number(i.dataset.weekday)]).join("、") || "请选择"); };
    week.addEventListener("change", paintDays); paintDays();
    const paintRepeat = () => {
      date.parentElement.hidden = repeat.value !== "once";
      weekdays.hidden = repeat.value !== "weekly";
    };
    repeat.onchange = () => {
      paintRepeat();
      dirty();
    };
    paintRepeat();
    const min = field(
        idle,
        "最少空闲（分钟）",
        "number",
        c.idle.minimum_minutes,
      ),
      lo = field(idle, "随机下限（分钟）", "number", c.idle.random_min_minutes),
      hi = field(idle, "随机上限（分钟）", "number", c.idle.random_max_minutes);
    const continuous = toggle(c.idle.continuous, "持续空闲唤醒", () => dirty());
    const continuousRow = node("div", undefined, "paper-switch-row");
    continuousRow.append(node("span", "持续唤醒"), continuous);
    idle.append(
      continuousRow,
      node(
        "p",
        "默认 40～60 分钟后唤醒",
        "fineprint",
      ),
    );
    const promptSettings = window.YanlanSettings.fold(settings, "唤醒提示词");
    const prompt = field(promptSettings, "唤醒提示词", "textarea", c.prompt);
    prompt.parentElement.firstChild.textContent = "";
    prompt.rows = 8;
    prompt.maxLength = 24000;
    promptSettings.append(
      button("恢复本模式默认提示词", () => {
        prompt.value = data.prompts[c.mode];
        dirty();
      }),
    );
    const advanced = window.YanlanSettings.fold(settings, "更多设置");
    const zone = field(advanced, "时区", "text", c.timezone);
    const delay = field(
        advanced,
        "最大延迟（分钟）",
        "number",
        c.max_delay_minutes,
      ),
      limit = field(advanced, "每日最多调用次数", "number", c.daily_limit),
      quiet = toggle(c.quiet.enabled, "开启免打扰", () => { paintQuiet(); dirty(); });
    const quietRow = node("div", undefined, "paper-switch-row");
    quietRow.append(node("span", "免打扰"), quiet); advanced.append(quietRow);
    const start = field(advanced, "免打扰开始", "time", c.quiet.start),
      end = field(advanced, "免打扰结束", "time", c.quiet.end);
    function paintQuiet() {
      start.parentElement.hidden = end.parentElement.hidden = !quiet.querySelector("input").checked;
    }
    paintQuiet();
    const bound = node(
        "p",
        plan
          ? "当前对话：" +
              (data.conversations.find((v) => v.id === plan.conversation_id)
                ?.title || "原聊天") +
              " · …" +
              plan.conversation_id.slice(-6)
          : "尚未保存",
        "fineprint",
      ),
      next = node("p", "下次唤醒：" + time(plan?.next_at), "fineprint");
    settings.append(
      bound,
      next,
      node(
        "p",
        plan?.latest_run
          ? "最近状态：" +
              (statusNames[plan.latest_run.status] || plan.latest_run.status)
          : "尚未执行",
        "fineprint",
      ),

    );
    let changed = !plan;
    bound.hidden = !!plan;
    const save = button(
      "保存计划",
      async () => {
        if (!mode.value) { msg.textContent = "请先选择唤醒模式。"; return; }
        save.disabled = true;
        try {
          if (mode.value === "fixed" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at.value.trim())) throw Error("时间请填写 HH:mm，例如 08:30");
          if (mode.value === "fixed" && repeat.value === "once" && !/^\d{4}-\d{2}-\d{2}$/.test(date.value.trim())) throw Error("日期请填写 YYYY-MM-DD");
          c = {
            conversation_id: conv.value,
            name: name.value,
            enabled: en.querySelector("input").checked,
            mode: c.mode,
            timezone: zone.value,
            prompt: prompt.value,
            fixed: {
              repeat: repeat.value,
              time: at.value.trim(),
              ...(repeat.value === "once" ? { date: date.value.trim() } : {}),
              weekdays: days
                .filter((i) => i.checked)
                .map((i) => Number(i.dataset.weekday)),
            },
            idle: {
              minimum_minutes: Number(min.value),
              random_min_minutes: Number(lo.value),
              random_max_minutes: Number(hi.value),
              continuous: continuous.querySelector("input").checked,
            },
            max_delay_minutes: Number(delay.value),
            daily_limit: Number(limit.value),
            quiet: {
              enabled: quiet.querySelector("input").checked,
              start: start.value.trim(),
              end: end.value.trim(),
            },
          };
          const result = await host.api(
            base(agent) + (plan ? "/" + plan.id : ""),
            {
              method: plan ? "PUT" : "POST",
              body: {
                config: c,
                ...(plan ? { expected_version: plan.version } : {}),
              },
            },
          );
          plan = result.plan;
          changed = false;
          msg.textContent = "已保存";
          await host.ui.go("wakeup-detail", { pid: agent, wid: plan.id });
        } catch (e) {
          error(msg, e);
          save.disabled = false;
        }
      },
      "primary",
    );
    const test = button("立即测试唤醒", async () => {
      if (changed || !plan) {
        msg.textContent = "请先保存设置，避免在旧绑定中执行。";
        return;
      }
      if (!(await confirmUsage(root))) return;
      test.disabled = true;
      try {
        const result = await host.api(base(agent) + "/" + plan.id + "/test", {
          method: "POST",
          body: { confirm_usage: true, request_key: crypto.randomUUID() },
        });
        host.ui.go("wakeup-run", { pid: agent, wid: result.run.id });
      } catch (e) {
        error(msg, e);
        test.disabled = false;
      }
    });
    function dirty() {
      changed = true;
      bound.hidden = false;
      save.disabled = !mode.value;
      test.disabled = true;
      msg.textContent = "尚未保存";
    }
    form.addEventListener("input", dirty);
    form.addEventListener("change", dirty);
    const actions = node("div", undefined, "wakeup-actions");
    actions.append(save, test); root.append(actions); paintMode();
    save.disabled = !mode.value;
    test.disabled = !plan;
    enhance(root); // Skin switches before awaiting history; slow history must not flash raw checkboxes.
    if (plan) {
      advanced.append(
        button(
          "删除计划",
          async () => {
            try {
              if (root.closest(".anchored-body") && !confirm("删除这项定时唤醒计划？")) return;
              await host.api(base(agent) + "/" + plan.id, { method: "DELETE" });
              host.ui.go("wakeups", { pid: agent });
            } catch(e) { error(msg,e); }
          },
          "quiet danger",
        ),
      );
      await runs(window.YanlanSettings.fold(root, "唤醒记录"), agent, plan.id, host, false);
    }
    enhance(root);
  }
  async function runs(root, agent, id, host, full = true, before) {
    const section = node("section", undefined, "wakeup-records");
    root.append(section);
    const m = notice(section);
    try {
      const d = await host.api(
        base(agent) +
          "/" +
          id +
          "/runs" +
          (before ? "?before=" + encodeURIComponent(before) : ""),
      );
      if (!section.isConnected) return;
      section.append(node("h2", "唤醒记录"));
      for (const r of full ? d.runs : d.runs.slice(0, 5)) {
        const b = button(
          r.name + " · " + (statusNames[r.status] || r.status),
          () => host.ui.go("wakeup-run", { pid: agent, wid: r.id }),
          "row",
        );
        b.append(
          node(
            "small",
            (r.source === "test" ? "测试 · " : "") +
              time(r.scheduled_at) +
              (r.reason
                ? " · " + (reasons[r.reason] || "执行异常，详见记录")
                : ""),
          ),
        );
        section.append(b);
      }
      if (!d.runs.length)
        section.append(node("p", "还没有唤醒记录。", "fineprint"));
      if (!full)
        section.append(
          button("查看全部记录", () =>
            host.ui.go("wakeup-history", { pid: agent, wid: id }),
          ),
        );
      else if (d.next_cursor)
        section.append(
          button("更早记录", () =>
            runs(root, agent, id, host, true, d.next_cursor),
          ),
        );
    } catch (e) {
      error(m, e);
    }
  }
  async function record(root, agent, id, host) {
    const keepDetailsOpen = root.querySelector('[data-wakeup-run-details]')?.open || false;
    root.replaceChildren(); root.classList.add("paper-settings");
    const m = notice(root);
    try {
      const d = await host.api(
        "/agents/" +
          encodeURIComponent(agent) +
          "/wakeup-runs/" +
          encodeURIComponent(id),
      );
      if (!root.isConnected) return;
      const r = d.run;
      root.append(node("h2", r.name), node("p", statusNames[r.status] || r.status));
      const details = window.YanlanSettings.fold(root, "执行详情", keepDetailsOpen);
      details.parentElement.dataset.wakeupRunDetails = "";
      details.append(
        node(
          "p",
          "伙伴：" +
            (d.agent_name || "原伙伴") +
            " · 聊天 …" +
            r.conversation_id.slice(-6),
        ),
        node("p", r.source === "test" ? "手动测试" : "自动计划"),
        node("p", "计划时间：" + time(r.scheduled_at)),
        node("p", "实际开始：" + time(r.outbound_started_at || r.started_at)),
        node("p", "结束：" + time(r.finished_at)),
        node("p", "模型：" + (d.model || "尚未选择")),
        node("p", "模式：" + (r.mode === "idle" ? "空闲随机" : "固定时间")),
        node(
          "p",
          "Generation：" + (r.generation_id || "尚未创建"),
          "fineprint",
        ),
      );
      if(d.notifications){
        details.append(node("p",r.status==='sent'?'消息已入库并发布':r.status==='silent'?'已完成，选择沉默':'消息尚未发布',"fineprint"));
        if(!d.notifications.length)details.append(node('p','没有安排系统通知','fineprint'));
        for(const n of d.notifications){const state=n.displayed_at?'手机已确认显示':n.received_at?'手机已确认接收':n.status==='accepted'?'FCM 已接受 · 手机显示未确认':({pending:'通知等待发送',leased:'正在提交通知',cancelled:'设备授权已失效',expired:'通知已过期',failed:'通知发送失败'}[n.status]||'通知状态未知');details.append(node('p',state+(n.error_code?' · '+n.error_code:''),'fineprint'));}
      }
      if (r.reason)
        root.append(
          node(
            "p",
            reasons[r.reason] || "执行异常；错误代码：" + r.reason,
            "fineprint",
          ),
        );
      const u = d.usage || {};
      details.append(
        node(
          "p",
          `输入 ${u.input_tokens ?? "不可用"} · 输出 ${u.output_tokens ?? "不可用"} · 缓存读取 ${u.cache_read_tokens ?? "不可用"} · 缓存建立 ${u.cache_creation_tokens ?? "不可用"}`,
          "fineprint",
        ),
      );
      for (const t of d.tools || [])
        details.append(
          node(
            "p",
            t.tool_name +
              " · " +
              t.status +
              (t.error_code ? " · " + t.error_code : ""),
            "fineprint",
          ),
        );
      for (const x of d.messages || [])
        root.append(
          button("查看已发送消息", () =>
            host.ui.go("chat", { cid: r.conversation_id, mid: x.id }),
          ),
        );
      if (["queued", "waiting", "running"].includes(r.status)) {
        root.append(
          button("取消本次唤醒", async () => {
            try { await host.api(
              "/agents/" +
                encodeURIComponent(agent) +
                "/wakeup-runs/" +
                id +
                "/cancel",
              { method: "POST", body: {} },
            );
            await record(root, agent, id, host); } catch(e) { error(m,e); }
          }),
        );
        setTimeout(() => {
          if (root.isConnected) void record(root, agent, id, host);
        }, 3000);
      }
    } catch (e) {
      error(m, e);
    }
  }
  window.YanlanWakeup = { list, detail, runs, record };
})();
