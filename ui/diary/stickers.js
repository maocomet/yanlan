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

  const STICKER_OPEN_PREFIX = "<表情：";
  const STICKER_OPEN_ASCII_PREFIX = "<表情:";
  const STICKER_CLOSE = ">";
  const MAX_STICKER_NAME_CHARS = 40;
  const MAX_STICKERS_PER_MESSAGE = 24;

  function normalizeLineEndings(raw) {
    return String(raw ?? "").replace(/\r\n?/g, "\n");
  }

  function formatStickerToken(name) {
    return `${STICKER_OPEN_PREFIX}${name}${STICKER_CLOSE}`;
  }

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
      st = { lastText: normalizeLineEndings(currentText), entries: [] };
      draftStates.set(cid, st);
    }
    return st;
  }

  function reconcileDraftText(cid, newText) {
    const text = normalizeLineEndings(newText);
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
    const normalized = normalizeLineEndings(fullTextAfterInsert);
    const st = getDraftState(cid, normalized);
    st.entries.push(entry);
    st.lastText = normalized;
  }

  function isEscapedAt(source, index) {
    let slashes = 0;
    for (let i = index - 1; i >= 0 && source[i] === "\\"; i -= 1) {
      slashes += 1;
    }
    return slashes % 2 === 1;
  }

  function findUnescapedMarker(source, marker, from, maxEnd = source.length) {
    let at = from;
    while ((at = source.indexOf(marker, at)) >= 0 && at < maxEnd) {
      if (!isEscapedAt(source, at)) return at;
      at += marker.length;
    }
    return -1;
  }

  function scanClientStickerTokens(content) {
    const source = normalizeLineEndings(content);
    if (!source.includes(STICKER_OPEN_PREFIX) && !source.includes(STICKER_OPEN_ASCII_PREFIX)) {
      return [];
    }

    const tokens = [];
    const len = source.length;
    let i = 0;
    let lineStart = true;
    let fenceChar = "";
    let fenceLen = 0;

    while (i < len) {
      if (lineStart) {
        const lineEnd = source.indexOf("\n", i);
        const line = lineEnd >= 0 ? source.slice(i, lineEnd) : source.slice(i);
        const stripped = line.replace(/^(?:[ \t]*>[ \t]?)* {0,3}/, "");
        const fenceMatch = /^(`{3,}|~{3,})/.exec(stripped);
        if (fenceMatch) {
          const marker = fenceMatch[1];
          const ch = marker[0];
          if (!fenceChar) {
            fenceChar = ch;
            fenceLen = marker.length;
          } else if (
            ch === fenceChar &&
            marker.length >= fenceLen &&
            /^[ \t\r]*$/.test(stripped.slice(marker.length))
          ) {
            fenceChar = "";
            fenceLen = 0;
          }
          i = lineEnd >= 0 ? lineEnd + 1 : len;
          lineStart = true;
          continue;
        }
        lineStart = false;
      }

      if (fenceChar) {
        const nextNl = source.indexOf("\n", i);
        if (nextNl < 0) break;
        i = nextNl + 1;
        lineStart = true;
        continue;
      }

      const ch = source[i];
      if (ch === "\n") {
        i += 1;
        lineStart = true;
        continue;
      }

      if (source.startsWith("<!--", i)) {
        const closeComment = source.indexOf("-->", i + 4);
        i = closeComment >= 0 ? closeComment + 3 : len;
        continue;
      }

      if (ch === "<") {
        const blockOpen = /^<(pre|code|script|style)\b[^>]*>/i.exec(source.slice(i));
        if (blockOpen) {
          const tagName = blockOpen[1].toLowerCase();
          const closeRe = new RegExp(`<\\/${tagName}\\s*>`, "i");
          const rest = source.slice(i + blockOpen[0].length);
          const closeMatch = closeRe.exec(rest);
          if (closeMatch) {
            i += blockOpen[0].length + closeMatch.index + closeMatch[0].length;
          } else {
            break;
          }
          continue;
        }
        const genericTag = /^<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^>"']*|"[^"]*"|'[^']*')*>/i.exec(
          source.slice(i),
        );
        if (genericTag) {
          i += genericTag[0].length;
          continue;
        }
      }

      if (ch === "`" && !isEscapedAt(source, i)) {
        let tickCount = 1;
        while (source[i + tickCount] === "`") tickCount += 1;
        const tickMarker = "`".repeat(tickCount);
        let searchFrom = i + tickCount;
        let foundClose = -1;
        while (searchFrom < len) {
          const idx = source.indexOf(tickMarker, searchFrom);
          if (idx < 0) break;
          const prevIsTick = source[idx - 1] === "`";
          const nextIsTick = source[idx + tickCount] === "`";
          if (!prevIsTick && !nextIsTick) {
            foundClose = idx;
            break;
          }
          searchFrom = idx + 1;
        }
        i = foundClose >= 0 ? foundClose + tickCount : i + tickCount;
        continue;
      }

      if (!isEscapedAt(source, i)) {
        if (source.startsWith("$$", i)) {
          const closeMath = findUnescapedMarker(source, "$$", i + 2);
          if (closeMath >= 0) {
            i = closeMath + 2;
            continue;
          }
        } else if (source.startsWith("\\[", i)) {
          const closeMath = findUnescapedMarker(source, "\\]", i + 2);
          if (closeMath >= 0) {
            i = closeMath + 2;
            continue;
          }
        } else if (source.startsWith("\\(", i)) {
          const closeMath = findUnescapedMarker(source, "\\)", i + 2);
          if (closeMath >= 0) {
            i = closeMath + 2;
            continue;
          }
        } else if (ch === "$") {
          const lineEnd = source.indexOf("\n", i + 1);
          const bound = lineEnd >= 0 ? lineEnd : len;
          const closeMath = findUnescapedMarker(source, "$", i + 1, bound);
          if (closeMath > i + 1) {
            i = closeMath + 1;
            continue;
          }
        }
      }

      const matchedPrefix = source.startsWith(STICKER_OPEN_PREFIX, i)
        ? STICKER_OPEN_PREFIX
        : source.startsWith(STICKER_OPEN_ASCII_PREFIX, i)
          ? STICKER_OPEN_ASCII_PREFIX
          : null;
      if (matchedPrefix) {
        const contentStart = i + matchedPrefix.length;
        const lineEnd = source.indexOf("\n", contentStart);
        const searchBound = lineEnd >= 0 ? lineEnd : len;
        const closeAt = source.indexOf(STICKER_CLOSE, contentStart);

        if (isEscapedAt(source, i)) {
          if (closeAt >= 0 && closeAt < searchBound && closeAt - contentStart <= MAX_STICKER_NAME_CHARS) {
            i = closeAt + STICKER_CLOSE.length;
          } else {
            i += matchedPrefix.length;
          }
          continue;
        }

        if (closeAt >= 0 && closeAt < searchBound) {
          const rawName = source.slice(contentStart, closeAt);
          const inner = rawName.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
          const codePoints = Array.from(inner);
          if (
            codePoints.length >= 1 &&
            codePoints.length <= MAX_STICKER_NAME_CHARS &&
            !rawName.includes("\r") &&
            !rawName.includes("`") &&
            !rawName.includes("<") &&
            !rawName.includes(">")
          ) {
            const key = normalizeTokenKey(inner);
            if (key && tokens.length < MAX_STICKERS_PER_MESSAGE) {
              tokens.push({
                raw: source.slice(i, closeAt + STICKER_CLOSE.length),
                name: inner,
                normalizedKey: key,
                occurrenceIndex: tokens.length,
                start: i,
                end: closeAt + STICKER_CLOSE.length,
              });
            }
            i = closeAt + STICKER_CLOSE.length;
            continue;
          }
          if (!inner) {
            i = closeAt + STICKER_CLOSE.length;
            continue;
          }
          const nestedOpen = rawName.indexOf("<");
          i = nestedOpen >= 0 ? contentStart + nestedOpen : closeAt + STICKER_CLOSE.length;
          continue;
        }
        i += matchedPrefix.length;
        continue;
      }

      i += 1;
    }

    return tokens;
  }

  function consumeDraftBindings(cid, content) {
    const text = normalizeLineEndings(content);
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
    const text = normalizeLineEndings(content);
    const tokens = scanClientStickerTokens(text);
    if (!tokens.length) return undefined;

    const bindingMap = new Map();
    for (const b of bindings || []) {
      bindingMap.set(Number(b.occurrence_index), b.sticker_id);
    }

    const matched = [];
    for (const tok of tokens) {
      const boundId = bindingMap.get(tok.occurrenceIndex);
      let sticker = boundId ? catalog.find((s) => s.id === boundId) : null;
      if (!sticker) {
        sticker = catalog.find((s) => normalizeTokenKey(s.name) === tok.normalizedKey) || null;
      }
      if (sticker) matched.push({ tok, sticker });
    }
    if (!matched.length) return undefined;

    const rawPieces = [];
    let cursor = 0;
    for (let idx = 0; idx < matched.length; idx += 1) {
      const { tok, sticker } = matched[idx];
      if (tok.start > cursor) {
        rawPieces.push({
          kind: "text",
          text: text.slice(cursor, tok.start),
          afterSticker: idx > 0,
          beforeSticker: true,
        });
      }
      rawPieces.push({ kind: "sticker", tok, sticker });
      cursor = tok.end;
    }
    if (cursor < text.length) {
      rawPieces.push({
        kind: "text",
        text: text.slice(cursor),
        afterSticker: true,
        beforeSticker: false,
      });
    }

    // Mirror backend buildMessageStickerSegments: strip at most one adjacent newline at sticker
    // boundaries since sticker segments render on their own standalone row, while preserving
    // user-entered internal newlines and explicit extra blank lines.
    const segments = [];
    for (const piece of rawPieces) {
      if (piece.kind === "sticker") {
        const { tok, sticker } = piece;
        segments.push({
          index: segments.length,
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
      } else {
        let segText = piece.text;
        if (piece.afterSticker) segText = segText.replace(/^\r?\n/, "");
        if (piece.beforeSticker) segText = segText.replace(/\r?\n$/, "");
        if (!segText.trim()) continue;
        segments.push({
          index: segments.length,
          kind: "text",
          text: segText,
        });
      }
    }

    return segments.some((s) => s.kind === "sticker") ? segments : undefined;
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
    const token = formatStickerToken(innerName);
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
      pickBtn.title = sticker.name ? `点击插入${formatStickerToken(sticker.name)}` : "点击插入此表情（建议在下方点击命名）";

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
        .replace(/[\r\n<>`]/g, "")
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
      badge.textContent = seg.raw_token || formatStickerToken(seg.name || "表情");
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

  // Both segment lists describe the same finalized message. Use the persisted
  // matches, including their surrounding text, so literal examples stay literal.
  function stickersByVoiceSegment(message, voices) {
    const pieces = message.stickerSegments;
    const raw = message.text;
    if (!pieces?.some(piece => piece.kind === "sticker") ||
        voices.map(voice => voice.text).join("") !== raw) return null;

    const matches = [];
    let cursor = 0;
    for (const piece of pieces) {
      const value = piece.kind === "sticker" ? piece.raw_token : piece.text;
      if (!value) continue;
      const start = raw.indexOf(value, cursor);
      // The server omits only whitespace between its sticker segments.
      if (start < 0 || raw.slice(cursor, start).trim()) return null;
      cursor = start + value.length;
      if (piece.kind === "sticker") matches.push({ start, end: cursor, piece });
    }

    const groups = new Map();
    let offset = 0;
    for (const voice of voices) {
      const end = offset + voice.text.length;
      const parts = [];
      let from = offset;
      for (const match of matches) {
        if (match.start < offset || match.end > end) continue;
        if (from < match.start) parts.push({ kind: "text", text: raw.slice(from, match.start) });
        parts.push(match.piece);
        from = match.end;
      }
      if (parts.length) {
        if (from < end) parts.push({ kind: "text", text: raw.slice(from, end) });
        groups.set(voice.index, parts);
      }
      offset = end;
    }
    return groups;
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
        const segText = normalizeLineEndings(seg.text);
        if (!segText.trim()) continue;
        const textSeg = document.createElement("div");
        textSeg.className = isUser ? "user-bubble-segment" : "assistant-text-segment";
        textSeg.dataset.segmentKind = "text";
        // Append to body BEFORE renderChatText so textSeg.closest('.message.assistant') is connected for YanlanHtmlArtifact!
        body.append(textSeg);
        if (isUser) {
          // User messages always render as literal plain text with white-space: pre-wrap
          // (never markdown-it, which appends <p>...\n and <br>\n causing doubled/trailing line breaks).
          textSeg.textContent = segText;
        } else if (typeof renderChatText === "function") {
          renderChatText(textSeg, segText, false, undefined, m.id);
        } else {
          textSeg.textContent = segText;
        }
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
    stickersByVoiceSegment,
    ensureCatalog,
  });
})(window);
