/* Stickers V1: hand-drawn sticker drawer, 4-column grid, multi-file upload, in-place naming, token bindings, and ordered segment rendering. */
(function initYanlanStickers(global) {
  "use strict";

  const STICKER_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.8q6.5-.8 13 0 .9 5.2.5 9.8-3.8 4.1-4.8 4.9-4.5.4-8.7-.2-.8-7.2 0-14.5Z"/><path d="M13.8 19.4q.3-3.2.8-4.3 1.2-.5 4.3-.7"/><path d="M8.8 10.2q.6-.9 1.4 0M13.8 10.2q.6-.9 1.4 0"/><path d="M9.6 13.4q2.4 1.8 4.8 0"/></svg>';
  const PLUS_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M12 6.5v11M6.5 12h11"/></svg>';
  const DELETE_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M7.5 7.5l9 9M16.5 7.5l-9 9"/></svg>';

  const ACCEPT_TYPES =
    "image/jpeg,image/png,image/gif,image/svg+xml,image/webp,.jpg,.jpeg,.png,.gif,.svg,.webp";

  let catalog = [];
  let catalogLoaded = false;
  let catalogPromise = null;
  let activeContext = null;
  let drawerOpen = false;
  let uploading = false;
  let sessionGeneration = 0;

  // Per-conversation tracked token insertions: cid -> { lastText: string, entries: Array<{ id, token, innerName, start, end }> }
  const draftStates = new Map();

  function normalizeTokenKey(raw) {
    return String(raw || "")
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  function getDraftState(cid, currentText = "") {
    let st = draftStates.get(cid);
    if (!st) {
      st = { lastText: String(currentText || ""), entries: [] };
      draftStates.set(cid, st);
    }
    return st;
  }

  function reconcileDraftText(cid, newText) {
    const text = String(newText || "");
    const st = getDraftState(cid, text);
    const oldText = st.lastText;
    if (text === oldText) return;

    if (!st.entries.length) {
      st.lastText = text;
      return;
    }

    // Find common prefix and suffix between oldText and text to shift unaffected token spans accurately.
    let prefix = 0;
    const minLen = Math.min(oldText.length, text.length);
    while (prefix < minLen && oldText.charCodeAt(prefix) === text.charCodeAt(prefix)) {
      prefix += 1;
    }
    let oldSuffix = oldText.length;
    let newSuffix = text.length;
    while (
      oldSuffix > prefix &&
      newSuffix > prefix &&
      oldText.charCodeAt(oldSuffix - 1) === text.charCodeAt(newSuffix - 1)
    ) {
      oldSuffix -= 1;
      newSuffix -= 1;
    }
    const delta = text.length - oldText.length;

    const surviving = [];
    for (const entry of st.entries) {
      if (entry.end <= prefix) {
        if (text.slice(entry.start, entry.end) === entry.token) {
          surviving.push(entry);
        }
      } else if (entry.start >= oldSuffix) {
        const shiftedStart = entry.start + delta;
        const shiftedEnd = entry.end + delta;
        if (shiftedStart >= 0 && text.slice(shiftedStart, shiftedEnd) === entry.token) {
          surviving.push({
            ...entry,
            start: shiftedStart,
            end: shiftedEnd,
          });
        }
      }
      // Any edit overlapping [entry.start, entry.end] invalidates this sticker_id binding.
    }
    st.entries = surviving;
    st.lastText = text;
  }

  function recordDraftInsertion(cid, fullTextAfterInsert, entry) {
    const st = getDraftState(cid, fullTextAfterInsert);
    st.entries.push(entry);
    st.lastText = String(fullTextAfterInsert || "");
  }

  function scanClientStickerTokens(content) {
    const src = String(content || "");
    const re = /（）([^\r\n`()（）]{1,40}?)（）/g;
    const tokens = [];
    let match;
    while ((match = re.exec(src)) !== null) {
      const start = match.index;
      if (start > 0 && src[start - 1] === "\\") continue;
      const inner = String(match[1] || "").trim();
      if (!inner) continue;
      const key = normalizeTokenKey(inner);
      if (!key) continue;
      tokens.push({
        raw: match[0],
        name: inner,
        normalizedKey: key,
        occurrenceIndex: tokens.length,
        start,
        end: start + match[0].length,
      });
    }
    return tokens;
  }

  function consumeDraftBindings(cid, content) {
    const text = String(content || "");
    reconcileDraftText(cid, text);
    const st = draftStates.get(cid);
    if (!st || !st.entries.length) {
      draftStates.delete(cid);
      return [];
    }
    const tokens = scanClientStickerTokens(text);
    const usedEntries = new Set();
    const bindings = [];

    for (const tok of tokens) {
      const exactEntry = st.entries.find(
        (e, idx) =>
          !usedEntries.has(idx) &&
          e.start === tok.start &&
          e.end === tok.end &&
          text.slice(e.start, e.end) === e.token,
      );
      if (exactEntry) {
        const idx = st.entries.indexOf(exactEntry);
        usedEntries.add(idx);
        bindings.push({
          occurrence_index: tok.occurrenceIndex,
          name: tok.name,
          sticker_id: exactEntry.id,
        });
      }
    }

    draftStates.delete(cid);
    return bindings;
  }

  function buildOptimisticSegments(content, bindings) {
    const text = String(content || "");
    const tokens = scanClientStickerTokens(text);
    if (!tokens.length) return undefined;

    const bindingMap = new Map();
    for (const b of bindings || []) {
      bindingMap.set(Number(b.occurrence_index), b.sticker_id);
    }

    const segments = [];
    let cursor = 0;
    let matchedAny = false;

    const pushText = (chunk) => {
      if (!chunk) return;
      const last = segments[segments.length - 1];
      if (last && last.kind === "text") {
        last.text += chunk;
      } else {
        segments.push({ kind: "text", text: chunk });
      }
    };

    for (const tok of tokens) {
      const boundId = bindingMap.get(tok.occurrenceIndex);
      let sticker = boundId ? catalog.find((s) => s.id === boundId) : null;
      if (!sticker) {
        sticker = catalog.find((s) => normalizeTokenKey(s.name) === tok.normalizedKey) || null;
      }
      if (!sticker) continue;

      if (tok.start > cursor) {
        pushText(text.slice(cursor, tok.start));
      }
      matchedAny = true;
      segments.push({
        kind: "sticker",
        sticker_id: sticker.id,
        name: sticker.name || tok.name,
        raw_token: tok.raw,
        mime_type: sticker.mime_type,
        width: sticker.width,
        height: sticker.height,
        content_url: sticker.content_url || `/api/v1/stickers/${encodeURIComponent(sticker.id)}/content`,
        available: true,
      });
      cursor = tok.end;
    }

    if (!matchedAny) return undefined;
    if (cursor < text.length) {
      pushText(text.slice(cursor));
    }
    return segments;
  }

  async function ensureCatalog(api, force = false) {
    if (!api) return catalog;
    if (catalogLoaded && !force) return catalog;
    if (catalogPromise && !force) return catalogPromise;
    const gen = sessionGeneration;
    catalogPromise = (async () => {
      try {
        const res = await api("/stickers");
        if (gen !== sessionGeneration) return catalog;
        catalog = Array.isArray(res?.stickers) ? res.stickers : [];
        catalogLoaded = true;
        return catalog;
      } finally {
        catalogPromise = null;
      }
    })();
    return catalogPromise;
  }

  function insertStickerAtCursor(c, sticker) {
    const textarea = c.form?.querySelector('textarea[name="message"]');
    if (!textarea) return;
    const currentVal = textarea.value || "";
    reconcileDraftText(c.cid, currentVal);

    const innerName = (sticker.name || "").trim() || "表情";
    const token = `（）${innerName}（）`;
    const start =
      typeof textarea.selectionStart === "number" ? textarea.selectionStart : currentVal.length;
    const end =
      typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : currentVal.length;

    const nextVal = currentVal.slice(0, start) + token + currentVal.slice(end);
    reconcileDraftText(c.cid, nextVal);
    recordDraftInsertion(c.cid, nextVal, {
      id: sticker.id,
      token,
      innerName,
      start,
      end: start + token.length,
    });

    textarea.value = nextVal;
    if (c.live?.state?.drafts) {
      c.live.state.drafts[c.cid] = nextVal;
    }
    const nextCursor = start + token.length;
    try {
      textarea.setSelectionRange(nextCursor, nextCursor);
    } catch {}
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function renderDrawerGrid(c) {
    if (!c?.drawer || !c.drawer.isConnected) return;
    const grid = c.drawer.querySelector(".sticker-grid");
    if (!grid) return;
    grid.replaceChildren();

    // Cell 0: Hand-drawn dashed '+' multi-file upload cell
    const addCell = document.createElement("div");
    addCell.className = "sticker-cell sticker-add-cell";

    const addLabel = document.createElement("label");
    addLabel.className = "sticker-add-box";
    addLabel.title = "从本地批量添加表情包（JPG/PNG/GIF/SVG/WebP）";
    addLabel.setAttribute("aria-label", "添加表情包");
    if (uploading) addLabel.setAttribute("aria-busy", "true");

    const plusWrap = document.createElement("span");
    plusWrap.className = "sticker-add-icon";
    plusWrap.innerHTML = PLUS_ICON;

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.accept = ACCEPT_TYPES;
    fileInput.className = "sticker-file-input";
    fileInput.disabled = uploading;
    fileInput.addEventListener("change", () => {
      const files = [...(fileInput.files || [])];
      fileInput.value = "";
      if (files.length) void handleUploadFiles(c, files);
    });

    addLabel.append(plusWrap, fileInput);
    const addCaption = document.createElement("span");
    addCaption.className = "sticker-add-caption";
    addCaption.textContent = uploading ? "上传中…" : "添加";
    addCell.append(addLabel, addCaption);
    grid.append(addCell);

    // Remaining cells: user's stickers in collection
    for (const sticker of catalog) {
      const cell = document.createElement("div");
      cell.className = "sticker-cell";
      cell.dataset.stickerId = sticker.id;

      const stage = document.createElement("div");
      stage.className = "sticker-stage";

      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "sticker-pick";
      const displayLabel = (sticker.name || "").trim() || "未命名表情";
      pickBtn.setAttribute("aria-label", `插入表情：${displayLabel}`);
      pickBtn.title = sticker.name ? `点击插入（）${sticker.name}（）` : "点击插入此表情（建议在下方点击命名）";

      const img = document.createElement("img");
      img.className = "sticker-thumb";
      img.src = sticker.content_url || `/api/v1/stickers/${encodeURIComponent(sticker.id)}/content`;
      img.alt = displayLabel;
      img.loading = "lazy";
      img.decoding = "async";
      pickBtn.append(img);

      pickBtn.addEventListener("click", () => {
        insertStickerAtCursor(c, sticker);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "sticker-delete";
      delBtn.setAttribute("aria-label", `删除表情：${displayLabel}`);
      delBtn.title = "从表情包移除";
      delBtn.innerHTML = DELETE_ICON;
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void handleDeleteSticker(c, sticker);
      });

      stage.append(pickBtn, delBtn);

      const nameWrap = document.createElement("div");
      nameWrap.className = "sticker-name-wrap";

      const nameBtn = document.createElement("button");
      nameBtn.type = "button";
      nameBtn.className =
        "sticker-name-btn" + (sticker.name ? "" : " is-unnamed");
      nameBtn.textContent = sticker.name || "点击命名";
      nameBtn.title = sticker.name ? `名称：${sticker.name}（点击修改）` : "点击为表情包命名";
      nameBtn.setAttribute(
        "aria-label",
        sticker.name ? `修改表情名称：${sticker.name}` : "为表情包命名",
      );

      nameBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openInlineNameEditor(c, sticker, nameWrap);
      });

      nameWrap.append(nameBtn);
      cell.append(stage, nameWrap);
      grid.append(cell);
    }
  }

  function openInlineNameEditor(c, sticker, nameWrap) {
    if (!nameWrap || nameWrap.querySelector(".sticker-name-input")) return;
    const prevName = String(sticker.name || "");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "sticker-name-input";
    input.maxLength = 32;
    input.value = prevName;
    input.placeholder = "输入名称";
    input.setAttribute("aria-label", "表情包名称");

    let committed = false;
    const finish = async (save) => {
      if (committed) return;
      committed = true;
      const nextName = input.value
        .replace(/[\r\n()（）]/g, "")
        .trim()
        .slice(0, 32);
      if (!save || nextName === prevName) {
        renderDrawerGrid(c);
        return;
      }
      input.disabled = true;
      try {
        const res = await c.api(`/stickers/${encodeURIComponent(sticker.id)}`, {
          method: "PATCH",
          body: { name: nextName },
        });
        if (res?.sticker) {
          const idx = catalog.findIndex((s) => s.id === sticker.id);
          if (idx >= 0) catalog[idx] = res.sticker;
        } else {
          sticker.name = nextName;
        }
      } catch (err) {
        c.notice?.(err.message || "命名保存失败，请重试");
      } finally {
        renderDrawerGrid(c);
      }
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void finish(false);
      }
    });
    input.addEventListener("blur", () => {
      void finish(true);
    });

    nameWrap.replaceChildren(input);
    input.focus();
    input.select();
  }

  async function handleUploadFiles(c, files) {
    if (uploading || !files.length) return;
    uploading = true;
    renderDrawerGrid(c);
    const gen = sessionGeneration;
    try {
      const added = [];
      const errors = [];
      for (const file of files) {
        if (gen !== sessionGeneration) return;
        const form = new FormData();
        form.append("file", file, file.name || "sticker");
        try {
          const res = await c.api("/stickers", {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(60000),
          });
          if (res?.sticker) {
            added.push(res.sticker);
          } else if (Array.isArray(res?.stickers)) {
            added.push(...res.stickers);
          }
        } catch (fileErr) {
          errors.push({
            filename: file.name || "sticker",
            message: fileErr?.message || "上传失败",
          });
        }
      }
      if (gen !== sessionGeneration) return;
      if (added.length) {
        const existingIds = new Set(added.map((s) => s.id));
        catalog = [...added, ...catalog.filter((s) => !existingIds.has(s.id))];
        catalogLoaded = true;
      }
      if (errors.length && added.length) {
        c.notice?.(`已添加 ${added.length} 个表情，${errors.length} 个文件未通过校验`);
      } else if (errors.length && !added.length) {
        c.notice?.(errors[0]?.message || "所选文件无法作为表情包上传");
      } else if (added.length) {
        c.notice?.(
          added.length === 1
            ? "表情已添加，点击图片下方可命名"
            : `已批量添加 ${added.length} 个表情，点击图片下方可命名`,
        );
      }
    } catch (err) {
      if (gen === sessionGeneration) {
        c.notice?.(err.message || "上传表情包失败，请重试");
      }
    } finally {
      uploading = false;
      if (gen === sessionGeneration) {
        renderDrawerGrid(c);
      }
    }
  }

  async function handleDeleteSticker(c, sticker) {
    if (!sticker?.id) return;
    const gen = sessionGeneration;
    try {
      await c.api(`/stickers/${encodeURIComponent(sticker.id)}`, {
        method: "DELETE",
      });
      if (gen !== sessionGeneration) return;
      catalog = catalog.filter((s) => s.id !== sticker.id);
      renderDrawerGrid(c);
    } catch (err) {
      if (gen === sessionGeneration) {
        c.notice?.(err.message || "移除表情包失败");
      }
    }
  }

  function setDrawerOpen(c, open) {
    if (!c?.drawer || !c?.toggleBtn) return;
    drawerOpen = Boolean(open);
    if (drawerOpen) {
      // Exit voice mode if active so the textarea and sticker drawer work together.
      if (c.composer?.classList.contains("voice-mode")) {
        global.YanlanVoiceInput?.closeTop?.();
      }
      c.drawer.hidden = false;
      c.composer?.classList.add("sticker-drawer-open");
      c.toggleBtn.setAttribute("aria-expanded", "true");
      renderDrawerGrid(c);
      void ensureCatalog(c.api).then(() => {
        if (activeContext === c && drawerOpen) renderDrawerGrid(c);
      }).catch(() => {});
    } else {
      c.drawer.hidden = true;
      c.composer?.classList.remove("sticker-drawer-open");
      c.toggleBtn.setAttribute("aria-expanded", "false");
    }
  }

  function mount(root, host) {
    const composer = root?.querySelector?.(".composer");
    const form = composer?.querySelector?.("form");
    const tools = form?.querySelector?.(".composer-tools");
    if (!composer || !form || !tools) return;

    if (form.dataset.stickerMounted === "true" && activeContext?.form === form) {
      activeContext.cid = host.cid;
      return;
    }

    const c = {
      ...host,
      root,
      composer,
      form,
      tools,
      toggleBtn: null,
      drawer: null,
    };
    activeContext = c;
    form.dataset.stickerMounted = "true";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "sticker-toggle";
    toggleBtn.innerHTML = STICKER_ICON;
    toggleBtn.setAttribute("aria-label", "表情包");
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.setAttribute("aria-controls", "yanlan-sticker-drawer");
    toggleBtn.title = "表情包";

    const micBtn = tools.querySelector(".voice-mic");
    if (micBtn) {
      tools.insertBefore(toggleBtn, micBtn);
      micBtn.addEventListener("click", () => {
        if (drawerOpen) setDrawerOpen(c, false);
      });
    } else {
      tools.append(toggleBtn);
    }

    const drawer = document.createElement("section");
    drawer.id = "yanlan-sticker-drawer";
    drawer.className = "sticker-drawer";
    drawer.setAttribute("aria-label", "表情包抽屉");
    drawer.hidden = true;

    const grid = document.createElement("div");
    grid.className = "sticker-grid";
    drawer.append(grid);

    const noteEl = composer.querySelector(".composer-note");
    if (noteEl) {
      composer.insertBefore(drawer, noteEl);
    } else {
      composer.append(drawer);
    }

    c.toggleBtn = toggleBtn;
    c.drawer = drawer;
    drawerOpen = false;

    toggleBtn.addEventListener("click", () => {
      setDrawerOpen(c, !drawerOpen);
    });

    const textarea = form.querySelector('textarea[name="message"]');
    if (textarea && !textarea.dataset.stickerInputBound) {
      textarea.dataset.stickerInputBound = "true";
      getDraftState(c.cid, textarea.value || "");
      textarea.addEventListener("input", () => {
        reconcileDraftText(c.cid, textarea.value || "");
      });
    }

    if (host.live?.isAuthenticated?.()) {
      void ensureCatalog(host.api).catch(() => {});
    }
  }

  function createStickerFigure(seg) {
    const figure = document.createElement("figure");
    figure.className = "message-sticker-segment";
    figure.dataset.segmentKind = "sticker";
    figure.dataset.stickerId = seg.sticker_id || "";
    const label = seg.name ? `表情：${seg.name}` : "表情";

    const renderFallback = () => {
      figure.classList.add("is-fallback");
      const badge = document.createElement("span");
      badge.className = "message-sticker-fallback";
      badge.textContent = seg.raw_token || `（）${seg.name || "表情"}（）`;
      badge.title = "该表情原图已不可用";
      figure.replaceChildren(badge);
    };

    if (seg.available === false || !seg.content_url) {
      renderFallback();
      return figure;
    }

    const img = document.createElement("img");
    img.className = "message-sticker-image";
    img.src = seg.content_url;
    img.alt = label;
    img.decoding = "async";
    img.addEventListener("error", renderFallback, { once: true });
    figure.append(img);
    return figure;
  }

  function renderMessageBody(body, m, streaming, renderChatText) {
    if (!body || !m) return false;
    const segments = Array.isArray(m.stickerSegments) ? m.stickerSegments : null;
    const hasSticker = Boolean(segments && segments.some((s) => s && s.kind === "sticker"));
    if (!hasSticker || streaming) {
      if (body.classList.contains("has-sticker-segments")) {
        body.classList.remove("has-sticker-segments");
        delete body.dataset.stickerRenderSig;
        global.YanlanPaperStream?.reset?.(body);
        body.replaceChildren();
      }
      return false;
    }

    const sig = JSON.stringify({
      role: m.role,
      text: m.text,
      segments: segments.map((s) =>
        s.kind === "text"
          ? { k: "t", t: s.text }
          : { k: "s", id: s.sticker_id, u: s.content_url, a: s.available, r: s.raw_token },
      ),
    });

    body.classList.add("has-sticker-segments");
    if (body.dataset.stickerRenderSig === sig && body.childElementCount > 0) {
      return true;
    }
    body.dataset.stickerRenderSig = sig;
    global.YanlanPaperStream?.reset?.(body);
    body.replaceChildren();

    const isUser = m.role === "user";
    for (const seg of segments) {
      if (!seg) continue;
      if (seg.kind === "text") {
        if (!String(seg.text || "").trim()) continue;
        const textSeg = document.createElement("div");
        textSeg.className = isUser ? "user-bubble-segment" : "assistant-text-segment";
        textSeg.dataset.segmentKind = "text";
        // Append to body BEFORE renderChatText so textSeg.closest('.message.assistant') is connected for YanlanHtmlArtifact!
        body.append(textSeg);
        renderChatText(textSeg, seg.text, false, undefined, m.id);
      } else if (seg.kind === "sticker") {
        body.append(createStickerFigure(seg));
      }
    }

    return true;
  }

  function closeTop() {
    if (drawerOpen && activeContext) {
      setDrawerOpen(activeContext, false);
      return true;
    }
    return false;
  }

  function leave() {
    if (activeContext && drawerOpen) {
      setDrawerOpen(activeContext, false);
    }
    activeContext = null;
    drawerOpen = false;
  }

  function clear() {
    sessionGeneration += 1;
    leave();
    catalog = [];
    catalogLoaded = false;
    catalogPromise = null;
    draftStates.clear();
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drawerOpen && activeContext) {
      if (activeContext.drawer?.querySelector(".sticker-name-input")) return;
      e.preventDefault();
      setDrawerOpen(activeContext, false);
    }
  });

  global.YanlanStickers = Object.freeze({
    mount,
    leave,
    clear,
    closeTop,
    consumeDraftBindings,
    buildOptimisticSegments,
    renderMessageBody,
    ensureCatalog,
  });
})(window);
