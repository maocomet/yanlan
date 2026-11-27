/* The real diary entry only; no prototype records or simulated generation. */
(() => {
  class LastTurnUI {
    constructor(host) {
      this.host = host;
      this.edits = new Map();
      this.busy = new Set();
      this.attempts = new Map();
      this.boundArticles = new WeakSet();
    }
    clear() {
      this.edits.clear();
      this.busy.clear();
      this.attempts.clear();
    }
    bind(root, turn, cid) {
      if (!turn?.supported || !turn.message_id) return;
      root.querySelectorAll(".reply-versions").forEach((n) => n.remove());
      const article = [...root.querySelectorAll("article.message.user")].find(
        (n) => n.dataset.message === turn.message_id,
      );
      if (article) {
        article.tabIndex = 0;
        if (!this.boundArticles.has(article)) {
        this.boundArticles.add(article);
        const menu = (e) => {
          const current = this.host.current();
          if (current.cid !== cid || current.turn?.message_id !== article.dataset.message) return;
          if (e) {
            e.preventDefault();
            e.stopPropagation();
          }
          this.host.ui.showSheet(
            "这条消息",
            '<button class="row" data-action="last-turn-edit">编辑</button>',
          );
        };
        article.addEventListener("contextmenu", menu);
        article.addEventListener("keydown", (e) => {
          if (e.key === "F2" || (e.shiftKey && e.key === "F10")) menu(e);
        });
        let press = null,
          timer;
        article.addEventListener(
          "pointerdown",
          (e) => {
            if (e.target.closest("form") || e.button !== 0) return;
            press = { x: e.clientX, y: e.clientY };
            timer = setTimeout(() => {
              press = null;
              if (article.isConnected) menu();
            }, 550);
          },
          { passive: true },
        );
        const cancel = () => {
          clearTimeout(timer);
          press = null;
        };
        article.addEventListener(
          "pointermove",
          (e) => {
            if (
              press &&
              Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10
            )
              cancel();
          },
          { passive: true },
        );
        ["pointerup", "pointercancel", "pointerleave"].forEach((e) =>
          article.addEventListener(e, cancel),
        );
        }
        if (this.edits.has(cid) && !article.querySelector("[data-last-turn-editor]")) this.paintEditor(article, turn, cid);
      }
      const versions = turn.versions || [],
        index = versions.findIndex(
          (v) => v.generation_id === turn.selected_generation_id,
        );
      if (!versions.length || this.host.active(cid)) return;
      const nav = document.createElement("nav");
      nav.className = "reply-versions";
      nav.setAttribute("aria-label", "最后一轮回复版本");
      const add = (label, fn, disabled = false) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.disabled = disabled;
        b.onclick = fn;
        nav.append(b);
      };
      const blocked = this.busy.has(cid) || this.host.active(cid);
      if (versions.length > 1) {
        add(
          "‹",
          () => void this.select(cid, turn, versions[index - 1]),
          blocked || index <= 0,
        );
        const count = document.createElement("small");
        count.textContent = `${index + 1}/${versions.length}`;
        nav.append(count);
        add(
          "›",
          () => void this.select(cid, turn, versions[index + 1]),
          blocked || index >= versions.length - 1,
        );
      }
      add("", () => void this.generate(cid, turn), this.busy.has(cid));
      const regenerate = nav.lastElementChild;
      regenerate.setAttribute("aria-label", "重新生成");
      regenerate.title = "重新生成";
      regenerate.className = "regenerate-icon";
      regenerate.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5 M4 14a8 8 0 0 0 14 4l3-3m0 5v-5h-5"/></svg>';
      const selected = versions[index],
        target = [...root.querySelectorAll("article.message")]
          .reverse()
          .find((n) =>
            selected?.output_message_ids?.includes(n.dataset.message),
          );
      if (target) {
        let footer = target.querySelector(".reply-footer");
        if (!footer) {
          footer = document.createElement("div");
          footer.className = "reply-footer";
          target.append(footer);
        }
        footer.append(nav);
      } else (root.querySelector("#messages") || root).append(nav);
    }
    async edit() {
      const { cid, turn } = this.host.current();
      if (!turn?.supported || !turn.message_id) return;
      await this.host.ui.closeSheet();
      if (!this.host.canEdit(cid)) {
        this.host.ui.notice("消息还在提交，请稍后再编辑");
        return;
      }
      this.edits.set(cid, {
        text: turn.content,
        original: turn.content,
        version: turn.version,
      });
      this.host.ui.render();
      document.querySelector("[data-last-turn-editor] textarea")?.focus();
    }
    paintEditor(article, turn, cid) {
      const draft = this.edits.get(cid),
        text = article.querySelector(".message-text") || article.insertBefore(Object.assign(document.createElement("div"), {className:"message-text"}), article.querySelector(".message-attachments,.user-avatar"));
      const f = document.createElement("form");
      f.dataset.lastTurnEditor = "";
      f.className = "last-turn-editor";
      const input = document.createElement("textarea");
      input.setAttribute("aria-label", "编辑最后一条消息");
      input.value = draft.text;
      input.rows = Math.max(2, Math.min(10, draft.text.split("\n").length));
      input.oninput = () => (draft.text = input.value);
      const actions = document.createElement("div");
      actions.className = "actions";
      const save = document.createElement("button");
      save.textContent = this.busy.has(cid) ? "正在保存…" : "保存并重新生成";
      save.disabled = this.busy.has(cid);
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "取消";
      cancel.disabled = this.busy.has(cid);
      cancel.onclick = () => {
        this.edits.delete(cid);
        this.host.ui.render();
      };
      actions.append(save, cancel);
      f.append(input, actions);
      article.removeAttribute("data-attachment-only");
      text.classList.remove("has-sticker-segments");
      delete text.dataset.stickerRenderSig;
      text.replaceChildren(f);
      f.onsubmit = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!draft.text.trim()) return this.host.ui.notice("消息不能为空");
        void this.generate(
          cid,
          { ...turn, content: draft.original, version: draft.version },
          draft.text,
        );
      };
    }
    async generate(cid, turn, content) {
      if (this.busy.has(cid)) return;
      this.busy.add(cid);
      const body = {
        message_id: turn.message_id,
        expected_content: turn.content,
        expected_version: turn.version,
        ...(content !== undefined ? { content } : {}),
      };
      const signature = JSON.stringify(body),
        old = this.attempts.get(cid);
      const attempt =
        old?.signature === signature
          ? old
          : { signature, key: crypto.randomUUID() };
      this.attempts.set(cid, attempt);
      this.host.ui.render();
      try {
        await this.host.generate(cid, body, attempt.key);
        this.attempts.delete(cid);
        this.edits.delete(cid);
      } catch (error) {
        this.host.ui.notice(error.message);
      } finally {
        this.busy.delete(cid);
        if (this.host.current().cid === cid) this.host.ui.render();
      }
    }
    async select(cid, turn, version) {
      if (!version || this.busy.has(cid)) return;
      this.busy.add(cid);
      try {
        await this.host.api(
          "/conversations/" + encodeURIComponent(cid) + "/last-turn/select",
          {
            method: "POST",
            headers: { "Idempotency-Key": crypto.randomUUID() },
            body: {
              message_id: turn.message_id,
              generation_id: version.generation_id,
              expected_version: turn.version,
            },
          },
        );
        this.edits.delete(cid);
        await this.host.reload(cid);
      } catch (error) {
        this.host.ui.notice(error.message);
      } finally {
        this.busy.delete(cid);
        if (this.host.current().cid === cid) this.host.ui.render();
      }
    }
  }
  window.YanlanLastTurnUI = LastTurnUI;
})();
