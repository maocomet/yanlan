/* Stable, sanitized Markdown reconciliation. No transport or persistence ownership. */
(() => {
  "use strict";
  const sources = new WeakMap();
  const reduced = () =>
    document.documentElement.dataset.reduced === "true" ||
    matchMedia("(prefers-reduced-motion: reduce)").matches;
  function fade(node) {
    if (reduced() || !node.parentElement) return;
    if (node.nodeType === Node.TEXT_NODE && node.data.trim()) {
      const span = document.createElement("span");
      span.className = "ink-arrival";
      node.replaceWith(span);
      span.append(node);
      const animation = span.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 200,
        easing: "ease-out",
      });
      animation.finished
        .then(() => span.replaceWith(...span.childNodes))
        .catch(() => {});
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      node.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 200,
        easing: "ease-out",
      });
    }
  }
  function reconcile(target, source, animate) {
    // Finished ink spans are unwrapped before the next comparison. Never replay old ink.
    target
      .querySelectorAll?.(".ink-arrival")
      .forEach((n) => n.replaceWith(...n.childNodes));
    target.normalize();
    const old = [...target.childNodes],
      next = [...source.childNodes];
    for (let i = 0; i < next.length; i++) {
      const a = old[i],
        b = next[i];
      if (!a) {
        const n = b.cloneNode(true);
        target.append(n);
        if (animate) fade(n);
        continue;
      }
      if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) {
        const n = b.cloneNode(true);
        a.replaceWith(n);
        if (animate) fade(n);
        continue;
      }
      if (a.nodeType === Node.TEXT_NODE) {
        if (a.data === b.data) continue;
        if (b.data.startsWith(a.data)) {
          const tail = document.createTextNode(b.data.slice(a.data.length));
          a.after(tail);
          if (animate) fade(tail);
          target.normalize();
        } else a.data = b.data;
      } else if (a.nodeType === Node.ELEMENT_NODE && !a.isEqualNode(b)) {
        // Math renderer output is an atomic unit; its internals aren't streamed characters.
        if (a.matches(".katex,.katex-display")) {
          a.replaceWith(b.cloneNode(true));
          continue;
        }
        // Preserve mounted HTML Artifact cards across streaming/re-renders; the artifact module updates them in place.
        if (a.hasAttribute("data-html-artifact")) {
          if (b.matches('.code-block[data-code-lang="html"]')) {
            continue;
          }
          a.replaceWith(b.cloneNode(true));
          continue;
        }
        for (const attr of [...a.attributes])
          if (!b.hasAttribute(attr.name)) a.removeAttribute(attr.name);
        for (const attr of [...b.attributes])
          if (a.getAttribute(attr.name) !== attr.value)
            a.setAttribute(attr.name, attr.value);
        reconcile(a, b, animate);
      }
    }
    for (let i = next.length; i < old.length; i++) old[i].remove();
  }
  function render(element, raw, animate = false, options = {}) {
    if (!element) return;
    const source = String(raw || "");
    const streaming = Boolean(options?.streaming ?? animate);
    const allowArtifact = Boolean(options?.allowHtmlArtifact);
    const cacheKey =
      (options?.skipMath ? "1:" : "0:") +
      (streaming ? "s:" : "f:") +
      (allowArtifact ? "a:" : "n:") +
      source;
    if (sources.get(element) === cacheKey) return;
    const draft = document.createElement("div");
    if (window.YanlanRichText) window.YanlanRichText.renderInto(draft, source, options);
    else draft.textContent = source;
    const fences = window.YanlanRichText?.getHtmlFences?.(draft) || [];
    reconcile(element, draft, animate);
    if (allowArtifact && window.YanlanHtmlArtifact?.enhance) {
      window.YanlanHtmlArtifact.enhance(element, draft, fences, {
        streaming,
        messageId: options?.messageId || "",
      });
    }
    sources.set(element, cacheKey);
  }
  window.YanlanPaperStream = Object.freeze({ render, reset(element) { sources.delete(element); } });
})();
