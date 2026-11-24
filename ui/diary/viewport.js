/* Single source of truth for effective visual viewport height, top offset, and keyboard state. */
(() => {
  "use strict";

  const TEXT_INPUT_TYPES = new Set([
    "text",
    "search",
    "url",
    "tel",
    "email",
    "password",
    "number",
  ]);

  function isEditableElement(el) {
    if (!el || typeof el.tagName !== "string") return false;
    const tag = el.tagName.toUpperCase();
    if (tag === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (tag === "INPUT") {
      const type = String(el.type || "text").toLowerCase();
      return TEXT_INPUT_TYPES.has(type) && !el.disabled && !el.readOnly;
    }
    return Boolean(el.isContentEditable);
  }

  function computeViewportMetrics(input = {}) {
    const rawInnerHeight = Number(input.innerHeight);
    const rawDocHeight = Number(input.docClientHeight);
    const layoutHeight = Math.max(
      1,
      Math.round(
        Number.isFinite(rawInnerHeight) && rawInnerHeight > 0
          ? rawInnerHeight
          : Number.isFinite(rawDocHeight) && rawDocHeight > 0
            ? rawDocHeight
            : 844,
      ),
    );
    const rawInnerWidth = Number(input.innerWidth);
    const layoutWidth = Math.max(
      1,
      Math.round(
        Number.isFinite(rawInnerWidth) && rawInnerWidth > 0 ? rawInnerWidth : 390,
      ),
    );

    const rawVV = input.visualViewport;
    const hasVV = Boolean(
      rawVV && Number.isFinite(Number(rawVV.height)) && Number(rawVV.height) > 0,
    );
    const rawScale = hasVV ? Number(rawVV.scale) : 1;
    const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
    const zoomed = Math.abs(scale - 1) >= 0.02;

    const vvHeight = hasVV ? Math.max(1, Math.round(Number(rawVV.height))) : layoutHeight;
    const vvWidth =
      hasVV && Number.isFinite(Number(rawVV.width)) && Number(rawVV.width) > 0
        ? Math.max(1, Math.round(Number(rawVV.width)))
        : layoutWidth;

    const height = hasVV && !zoomed ? vvHeight : layoutHeight;
    const width = hasVV && !zoomed ? vvWidth : layoutWidth;

    const rawOffsetTop = hasVV ? Number(rawVV.offsetTop) : 0;
    const maxOffsetTop = Math.max(0, layoutHeight - height);
    const offsetTop =
      hasVV && !zoomed && Number.isFinite(rawOffsetTop) && rawOffsetTop > 0 && maxOffsetTop > 0
        ? Math.min(Math.round(rawOffsetTop), maxOffsetTop)
        : 0;

    const rawOffsetLeft = hasVV ? Number(rawVV.offsetLeft) : 0;
    const maxOffsetLeft = Math.max(0, layoutWidth - width);
    const offsetLeft =
      hasVV && !zoomed && Number.isFinite(rawOffsetLeft) && rawOffsetLeft > 0 && maxOffsetLeft > 0
        ? Math.min(Math.round(rawOffsetLeft), maxOffsetLeft)
        : 0;

    const bottomOcclusion = Math.max(0, layoutHeight - (height + offsetTop));
    const orientation = width > height ? "landscape" : "portrait";
    const editableFocused = Boolean(input.editableFocused);

    const prevBaselines = input.baselines || {};
    const nextBaselines = {
      portrait: Number.isFinite(prevBaselines.portrait) ? prevBaselines.portrait : 0,
      landscape: Number.isFinite(prevBaselines.landscape) ? prevBaselines.landscape : 0,
    };

    if (!zoomed) {
      if (!editableFocused && bottomOcclusion <= 20) {
        nextBaselines[orientation] = Math.max(layoutHeight, height);
      } else {
        const existing = nextBaselines[orientation] || 0;
        nextBaselines[orientation] = Math.max(existing, layoutHeight, height);
      }
    } else if (!nextBaselines[orientation]) {
      nextBaselines[orientation] = Math.max(layoutHeight, height);
    }

    const baselineHeight = nextBaselines[orientation] || layoutHeight;
    const keyboardOpen =
      !zoomed &&
      (bottomOcclusion > 80 ||
        (editableFocused && baselineHeight > 0 && height < baselineHeight - 100));

    return {
      width,
      height,
      layoutWidth,
      layoutHeight,
      offsetLeft,
      offsetTop,
      bottomOcclusion,
      keyboardOpen,
      zoomed,
      orientation,
      baselineHeight,
      baselines: nextBaselines,
    };
  }

  let baselines = { portrait: 0, landscape: 0 };
  let current = computeViewportMetrics(
    typeof window !== "undefined"
      ? {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docClientHeight:
            typeof document !== "undefined"
              ? document.documentElement?.clientHeight
              : undefined,
          visualViewport: window.visualViewport,
          baselines,
          editableFocused:
            typeof document !== "undefined"
              ? isEditableElement(document.activeElement)
              : false,
        }
      : {},
  );
  baselines = current.baselines;

  const listeners = new Set();
  const settleTimers = [];
  let lastAppliedKey = "";
  let currentPage = "";

  function clearSettleTimers() {
    while (settleTimers.length) {
      clearTimeout(settleTimers.pop());
    }
  }

  function applyMetrics(next) {
    if (typeof document === "undefined" || !document.documentElement) return false;
    const root = document.documentElement;
    const key = [
      next.width,
      next.height,
      next.offsetLeft,
      next.offsetTop,
      next.bottomOcclusion,
      next.keyboardOpen ? 1 : 0,
      next.zoomed ? 1 : 0,
    ].join(":");
    const changed = key !== lastAppliedKey;
    if (changed) {
      lastAppliedKey = key;
      root.style.setProperty("--app-vh", next.height + "px");
      root.style.setProperty("--app-vtop", next.offsetTop + "px");
      root.style.setProperty("--app-kb-inset", next.bottomOcclusion + "px");
      root.dataset.keyboardOpen = String(next.keyboardOpen);
    }
    if (
      (currentPage === "chat" || root.dataset.page === "chat") &&
      !next.zoomed &&
      typeof window !== "undefined" &&
      window.scrollY !== 0
    ) {
      window.scrollTo(0, 0);
    }
    return changed;
  }

  function sync(reason = "event") {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return current;
    }
    const next = computeViewportMetrics({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docClientHeight: document.documentElement?.clientHeight,
      visualViewport: window.visualViewport,
      baselines,
      editableFocused: isEditableElement(document.activeElement),
    });
    baselines = next.baselines;
    current = next;
    const changed = applyMetrics(next);
    if (changed || reason === "route") {
      for (const cb of listeners) {
        try {
          cb(next, reason);
        } catch {
          // Listener isolation: never break viewport updates.
        }
      }
    }
    return next;
  }

  function scheduleSettle(reason = "settle") {
    if (typeof window === "undefined") return;
    clearSettleTimers();
    for (const delay of [120, 320]) {
      settleTimers.push(
        setTimeout(() => {
          sync(reason);
        }, delay),
      );
    }
  }

  function setPage(pageName) {
    currentPage = String(pageName || "");
    if (typeof document !== "undefined" && document.documentElement) {
      if (currentPage) document.documentElement.dataset.page = currentPage;
      else delete document.documentElement.dataset.page;
    }
    return sync("route");
  }

  function onChange(cb) {
    if (typeof cb !== "function") return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    sync("init");
    const onViewportEvent = () => sync("viewport");
    window.addEventListener("resize", onViewportEvent);
    window.visualViewport?.addEventListener?.("resize", onViewportEvent);
    window.visualViewport?.addEventListener?.("scroll", onViewportEvent);
    window.addEventListener(
      "scroll",
      () => {
        const activePage = currentPage || document.documentElement?.dataset?.page;
        if (activePage === "chat" && !current.zoomed && window.scrollY !== 0) {
          window.scrollTo?.(0, 0);
        }
      },
      { passive: true },
    );
    window.addEventListener("orientationchange", () => {
      sync("orientation");
      scheduleSettle("orientation-settle");
    });
    window.addEventListener("pageshow", () => {
      sync("pageshow");
      scheduleSettle("pageshow-settle");
    });
    window.addEventListener("focus", () => {
      sync("window-focus");
      scheduleSettle("window-focus-settle");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        sync("visible");
        scheduleSettle("visible-settle");
      } else {
        clearSettleTimers();
      }
    });
    document.addEventListener("focusin", () => {
      sync("focusin");
      scheduleSettle("focusin-settle");
    });
    document.addEventListener("focusout", () => {
      sync("focusout");
      scheduleSettle("focusout-settle");
    });
  }

  if (typeof window !== "undefined") {
    window.YanlanViewport = Object.freeze({
      computeViewportMetrics,
      sync,
      setPage,
      getState: () => current,
      onChange,
    });
  }
})();
