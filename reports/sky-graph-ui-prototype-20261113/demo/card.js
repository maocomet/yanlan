/* Paper memory card + sheet (prototype). All write actions are local demo stubs that clearly say
 * nothing was saved. Every legacy entry from ui/memory-scene.js memoryCard()/relationDetails()
 * keeps an equivalent here; `data-legacy` records where it used to live. */
(() => {
  "use strict";
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const SECTION = { DAILY: "日常", AI_OPINIONS: "AI 观点", USER_OPINIONS: "猫猫观点" };
  const KIND = { same_topic: "同主题", continues: "后续发展", revises: "认知修正", split_from: "拆分来源" };
  const POLICY = [
    ["MANUAL", "手动", "需要时手动读取"],
    ["RECALL", "召回", "提到关键词时召回"],
    ["ALWAYS", "必读", "每次对话都读取"],
  ];
  const date = (iso) => new Date(iso).toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" });
  const DEMO = "演示模式：没有保存，内容保持不变。";

  function create(ctx) {
    let mask = null,
      sheet = null,
      opener = null,
      current = null, // {kind:'memory', id} | {kind:'other'}
      leaveTimer = 0,
      relManage = false;
    const reduced = () => ctx.reducedMotion();

    function ensureSheet() {
      if (sheet) return;
      clearTimeout(leaveTimer);
      document.querySelectorAll(".sky-mask,.sky-sheet").forEach((n) => n.remove());
      mask = document.createElement("div");
      mask.className = "sky-mask";
      mask.dataset.mask = "";
      mask.addEventListener("click", () => close());
      sheet = document.createElement("section");
      sheet.className = "sky-sheet";
      sheet.setAttribute("role", "dialog");
      sheet.setAttribute("aria-modal", "true");
      sheet.addEventListener("keydown", trapTab);
      document.body.append(mask, sheet);
      ctx.setBackgroundInert(true);
      // Next frame so the transition runs; reduced motion skips it via CSS.
      requestAnimationFrame(() => {
        mask?.classList.add("is-on");
        sheet?.classList.add("is-on");
      });
    }
    function trapTab(e) {
      if (e.key !== "Tab") return;
      const list = [...sheet.querySelectorAll('button,summary,input,textarea,select,[tabindex="0"]')].filter((el) => !el.disabled && el.offsetParent !== null);
      if (!list.length) return;
      if (e.shiftKey && document.activeElement === list[0]) {
        e.preventDefault();
        list.at(-1).focus();
      } else if (!e.shiftKey && document.activeElement === list.at(-1)) {
        e.preventDefault();
        list[0].focus();
      }
    }
    function frame({ kicker = "", title, back = null, label }) {
      ensureSheet();
      sheet.setAttribute("aria-label", label || title);
      sheet.innerHTML = `<div class="sky-sheet__head">${back ? `<button type="button" class="sky-back" data-sheet-back>‹ ${esc(back.label)}</button>` : ""}<p class="sky-kicker">${kicker}</p><button type="button" class="sky-close" data-sheet-close aria-label="关闭">×</button></div><div class="sky-sheet__scroll" data-sheet-scroll><div data-sheet-body></div><p class="sky-status" role="status" data-status></p></div>`;
      sheet.querySelector("[data-sheet-close]").onclick = () => close();
      if (back) sheet.querySelector("[data-sheet-back]").onclick = back.go;
      return sheet.querySelector("[data-sheet-body]");
    }
    function status(text) {
      const el = sheet?.querySelector("[data-status]");
      if (el) el.textContent = text;
      ctx.toast(text);
    }
    function open(nextOpener) {
      if (!sheet && nextOpener && !nextOpener.closest?.(".sky-sheet")) opener = nextOpener;
    }
    function close() {
      if (!sheet) return;
      const s = sheet,
        m = mask,
        was = current;
      sheet = mask = null;
      current = null;
      relManage = false;
      ctx.setBackgroundInert(false);
      if (reduced()) { s.remove(); m.remove(); }
      else {
        s.classList.add("is-leaving");
        s.classList.remove("is-on");
        m.classList.remove("is-on");
        leaveTimer = setTimeout(() => (s.remove(), m.remove()), 180);
      }
      ctx.onClosed(was, opener);
      opener = null;
    }

    // ---------------- memory card ----------------
    function openMemory(id, nextOpener, { focusTitle = true } = {}) {
      open(nextOpener || document.activeElement);
      const m = ctx.memory(id);
      if (!m) return;
      if (current?.id !== id) relManage = false;
      current = { kind: "memory", id };
      const historical = m.lifecycle_state === "superseded";
      const body = frame({
        kicker: `<i class="sky-dot" data-section="${m.section}"></i>${SECTION[m.section]} · ${m.type === "OPINION" ? "观点" : "事件"}`,
        title: m.title,
        label: "记忆卡片：" + m.title,
      });
      const rels = ctx.relationsOf(id);
      const pol = POLICY.find((p) => p[0] === m.read_policy);
      body.innerHTML = `<article class="sky-card" data-card="${esc(m.id)}">
        <h2 tabindex="-1" data-card-title>${esc(m.title)}</h2>
        <p class="sky-card__meta">记于 ${date(m.created_at)} · 第 ${m.version} 版</p>
        ${historical ? '<p class="sky-banner" data-legacy="关联区顶部提示">已被新的记忆取代 · 只读。可在“版本与历史”中查看与恢复。</p>' : ""}
        <div class="sky-card__text" ${historical ? "data-readonly" : 'tabindex="0" role="button" aria-label="记忆正文，双击或按回车编辑" data-legacy="正文双击编辑"'} data-text></div>
        ${m.appends.length ? `<ol class="sky-appends" aria-label="追加内容">${m.appends.map((a) => `<li><time>追加 · ${date(a.created_at)}</time>${esc(a.content)}</li>`).join("")}</ol>` : ""}
        ${historical ? "" : `<div class="sky-primary"><button type="button" data-edit data-legacy="记录与历史›编辑">编辑</button><button type="button" data-append data-legacy="记录与历史›追加">追加</button></div>`}
        ${
          historical
            ? ""
            : `<section class="sky-section sky-policy" aria-labelledby="pol-h">
          <div class="sky-policy__head"><h3 id="pol-h" data-legacy="顶部 MANUAL/RECALL/ALWAYS 圆点">读取规则</h3><small data-policy-hint>${esc(pol[2])}</small></div>
          <fieldset class="sky-segment" aria-labelledby="pol-h">${POLICY.map(([v, l]) => `<label><input type="radio" name="policy" value="${v}" ${v === m.read_policy ? "checked" : ""}>${l}<small>${v}</small></label>`).join("")}</fieldset>
          <p class="sky-keywords">召回关键词：${m.keywords.length ? esc(m.keywords.join("、")) : "未填写（切换为召回前需要先填写）"}</p>
        </section>`
        }
        <details class="sky-fold" data-fold="relations" open>
          <summary>关联记忆<small>${rels.length ? rels.length + " 条" : "暂无"}</small></summary>
          <div class="sky-fold__body">
            ${rels.length ? "" : '<p class="sky-keywords">这条记忆还没有已记录的关联。星图上不会为它画线。</p>'}
            <ul class="sky-rel-list">${rels
              .map(
                (r) => `<li class="sky-row"><button type="button" data-goto="${esc(r.other.id)}"><i class="sky-dot" data-section="${r.other.section}"></i><span class="sky-rel-title">${esc(r.other.title)}${r.other.lifecycle_state === "superseded" ? " · 已被取代" : ""}</span><span class="sky-rel-kind">${KIND[r.kind]}${r.reason ? " · " + esc(r.reason) : ""} · ${date(r.created_at)}</span></button>${relManage && !historical && r.other.lifecycle_state !== "superseded" ? `<button type="button" class="sky-unlink" data-unlink="${esc(r.id)}" aria-label="解除与${esc(r.other.title)}的关联" data-legacy="关联行›解除">解除</button>` : ""}</li>`,
              )
              .join("")}</ul>
            ${
              historical
                ? ""
                : `<div class="sky-quiet-actions">${
                    relManage
                      ? `<button type="button" data-rel-action="link" data-legacy="关联›建立关联">建立关联</button><button type="button" data-rel-action="create_related" data-legacy="关联›新建关联记忆">新建关联记忆</button><button type="button" data-rel-manage aria-pressed="true">完成</button>`
                      : `<button type="button" data-rel-manage aria-pressed="false" data-legacy="各行“解除”+底部按钮">管理关联</button>`
                  }</div>`
            }
          </div>
        </details>
        <details class="sky-fold" data-fold="history">
          <summary>版本与历史<small>${m.revisions.length ? "最近修订 " + m.revisions.length : "无修订"}</small></summary>
          <div class="sky-fold__body">
            ${m.revisions.map((v) => `<details class="sky-revision"><summary>${m.type === "OPINION" ? "观点修订" : "正文修订"}${v.reason ? "：" + esc(v.reason) : ""}</summary><p>${m.type === "OPINION" ? "原观点" : "原内容"}：${esc(v.old_content)}\n${m.type === "OPINION" ? "新观点" : "新内容"}：${esc(v.new_content)}</p><small>${date(v.created_at)}</small></details>`).join("")}
            <div class="sky-quiet-actions"><button type="button" data-history="versions" data-legacy="记录与历史›完整历史">完整历史与恢复</button><button type="button" data-history="appends" data-legacy="完整历史›切换追加历史">追加历史</button></div>
          </div>
        </details>
        ${
          historical
            ? ""
            : `<details class="sky-fold" data-fold="organize">
          <summary>整理<small>拆分 · 合并</small></summary>
          <div class="sky-fold__body">${
            m.important
              ? '<p class="sky-keywords">这是一条重要记忆，按现有规则不可拆分或合并，仍可建立关联。</p>'
              : `<div class="sky-quiet-actions"><button type="button" data-rel-action="split" data-legacy="关联记忆›拆分">拆分为多条</button><button type="button" data-rel-action="merge" data-legacy="关联记忆›合并">与同类合并</button></div>`
          }</div>
        </details>
        <div class="sky-danger"><button type="button" data-delete data-legacy="记录与历史›删除记忆">删除记忆</button><small>删除后可在“历史记忆”查看与恢复</small></div>`
        }
        <p class="sky-demo-note">原型 · 虚构数据 · 所有操作只做演示，不会保存</p>
      </article>`;
      const text = body.querySelector("[data-text]");
      text.textContent = m.content || (historical ? "（空）" : "双击开始记录");
      if (!historical) {
        text.ondblclick = () => editForm(m);
        let tap = null;
        text.onpointerup = (e) => {
          if (e.pointerType !== "touch") return;
          const now = performance.now();
          if (tap && now - tap.t < 350 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 20) {
            tap = null;
            editForm(m);
          } else tap = { t: now, x: e.clientX, y: e.clientY };
        };
        text.onkeydown = (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            editForm(m);
          }
        };
        body.querySelector("[data-edit]").onclick = () => editForm(m);
        body.querySelector("[data-append]").onclick = () => appendForm(m);
        body.querySelectorAll('input[name="policy"]').forEach(
          (input) =>
            (input.onchange = () => {
              const next = input.value;
              // Revert immediately: the prototype never pretends to save.
              body.querySelector(`input[name="policy"][value="${m.read_policy}"]`).checked = true;
              if (next === "RECALL" && !m.keywords.length) {
                editForm(m, "RECALL 需要关键词：正式版会先打开编辑表单填写关键词。" + DEMO);
                return;
              }
              status(`正式版会把读取规则从 ${m.read_policy} 改为 ${next}${m.type === "OPINION" ? "（并记录观点修订原因）" : ""}。${DEMO}`);
            }),
        );
        body.querySelector("[data-delete]").onclick = () => confirmDelete(m);
        body.querySelectorAll("[data-unlink]").forEach((b) => (b.onclick = () => status("正式版会解除这条关联（需要版本校验）。" + DEMO)));
        body.querySelector("[data-rel-manage]").onclick = () => {
          relManage = !relManage;
          const open = keepOpenFolds();
          openMemory(id, null, { focusTitle: false });
          restoreFolds(open);
          sheet.querySelector("[data-rel-manage]")?.focus();
        };
      }
      body.querySelectorAll("[data-rel-action]").forEach((b) => (b.onclick = () => relationForm(m, b.dataset.relAction)));
      body.querySelectorAll("[data-history]").forEach((b) => (b.onclick = () => historyView(m, b.dataset.history === "appends")));
      body.querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => ctx.onNavigate(b.dataset.goto)));
      if (focusTitle) body.querySelector("[data-card-title]").focus({ preventScroll: true });
    }
    const keepOpenFolds = () => [...sheet.querySelectorAll(".sky-fold[open]")].map((d) => d.dataset.fold);
    const restoreFolds = (names) => sheet.querySelectorAll(".sky-fold").forEach((d) => (d.open = names.includes(d.dataset.fold)));
    const backTo = (m) => ({ label: "返回卡片", go: () => openMemory(m.id) });

    function editForm(m, note = "") {
      const body = frame({ kicker: "编辑记忆", title: "编辑记忆", back: backTo(m) });
      body.innerHTML = `<form class="sky-form" data-edit-form>
        <label>标题<input type="text" name="title" value="${esc(m.title)}"></label>
        <label>记忆<textarea name="content">${esc(m.content)}</textarea></label>
        <label>召回关键词（逗号分隔）<input type="text" name="keywords" value="${esc(m.keywords.join("，"))}"></label>
        ${m.type === "OPINION" ? '<label>观点修订原因<input type="text" name="reason"></label>' : ""}
        <div class="sky-form__actions"><button type="submit">保存</button><button type="button" data-cancel>取消</button></div>
      </form>`;
      if (note) status(note);
      body.querySelector("textarea").focus();
      body.querySelector("[data-cancel]").onclick = () => openMemory(m.id);
      body.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        openMemory(m.id);
        status("正式版会提交修改（含版本校验）。" + DEMO);
      };
    }
    function appendForm(m) {
      const body = frame({ kicker: "追加记忆", title: "追加记忆", back: backTo(m) });
      body.innerHTML = `<p class="sky-keywords">追加到「${esc(m.title)}」，原文不变。</p><form class="sky-form"><label>补充内容<textarea name="content"></textarea></label><div class="sky-form__actions"><button type="submit">保存追加</button><button type="button" data-cancel>取消</button></div></form>`;
      body.querySelector("textarea").focus();
      body.querySelector("[data-cancel]").onclick = () => openMemory(m.id);
      body.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        openMemory(m.id);
        status("正式版会保存这条追加。" + DEMO);
      };
    }
    function confirmDelete(m) {
      const body = frame({ kicker: "删除记忆", title: "删除记忆", back: backTo(m) });
      body.innerHTML = `<h2 style="font-size:17px;font-weight:400;margin:8px 0" tabindex="-1">删除「${esc(m.title)}」？</h2><p class="sky-keywords">删除后它会离开天空，可在“历史记忆”中查看与恢复。</p><div class="sky-form__actions"><button type="button" class="is-danger" data-confirm style="border:1px solid">确认删除</button><button type="button" data-cancel>取消</button></div>`;
      body.querySelector("h2").focus();
      body.querySelector("[data-cancel]").onclick = () => openMemory(m.id);
      body.querySelector("[data-confirm]").onclick = () => {
        openMemory(m.id);
        status("正式版会删除这条记忆。" + DEMO);
      };
    }
    function relationForm(m, action) {
      const titles = { link: "建立关联", create_related: "新建关联记忆", split: "拆分记忆", merge: "合并记忆" };
      const body = frame({ kicker: titles[action], title: titles[action], back: backTo(m) });
      const others = ctx
        .allMemories()
        .filter((n) => n.id !== m.id && (action !== "merge" || (n.section === m.section && !n.important)))
        .slice(0, 40);
      const choices = (type) => `<div class="sky-choices">${others.map((n) => `<label class="sky-choice"><input type="${type}" name="target" value="${esc(n.id)}"><i class="sky-dot" data-section="${n.section}"></i>${esc(n.title)}</label>`).join("")}</div>`;
      let inner = "";
      if (action === "link") inner = `<label>选择记忆（演示只列前 40 条）</label>${choices("radio")}<label>关系</label><div>${Object.entries(KIND).map(([k, v]) => `<label class="sky-choice"><input type="radio" name="kind" value="${k}" ${k === "same_topic" ? "checked" : ""}>${v}</label>`).join("")}</div>`;
      else if (action === "create_related") inner = `<label>标题<input type="text" name="title"></label><label>正文<textarea name="content"></textarea></label><p class="sky-keywords">新记忆会以“后续发展”关联到当前记忆。</p>`;
      else if (action === "split") inner = [1, 2].map((i) => `<label>标题 ${i}<input type="text" name="t${i}"></label><label>正文 ${i}<textarea name="c${i}" style="min-height:90px"></textarea></label>`).join("") + '<label class="sky-choice"><input type="checkbox" checked>同时保留来源为当前有效记忆</label>';
      else inner = `<label>选择同类记忆</label>${choices("checkbox")}<label>合并后标题<input type="text" name="title"></label><label>合并后正文<textarea name="content"></textarea></label><label class="sky-choice"><input type="checkbox" checked>同时保留来源为当前有效记忆</label>`;
      body.innerHTML = `<form class="sky-form">${inner}<label>原因<input type="text" name="reason"></label><div class="sky-form__actions"><button type="submit">保存</button><button type="button" data-cancel>取消</button></div></form>`;
      body.querySelector("[data-cancel]").onclick = () => openMemory(m.id);
      body.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        openMemory(m.id);
        status(`正式版会执行“${titles[action]}”。星图上的线只会在保存成功后、按真实关系重画。${DEMO}`);
      };
      body.querySelector("input,textarea")?.focus();
    }
    function historyView(m, appendsOnly) {
      const body = frame({ kicker: appendsOnly ? "追加历史" : "完整历史", title: "记忆历史", back: backTo(m) });
      const items = appendsOnly
        ? m.appends.map((a) => `<p class="sky-revision"><small>${date(a.created_at)} · 当前有效</small>${esc(a.content)}</p>`).join("") || '<p class="sky-keywords">还没有追加历史。</p>'
        : [
            ["创建", m.created_at, "用户操作", "（演示）最初的版本"],
            ...m.revisions.map((v) => [m.type === "OPINION" ? "观点修订" : "更新正文", v.created_at, "模型工具", v.old_content]),
          ]
            .map(([op, at, src, text]) => `<details class="sky-revision"><summary>${op} · ${date(at)}</summary><small>${src}</small><p>${esc(text)}</p><button type="button" class="sky-link-btn" data-restore>恢复此版本为当前记忆</button></details>`)
            .join("");
      body.innerHTML = `<div class="sky-quiet-actions"><button type="button" data-switch>${appendsOnly ? "看版本历史" : "看追加历史"}</button></div>${items}`;
      body.querySelector("[data-switch]").onclick = () => historyView(m, !appendsOnly);
      body.querySelectorAll("[data-restore]").forEach((b) => (b.onclick = () => status("正式版会恢复所选版本（需要版本校验）。" + DEMO)));
      body.querySelector("button").focus();
    }

    // ---------------- other sheets ----------------
    function openPanel(kicker, build, nextOpener) {
      open(nextOpener || document.activeElement);
      current = { kind: "panel" };
      const body = frame({ kicker, title: kicker });
      build(body, status);
      (body.querySelector("input,button") || sheet.querySelector("[data-sheet-close]")).focus();
    }
    return {
      openMemory,
      openPanel,
      close,
      isOpen: () => !!sheet,
      currentId: () => (current?.kind === "memory" ? current.id : null),
      sheetRect: () => (sheet ? { width: sheet.offsetWidth, height: sheet.offsetHeight } : null),
      handleEscape() {
        if (!sheet) return false;
        close();
        return true;
      },
    };
  }
  window.SkyCard = { create, SECTION, KIND };
})();
