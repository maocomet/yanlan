/* Independent HTML Artifact V1.1 renderer: isolated interactive JS sandbox preview, compact header, highlighted source, exact copy & UTF-8 download. */
(function initYanlanHtmlArtifact(global) {
  "use strict";

  const MAX_PREVIEW_BYTES = 256 * 1024;
  const MAX_MODE_ENTRIES = 200;
  const PREVIEW_CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

  const SAFE_DATA_IMAGE_RE =
    /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;[^,]*)?,/i;
  const HTML_TAG_RE = /<!doctype\s+html|<[a-z][a-z0-9:-]*(?:[\s/>]|$)/i;
  const FULL_DOC_RE = /<!doctype\s+html|<html[\s>]|<body[\s>]/i;
  const ALLOWED_SCRIPT_TYPES = new Set([
    "",
    "text/javascript",
    "application/javascript",
    "text/ecmascript",
    "application/ecmascript",
    "module",
  ]);

  const SANDBOX_RUNTIME_GUARD = `(function initYanlanArtifactRuntimeGuard(){
  "use strict";
  var noopNull = function() { return null; };
  var noopFalse = function() { return false; };
  var noopVoid = function() {};
  for (var i = 0, keys = ["parent", "top", "opener", "frameElement"]; i < keys.length; i++) {
    try {
      Object.defineProperty(window, keys[i], {
        get: noopNull,
        set: noopVoid,
        configurable: false
      });
    } catch (_) {}
  }
  try {
    Object.defineProperty(window, "open", {
      value: noopNull,
      writable: false,
      configurable: false
    });
  } catch (_) {
    window.open = noopNull;
  }
  try {
    Object.defineProperty(window, "postMessage", {
      value: noopVoid,
      writable: false,
      configurable: false
    });
  } catch (_) {}
  try {
    if (window.navigator && "sendBeacon" in window.navigator) {
      Object.defineProperty(window.navigator, "sendBeacon", {
        value: noopFalse,
        writable: false,
        configurable: false
      });
    }
  } catch (_) {}

  var rawSetTimeout = window.setTimeout ? window.setTimeout.bind(window) : null;
  var rawClearTimeout = window.clearTimeout ? window.clearTimeout.bind(window) : null;
  var rawSetInterval = window.setInterval ? window.setInterval.bind(window) : null;
  var rawClearInterval = window.clearInterval ? window.clearInterval.bind(window) : null;
  var rawRAF = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  var rawCAF = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;

  var MAX_ACTIVE_TIMERS = 128;
  var MAX_TOTAL_TICKS = 50000;
  var MIN_INTERVAL_MS = 16;
  var activeTimeouts = new Set();
  var activeIntervals = new Set();
  var activeRafs = new Set();
  var totalTicks = 0;

  function activeCount() {
    return activeTimeouts.size + activeIntervals.size + activeRafs.size;
  }

  if (rawSetTimeout && rawClearTimeout) {
    window.setTimeout = function(fn, delay) {
      if (typeof fn !== "function") return 0;
      if (activeCount() >= MAX_ACTIVE_TIMERS || totalTicks >= MAX_TOTAL_TICKS) return 0;
      var args = Array.prototype.slice.call(arguments, 2);
      var ms = Math.max(0, Number(delay) || 0);
      var id = rawSetTimeout(function() {
        activeTimeouts.delete(id);
        if (totalTicks >= MAX_TOTAL_TICKS) return;
        totalTicks += 1;
        fn.apply(window, args);
      }, ms);
      activeTimeouts.add(id);
      return id;
    };
    window.clearTimeout = function(id) {
      activeTimeouts.delete(id);
      return rawClearTimeout(id);
    };
  }

  if (rawSetInterval && rawClearInterval) {
    window.setInterval = function(fn, delay) {
      if (typeof fn !== "function") return 0;
      if (activeCount() >= MAX_ACTIVE_TIMERS || totalTicks >= MAX_TOTAL_TICKS) return 0;
      var args = Array.prototype.slice.call(arguments, 2);
      var ms = Math.max(MIN_INTERVAL_MS, Number(delay) || MIN_INTERVAL_MS);
      var id = rawSetInterval(function() {
        if (totalTicks >= MAX_TOTAL_TICKS) {
          activeIntervals.delete(id);
          rawClearInterval(id);
          return;
        }
        totalTicks += 1;
        fn.apply(window, args);
      }, ms);
      activeIntervals.add(id);
      return id;
    };
    window.clearInterval = function(id) {
      activeIntervals.delete(id);
      return rawClearInterval(id);
    };
  }

  if (rawRAF && rawCAF) {
    window.requestAnimationFrame = function(fn) {
      if (typeof fn !== "function") return 0;
      if (activeCount() >= MAX_ACTIVE_TIMERS || totalTicks >= MAX_TOTAL_TICKS) return 0;
      var id = rawRAF(function(ts) {
        activeRafs.delete(id);
        if (totalTicks >= MAX_TOTAL_TICKS) return;
        totalTicks += 1;
        fn(ts);
      });
      activeRafs.add(id);
      return id;
    };
    window.cancelAnimationFrame = function(id) {
      activeRafs.delete(id);
      return rawCAF(id);
    };
  }

  window.addEventListener("submit", function(e) {
    e.preventDefault();
  }, true);

  window.addEventListener("click", function(e) {
    var target = e.target && e.target.closest ? e.target.closest("[data-yanlan-blocked-href]") : null;
    if (target) {
      e.preventDefault();
    }
  }, true);
})();`;

  const modeMemory = new Map();
  const cardState = new WeakMap();

  function hashString(text) {
    let h = 2166136261;
    const str = String(text || "");
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + "-" + str.length;
  }

  function utf8ByteLength(text) {
    if (typeof TextEncoder === "function") {
      return new TextEncoder().encode(String(text || "")).length;
    }
    return String(text || "").length * 2;
  }

  function rememberMode(key, mode) {
    if (!key) return;
    if (modeMemory.has(key)) modeMemory.delete(key);
    modeMemory.set(key, mode);
    if (modeMemory.size > MAX_MODE_ENTRIES) {
      const oldest = modeMemory.keys().next().value;
      modeMemory.delete(oldest);
    }
  }

  function extractTitle(raw, info) {
    const infoMatch = String(info || "").match(/\btitle\s*=\s*(?:"([^"]{1,60})"|'([^']{1,60})')/i);
    const fromInfo = (infoMatch?.[1] || infoMatch?.[2] || "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (fromInfo) return fromInfo.slice(0, 40);

    const titleMatch = String(raw || "").match(/<title\b[^>]*>([\s\S]{1,160}?)<\/title>/i);
    if (titleMatch) {
      const cleaned = titleMatch[1]
        .replace(/<[^>]*>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim();
      if (cleaned) return cleaned.slice(0, 40);
    }
    return "HTML 作品";
  }

  function buildSafeFilename(title, index) {
    const fallback = index > 0 ? `html-artifact-${index + 1}` : "html-artifact";
    const candidate =
      title && title !== "HTML 作品"
        ? String(title)
            .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
            .replace(/\s+/g, "-")
            .replace(/^[.\-_]+|[.\-_]+$/g, "")
            .slice(0, 48)
        : "";
    const base = candidate || fallback;
    return /\.html?$/i.test(base) ? base : `${base}.html`;
  }

  function isQualifiedHtml(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return false;
    return HTML_TAG_RE.test(trimmed);
  }

  function decodeCssIdentifier(str) {
    return String(str || "").replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_, hex, ch) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(Math.min(code, 0x10ffff)) : "";
      }
      return ch || "";
    });
  }

  function sanitizeCssText(css, restrictions) {
    let text = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");

    // Strip any @import (including CSS backslash-escaped variants).
    text = text.replace(/@([a-z0-9\\_-]+)([^;{}]*;?)/gi, (full, ruleName) => {
      const decoded = decodeCssIdentifier(ruleName).toLowerCase();
      if (decoded === "import") {
        restrictions.externalResources = true;
        return "";
      }
      return full;
    });

    // Block legacy script-capable CSS constructs.
    text = text.replace(/\bexpression\s*\([^)]*\)/gi, () => {
      restrictions.externalResources = true;
      return "none";
    });
    text = text.replace(/\b(?:behavior|-moz-binding)\s*:[^;{}]+/gi, () => {
      restrictions.externalResources = true;
      return "";
    });

    // Block external url(...) references while allowing inline data:image/* and local #id references.
    text = text.replace(
      /(?:u|\\0*75|\\0*55)(?:r|\\0*72|\\0*52)(?:l|\\0*6c|\\0*4c)\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
      (full, dQuoted, sQuoted, bare) => {
        const rawUrl = String(dQuoted ?? sQuoted ?? bare ?? "").trim();
        const decodedUrl = decodeCssIdentifier(rawUrl).trim();
        if (!decodedUrl) return "none";
        if (decodedUrl.startsWith("#") && /^#[a-zA-Z0-9_-]+$/.test(decodedUrl)) {
          return full;
        }
        if (SAFE_DATA_IMAGE_RE.test(decodedUrl)) {
          return full;
        }
        restrictions.externalResources = true;
        return "none";
      },
    );

    // Block raw URL strings inside image-set(...) that omit url().
    text = text.replace(/image-set\s*\(([^)]*)\)/gi, (full, inner) => {
      if (/(?:https?:|\/\/|\/api\/)/i.test(inner)) {
        restrictions.externalResources = true;
        return "none";
      }
      return full;
    });

    return text;
  }

  function buildPreviewDocument(raw) {
    const restrictions = {
      scripts: false,
      externalResources: false,
      navigation: false,
      forms: false,
      embeds: false,
    };

    const source = String(raw || "");
    const isFullDoc = FULL_DOC_RE.test(source);
    const wrapped = isFullDoc
      ? source
      : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style data-yanlan-fragment-base="true">:root{color-scheme:light}*{box-sizing:border-box}body{margin:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;color:#393d42;background:#ffffff;line-height:1.65;overflow-wrap:anywhere}</style></head><body>${source}</body></html>`;

    const parser = new global.DOMParser();
    const doc = parser.parseFromString(wrapped, "text/html");
    if (!doc || !doc.documentElement) {
      return { ok: false, reason: "无法解析该 HTML 内容，已保持代码视图。" };
    }

    // HTML Artifact V1.1: allow inline self-contained <script>, strip external <script src="...">.
    doc.querySelectorAll("script").forEach((el) => {
      const src = (el.getAttribute("src") || "").trim();
      const xlinkHref = (el.getAttribute("xlink:href") || el.getAttribute("href") || "").trim();
      const type = (el.getAttribute("type") || "").trim().toLowerCase();
      if (src || xlinkHref) {
        restrictions.externalResources = true;
        el.remove();
        return;
      }
      if (!ALLOWED_SCRIPT_TYPES.has(type)) {
        restrictions.externalResources = true;
        el.remove();
        return;
      }
      el.removeAttribute("integrity");
      el.removeAttribute("crossorigin");
      el.removeAttribute("referrerpolicy");
    });

    doc.querySelectorAll("base").forEach((el) => {
      restrictions.navigation = true;
      el.remove();
    });

    doc.querySelectorAll("iframe, frame, frameset, object, embed, applet, portal").forEach((el) => {
      restrictions.embeds = true;
      el.remove();
    });

    doc.querySelectorAll("meta").forEach((el) => {
      const equiv = (el.getAttribute("http-equiv") || "").trim().toLowerCase();
      if (equiv === "refresh" || equiv === "location") {
        restrictions.navigation = true;
        el.remove();
      } else if (equiv === "content-security-policy" || equiv === "set-cookie") {
        el.remove();
      }
    });

    doc.querySelectorAll("link").forEach((el) => {
      const href = (el.getAttribute("href") || "").trim();
      const rel = (el.getAttribute("rel") || "").toLowerCase();
      if (
        href ||
        /\b(?:stylesheet|preload|prefetch|preconnect|dns-prefetch|modulepreload|icon|manifest|import)\b/.test(rel)
      ) {
        restrictions.externalResources = true;
        el.remove();
      }
    });

    doc.querySelectorAll("style").forEach((el) => {
      if (el.hasAttribute("data-yanlan-fragment-base")) return;
      el.textContent = sanitizeCssText(el.textContent || "", restrictions);
    });

    const allElements = doc.querySelectorAll("*");
    for (const el of allElements) {
      const tag = el.tagName.toLowerCase();
      let strippedExternalOnEl = false;
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        const value = (attr.value || "").trim();

        if (name === "srcdoc") {
          restrictions.embeds = true;
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "style") {
          const clean = sanitizeCssText(value, restrictions);
          if (clean.trim()) el.setAttribute("style", clean);
          else el.removeAttribute("style");
          continue;
        }
        if (name === "ping" || name === "manifest" || name === "codebase") {
          restrictions.externalResources = true;
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "srcset") {
          if (value) {
            restrictions.externalResources = true;
            strippedExternalOnEl = true;
            el.removeAttribute(attr.name);
          }
          continue;
        }
        if (name === "src" || name === "poster" || name === "background" || name === "data") {
          if (!value) continue;
          const allowDataImg = (tag === "img" || tag === "source") && name === "src" && SAFE_DATA_IMAGE_RE.test(value);
          if (!allowDataImg) {
            restrictions.externalResources = true;
            strippedExternalOnEl = true;
            el.removeAttribute(attr.name);
          }
          continue;
        }
        if (name === "href" || name === "xlink:href") {
          if (!value) continue;
          if (value.startsWith("#")) continue;
          if (!/^(?:javascript|vbscript):/i.test(value)) {
            restrictions.navigation = true;
          }
          el.removeAttribute(attr.name);
          if (tag === "a" || tag === "area") {
            el.setAttribute("data-yanlan-blocked-href", "true");
            el.setAttribute("aria-disabled", "true");
            el.setAttribute("title", "安全预览已禁用外部跳转");
          }
          continue;
        }
        if (name === "action" || name === "formaction") {
          restrictions.forms = true;
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "target" && (tag === "a" || tag === "area" || tag === "form")) {
          el.removeAttribute(attr.name);
        }
      }
      if (strippedExternalOnEl) {
        el.removeAttribute("onerror");
        el.removeAttribute("onload");
      }
    }

    let head = doc.head;
    if (!head) {
      head = doc.createElement("head");
      doc.documentElement.prepend(head);
    }

    const guardScript = doc.createElement("script");
    guardScript.setAttribute("data-yanlan-sandbox-guard", "true");
    guardScript.textContent = SANDBOX_RUNTIME_GUARD;

    const metaCsp = doc.createElement("meta");
    metaCsp.setAttribute("http-equiv", "Content-Security-Policy");
    metaCsp.setAttribute("content", PREVIEW_CSP);

    const metaCharset = doc.createElement("meta");
    metaCharset.setAttribute("charset", "utf-8");

    head.prepend(guardScript);
    head.prepend(metaCsp);
    head.prepend(metaCharset);

    if (restrictions.navigation) {
      const guardStyle = doc.createElement("style");
      guardStyle.setAttribute("data-yanlan-guard", "true");
      guardStyle.textContent = "[data-yanlan-blocked-href]{cursor:not-allowed;opacity:.82}";
      head.append(guardStyle);
    }

    const srcdoc = "<!doctype html>\n" + doc.documentElement.outerHTML;
    return { ok: true, srcdoc, restrictions };
  }

  function formatRestrictionNotice(restrictions) {
    if (!restrictions) return "";
    const parts = [];
    if (restrictions.externalResources) parts.push("外链资源");
    if (restrictions.navigation) parts.push("外部跳转");
    if (restrictions.embeds) parts.push("嵌套框架");
    if (restrictions.forms) parts.push("外部表单提交");
    if (!parts.length) return "";
    return `安全预览已拦截${parts.join("、")}，代码与下载保留完整原文件`;
  }

  function notify(text) {
    if (global.YanlanStatus?.notice) {
      global.YanlanStatus.notice(text);
      return;
    }
    if (global.showToast) {
      global.showToast(text);
      return;
    }
    const el = document.getElementById("notice");
    if (!el) return;
    el.textContent = text;
    el.classList.add("visible");
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => el.classList.remove("visible"), 2400);
  }

  async function copyRawHtml(raw, btn) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(raw);
      } else {
        const ta = document.createElement("textarea");
        ta.value = raw;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.append(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (!ok) throw new Error("copy_failed");
      }
      if (btn) {
        const prev = btn.dataset.label || "复制";
        btn.textContent = "已复制";
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
          if (btn.isConnected) btn.textContent = prev;
        }, 1400);
      }
    } catch {
      notify("复制失败，请切换到「代码」视图长按选择。");
    }
  }

  function downloadRawHtml(raw, filename, btn) {
    if (global.YanlanNative) {
      void global.YanlanNative.saveHtml(raw, filename).catch(() => notify("未保存 HTML 文件，可再次点下载。"));
      return;
    }
    try {
      const blob = new Blob([raw], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.rel = "noopener";
      a.style.display = "none";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      if (btn) {
        const prev = btn.dataset.label || "下载";
        btn.textContent = "已下载";
        clearTimeout(btn._dlTimer);
        btn._dlTimer = setTimeout(() => {
          if (btn.isConnected) btn.textContent = prev;
        }, 1400);
      }
    } catch {
      notify("下载失败，请先点击「复制」保存完整 HTML 源码。");
    }
  }

  const PAGE_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h8.5L19 8v12.5H6zM14 3.5V8h5M9.5 12.5l-2 2 2 2M14.5 12.5l2 2-2 2M12.6 11.5l-1.2 6"/></svg>';

  function createCardShell(codeBlock) {
    const existingPre = codeBlock.querySelector("pre");
    codeBlock.classList.add("html-artifact");
    codeBlock.dataset.htmlArtifact = "true";
    codeBlock.setAttribute("role", "region");
    codeBlock.replaceChildren();

    const head = document.createElement("div");
    head.className = "html-artifact-head";

    const titleWrap = document.createElement("div");
    titleWrap.className = "html-artifact-title";
    titleWrap.innerHTML = PAGE_ICON;
    const titleSpan = document.createElement("span");
    titleSpan.className = "html-artifact-name";
    titleSpan.textContent = "HTML 作品";
    titleWrap.append(titleSpan);

    const actions = document.createElement("div");
    actions.className = "html-artifact-actions";

    const switcher = document.createElement("div");
    switcher.className = "html-artifact-switch";
    switcher.setAttribute("role", "group");
    switcher.setAttribute("aria-label", "视图切换");

    const previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "html-artifact-tab";
    previewBtn.dataset.artifactMode = "preview";
    previewBtn.textContent = "预览";

    const codeBtn = document.createElement("button");
    codeBtn.type = "button";
    codeBtn.className = "html-artifact-tab";
    codeBtn.dataset.artifactMode = "code";
    codeBtn.textContent = "代码";

    switcher.append(previewBtn, codeBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "html-artifact-btn";
    copyBtn.dataset.artifactCopy = "true";
    copyBtn.dataset.label = "复制";
    copyBtn.textContent = "复制";
    copyBtn.setAttribute("aria-label", "复制完整 HTML 代码");

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "html-artifact-btn";
    downloadBtn.dataset.artifactDownload = "true";
    downloadBtn.dataset.label = "下载";
    downloadBtn.textContent = "下载";
    downloadBtn.setAttribute("aria-label", "下载 HTML 文件");

    actions.append(switcher, copyBtn, downloadBtn);
    head.append(titleWrap, actions);

    const previewPane = document.createElement("div");
    previewPane.className = "html-artifact-preview";
    previewPane.hidden = true;

    const codePane = document.createElement("div");
    codePane.className = "html-artifact-code";
    if (existingPre) codePane.append(existingPre);

    const note = document.createElement("p");
    note.className = "html-artifact-note";
    note.setAttribute("role", "status");
    note.hidden = true;

    codeBlock.append(head, previewPane, codePane, note);

    const meta = {
      raw: "",
      title: "HTML 作品",
      filename: "html-artifact.html",
      stateKey: "",
      mode: "code",
      canPreview: false,
      srcdoc: "",
      srcdocBuiltFor: "",
      mountedFor: "",
      restrictionNote: "",
      fallbackNote: "",
      els: {
        titleSpan,
        previewBtn,
        codeBtn,
        copyBtn,
        downloadBtn,
        previewPane,
        codePane,
        note,
      },
    };
    cardState.set(codeBlock, meta);

    previewBtn.addEventListener("click", () => {
      if (!meta.canPreview) return;
      applyMode(codeBlock, meta, "preview", true);
    });
    codeBtn.addEventListener("click", () => {
      applyMode(codeBlock, meta, "code", true);
    });
    copyBtn.addEventListener("click", () => {
      void copyRawHtml(meta.raw, copyBtn);
    });
    downloadBtn.addEventListener("click", () => {
      downloadRawHtml(meta.raw, meta.filename, downloadBtn);
    });

    return meta;
  }

  function ensurePreviewIframe(card, meta) {
    if (meta.srcdocBuiltFor !== meta.raw) {
      const built = buildPreviewDocument(meta.raw);
      if (!built.ok) {
        meta.canPreview = false;
        meta.fallbackNote = built.reason || "预览不可用，已切换为安全代码视图。";
        meta.els.previewPane.replaceChildren();
        meta.mountedFor = "";
        return false;
      }
      meta.srcdoc = built.srcdoc;
      meta.srcdocBuiltFor = meta.raw;
      meta.restrictionNote = formatRestrictionNotice(built.restrictions);
    }

    let iframe = meta.els.previewPane.querySelector("iframe.html-artifact-frame");
    if (iframe && meta.mountedFor === meta.raw) {
      iframe.setAttribute("title", `HTML 作品预览：${meta.title}`);
      return true;
    }

    iframe = document.createElement("iframe");
    iframe.className = "html-artifact-frame";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("title", `HTML 作品预览：${meta.title}`);
    iframe.dataset.previewDoc = meta.srcdoc;
    const htmlToMount = meta.srcdoc;
    meta.mountedFor = meta.raw;

    const useHttpSandbox =
      typeof global.location?.protocol === "string" &&
      (global.location.protocol === "http:" || global.location.protocol === "https:");

    if (useHttpSandbox) {
      iframe.addEventListener(
        "load",
        () => {
          try {
            iframe.contentWindow?.postMessage(
              { type: "yanlan-artifact-mount", html: htmlToMount },
              "*",
            );
          } catch {}
        },
        { once: true },
      );
      iframe.setAttribute("src", "/html-artifact-sandbox");
    } else {
      iframe.setAttribute("srcdoc", htmlToMount);
    }

    meta.els.previewPane.replaceChildren(iframe);
    return true;
  }

  function updateNote(meta) {
    const text = meta.fallbackNote || (meta.mode === "preview" ? meta.restrictionNote : "");
    meta.els.note.textContent = text;
    meta.els.note.hidden = !text;
  }

  function applyMode(card, meta, nextMode, userInitiated) {
    let targetMode = nextMode === "preview" && meta.canPreview ? "preview" : "code";
    if (targetMode === "preview") {
      const mounted = ensurePreviewIframe(card, meta);
      if (!mounted) targetMode = "code";
    }
    meta.mode = targetMode;
    card.dataset.artifactMode = targetMode;
    meta.els.previewPane.hidden = targetMode !== "preview";
    meta.els.codePane.hidden = targetMode === "preview";
    meta.els.previewBtn.disabled = !meta.canPreview;
    meta.els.previewBtn.setAttribute("aria-pressed", String(targetMode === "preview"));
    meta.els.codeBtn.setAttribute("aria-pressed", String(targetMode === "code"));
    if (userInitiated && meta.stateKey) {
      rememberMode(meta.stateKey, targetMode);
    }
    updateNote(meta);
  }

  function enhance(root, draft, fences, options = {}) {
    if (!root) return;
    const blocks = [...root.querySelectorAll('.code-block[data-code-lang="html"]')];
    if (!blocks.length) return;
    const draftBlocks = draft ? [...draft.querySelectorAll('.code-block[data-code-lang="html"]')] : [];
    const streaming = Boolean(options.streaming);
    const messageId = String(options.messageId || root.closest?.("article[data-message]")?.dataset?.message || "");

    blocks.forEach((block, index) => {
      const fence = Array.isArray(fences) ? fences[index] : null;
      const draftBlock = draftBlocks[index] || null;
      const raw = typeof fence?.raw === "string"
        ? fence.raw
        : draftBlock?.querySelector("code")?.textContent ?? block.querySelector("code")?.textContent ?? "";
      const closed = Boolean(fence?.closed);
      const qualified = isQualifiedHtml(raw);

      // Keep plain non-HTML text inside ```html fence as a normal code block when completed.
      if (!streaming && closed && !qualified && !block.hasAttribute("data-html-artifact")) {
        return;
      }

      const rawHash = hashString(raw);
      const byteLength = utf8ByteLength(raw);
      const tooLarge = byteLength > MAX_PREVIEW_BYTES;
      const canPreview = !streaming && closed && qualified && !tooLarge;
      const nextSig = `${rawHash}|${canPreview ? 1 : 0}|${streaming ? 1 : 0}|${closed ? 1 : 0}`;

      let meta = cardState.get(block);
      if (!meta) {
        meta = createCardShell(block);
      }

      if (block.dataset.artifactSig === nextSig) {
        return;
      }
      block.dataset.artifactSig = nextSig;

      // Refresh highlighted <pre> from DOMPurify-sanitized draft without touching raw source.
      const draftPre = draftBlock?.querySelector("pre");
      if (draftPre) {
        meta.els.codePane.replaceChildren(draftPre.cloneNode(true));
      }

      const title = extractTitle(raw, fence?.info);
      const filename = buildSafeFilename(title, index);
      const stateKey = `${messageId || "msg"}:${index}:${rawHash}`;

      meta.raw = raw;
      meta.title = title;
      meta.filename = filename;
      meta.stateKey = stateKey;
      meta.canPreview = canPreview;

      block.setAttribute("aria-label", `HTML 作品：${title}`);
      meta.els.titleSpan.textContent = title;
      meta.els.titleSpan.title = title;
      meta.els.downloadBtn.title = `下载 ${filename}`;

      if (streaming || !closed) {
        meta.fallbackNote = "正在生成 HTML，完成后自动开启预览";
        meta.restrictionNote = "";
        meta.els.previewBtn.title = "回复完成后可预览";
        // Never mount an iframe while streaming.
        meta.els.previewPane.replaceChildren();
        meta.srcdoc = "";
        meta.srcdocBuiltFor = "";
        meta.mountedFor = "";
        applyMode(block, meta, "code", false);
        return;
      }

      if (tooLarge) {
        meta.fallbackNote = `内容较大（${Math.round(byteLength / 1024)} KiB），已保持安全代码视图；复制与下载保留完整原文件`;
        meta.restrictionNote = "";
        meta.els.previewBtn.title = "内容超过安全预览上限";
        meta.els.previewPane.replaceChildren();
        meta.srcdoc = "";
        meta.srcdocBuiltFor = "";
        meta.mountedFor = "";
        applyMode(block, meta, "code", false);
        return;
      }

      if (!qualified) {
        meta.fallbackNote = "未检测到可渲染的 HTML 标签，已保持代码视图";
        meta.restrictionNote = "";
        meta.els.previewBtn.title = "无 HTML 标签可预览";
        meta.els.previewPane.replaceChildren();
        meta.srcdoc = "";
        meta.srcdocBuiltFor = "";
        meta.mountedFor = "";
        applyMode(block, meta, "code", false);
        return;
      }

      meta.fallbackNote = "";
      meta.els.previewBtn.title = "查看真实 HTML/CSS/JS 沙箱预览";
      const remembered = modeMemory.get(stateKey);
      applyMode(block, meta, remembered || "preview", false);
    });
  }

  function clearPrivateState() {
    modeMemory.clear();
  }

  global.YanlanHtmlArtifact = Object.freeze({
    enhance,
    clearPrivateState,
    buildPreviewDocument,
    buildSafeFilename,
    extractTitle,
    isQualifiedHtml,
    MAX_PREVIEW_BYTES,
    PREVIEW_CSP,
  });
})(window);
