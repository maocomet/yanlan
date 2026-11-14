/* Sky memory graph renderer (prototype). Canvas 2D, render-on-demand, no continuous simulation.
 * Interaction model:
 *  - one pointer: drag pans (threshold before it counts as a drag, so drags never open a card)
 *  - two pointers: pinch zoom + pan around the midpoint; a pinch never produces a tap
 *  - tap/click: nearest node within a 22px radius (44×44 CSS px target) opens the card at once
 *  - wheel / ctrl+wheel (trackpad pinch): zoom around the cursor
 *  - keyboard on the focused canvas: arrows choose a node, Shift+arrows pan, + / - zoom,
 *    0 fit, Enter / Space open the card. Escape is handled by the app (close card / clear).
 * Lines come only from the given links (real relation rows). Nothing is inferred from proximity. */
(() => {
  "use strict";
  const COLORS = {
    DAILY: { fill: "#d4ab55", edge: "#9c7a2f", label: "日常" },
    AI_OPINIONS: { fill: "#3f9d90", edge: "#28695f", label: "AI 观点" },
    USER_OPINIONS: { fill: "#bb7398", edge: "#86496a", label: "猫猫观点" },
  };
  const INK = "#393d42";
  const PAPER = "#f5f5f2";
  const HIT_RADIUS = 22;
  const hash = (s) => window.SkyDemoLayout.hash(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);

  function create(host, options) {
    const canvas = document.createElement("canvas");
    canvas.className = "sky-graph-canvas";
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "application");
    canvas.setAttribute("aria-roledescription", "记忆星图");
    canvas.setAttribute(
      "aria-label",
      "天空记忆星图。方向键选择记忆，回车打开卡片，Shift 加方向键平移，加号减号缩放，0 适配全图。",
    );
    host.append(canvas);
    const ctx = canvas.getContext("2d");
    let W = 0,
      H = 0,
      dpr = 1;
    let nodes = [],
      byId = new Map(),
      links = [],
      adjacency = new Map();
    let cam = { k: 1, tx: 0, ty: 0 },
      fitK = 1;
    let selected = null,
      hover = null,
      focused = null,
      matches = null;
    let anim = null; // entry spread animation {start, duration, centroid, ids:Set|null}
    let camAnim = null;
    let frame = 0,
      dirty = false;
    const stats = { renders: 0, lastMs: 0, maxMs: 0, drawnEdges: 0, samples: [] };
    const reduced = () => options.reducedMotion();

    // ---------- geometry ----------
    function animatedPos(n, now) {
      if (!anim || (anim.ids && !anim.ids.has(n.id))) return n;
      const p = easeOut(clamp((now - anim.start) / anim.duration, 0, 1));
      const c = anim.ids ? n.origin || n : anim.centroid;
      const s = anim.ids ? 0 : 0.06;
      return { x: c.x + (n.x - c.x) * (s + (1 - s) * p), y: c.y + (n.y - c.y) * (s + (1 - s) * p) };
    }
    const toScreen = (p) => ({ x: p.x * cam.k + cam.tx, y: p.y * cam.k + cam.ty });
    const toWorld = (sx, sy) => ({ x: (sx - cam.tx) / cam.k, y: (sy - cam.ty) / cam.k });
    function bbox() {
      if (!nodes.length) return { x0: -50, y0: -50, x1: 50, y1: 50 };
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (const n of nodes) {
        x0 = Math.min(x0, n.x);
        y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x);
        y1 = Math.max(y1, n.y);
      }
      return { x0, y0, x1, y1 };
    }
    function fitCamera() {
      const b = bbox();
      const pad = Math.max(30, Math.min(W, H) * 0.08);
      const bw = Math.max(40, b.x1 - b.x0),
        bh = Math.max(40, b.y1 - b.y0);
      const k = clamp(Math.min((W - pad * 2) / bw, (H - pad * 2) / bh), 0.05, 2.4);
      fitK = k;
      return { k, tx: W / 2 - ((b.x0 + b.x1) / 2) * k, ty: H / 2 - ((b.y0 + b.y1) / 2) * k };
    }
    const kMin = () => fitK * 0.6;
    const kMax = () => Math.max(fitK * 6, 3.5);
    // Keep the graph centroid within the viewport (with a soft margin) so the user can always pan
    // freely even when fit-to-view is active, while never losing the constellation off-screen.
    function clampCamera(c) {
      const b = bbox(),
        margin = Math.min(48, Math.min(W, H) * 0.12);
      const k = clamp(c.k, kMin(), kMax());
      const cx = ((b.x0 + b.x1) / 2) * k + c.tx,
        cy = ((b.y0 + b.y1) / 2) * k + c.ty;
      const halfW = ((b.x1 - b.x0) * k) / 2,
        halfH = ((b.y1 - b.y0) * k) / 2;
      const minCx = margin - halfW * 0.6,
        maxCx = W - margin + halfW * 0.6;
      const minCy = margin - halfH * 0.6,
        maxCy = H - margin + halfH * 0.6;
      return {
        k,
        tx: c.tx + (clamp(cx, minCx, maxCx) - cx),
        ty: c.ty + (clamp(cy, minCy, maxCy) - cy),
      };
    }
    function nodeRadius() {
      return clamp(4.2 * Math.pow(cam.k / Math.max(fitK, 0.05), 0.35), 3.2, 6);
    }

    // ---------- rendering ----------
    function requestRender() {
      if (dirty) return;
      dirty = true;
      frame = requestAnimationFrame(render);
    }
    function wobblyCircle(x, y, r, seed) {
      const pts = 7;
      ctx.beginPath();
      const ring = [];
      for (let i = 0; i < pts; i++) {
        const a = (i / pts) * Math.PI * 2 + (seed % 7) * 0.3;
        const m = 0.9 + ((seed >> (i * 3)) & 7) / 35;
        ring.push([x + Math.cos(a) * r * m, y + Math.sin(a) * r * m]);
      }
      for (let i = 0; i <= pts; i++) {
        const p = ring[i % pts],
          q = ring[(i + 1) % pts];
        const mx = (p[0] + q[0]) / 2,
          my = (p[1] + q[1]) / 2;
        if (i === 0) ctx.moveTo(mx, my);
        else ctx.quadraticCurveTo(p[0], p[1], mx, my);
      }
      ctx.closePath();
    }
    function render(now = performance.now()) {
      dirty = false;
      const t0 = performance.now();
      if (camAnim) {
        const p = easeOut(clamp((now - camAnim.start) / camAnim.duration, 0, 1));
        cam = {
          k: camAnim.from.k + (camAnim.to.k - camAnim.from.k) * p,
          tx: camAnim.from.tx + (camAnim.to.tx - camAnim.from.tx) * p,
          ty: camAnim.from.ty + (camAnim.to.ty - camAnim.from.ty) * p,
        };
        if (p >= 1) camAnim = null;
      }
      let spread = 1;
      if (anim) {
        spread = clamp((now - anim.start) / anim.duration, 0, 1);
        if (spread >= 1) {
          anim = null;
          options.onSettled?.();
        }
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const active = selected || hover;
      const near = active ? adjacency.get(active) || new Set() : null;
      const isLit = (id) => !active || id === active || near.has(id);
      const isMatch = (id) => !matches || matches.has(id);
      const screen = new Map();
      for (const n of nodes) screen.set(n.id, toScreen(animatedPos(n, now)));
      const nodeAlpha = anim && !anim.ids ? clamp(spread * 3, 0, 1) : 1;
      const edgeAlpha = anim && !anim.ids ? clamp((spread - 0.35) / 0.65, 0, 1) : 1;
      const r = nodeRadius();
      // Edges: normal first, highlighted afterwards so they sit on top.
      ctx.lineCap = "round";
      let drawn = 0;
      const lit = [];
      for (const l of links) {
        const a = screen.get(l.source),
          b = screen.get(l.target);
        if (!a || !b) continue;
        drawn++;
        const on = active && (l.source === active || l.target === active);
        if (on) {
          lit.push([l, a, b]);
          continue;
        }
        const dim = (active && !on) || (matches && !(isMatch(l.source) && isMatch(l.target)));
        ctx.strokeStyle = dim ? "rgba(84,104,128,0.13)" : "rgba(84,104,128,0.46)";
        ctx.lineWidth = 1;
        ctx.globalAlpha = edgeAlpha;
        strokeLink(l, a, b);
      }
      stats.drawnEdges = drawn;
      ctx.globalAlpha = 1;
      // Nodes (dimmed ones first).
      const order = nodes.slice().sort((p, q) => Number(isLit(p.id) && isMatch(p.id)) - Number(isLit(q.id) && isMatch(q.id)));
      for (const n of order) {
        if (lit.length && isLit(n.id)) continue; // draw after highlighted edges
        drawNode(n, screen.get(n.id), r, nodeAlpha * (isLit(n.id) && isMatch(n.id) ? 1 : 0.28));
      }
      for (const [l, a, b] of lit) {
        ctx.strokeStyle = "rgba(160,124,52,0.95)";
        ctx.lineWidth = 2;
        ctx.globalAlpha = edgeAlpha;
        strokeLink(l, a, b);
      }
      ctx.globalAlpha = 1;
      if (lit.length) for (const n of order) if (isLit(n.id)) drawNode(n, screen.get(n.id), r, nodeAlpha);
      // Selection / keyboard focus rings.
      for (const [id, kind] of [
        [selected, "selected"],
        [focused !== selected ? focused : null, "focus"],
        [hover !== selected ? hover : null, "hover"],
      ]) {
        if (!id || !screen.has(id)) continue;
        const p = screen.get(id);
        ctx.strokeStyle = INK;
        ctx.globalAlpha = kind === "hover" ? 0.45 : 0.9;
        ctx.lineWidth = kind === "selected" ? 1.4 : 1.2;
        ctx.setLineDash(kind === "focus" ? [3, 3] : []);
        wobblyCircle(p.x, p.y, r + 5, byId.get(id).seed + 3);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.globalAlpha = 1;
      drawLabels(screen, active, near, r);
      const ms = performance.now() - t0;
      stats.renders++;
      stats.lastMs = ms;
      stats.maxMs = Math.max(stats.maxMs, ms);
      stats.samples.push(ms);
      if (stats.samples.length > 240) stats.samples.shift();
      if (anim || camAnim) requestRender();
    }
    function strokeLink(l, a, b) {
      const dx = b.x - a.x,
        dy = b.y - a.y,
        len = Math.hypot(dx, dy) || 1;
      // Hand-drawn feel: a slight, deterministic bow (capped) instead of a ruler-straight line.
      const bow = clamp(((l.seed % 100) / 100 - 0.5) * 0.14 * len, -7, 7);
      const cx = (a.x + b.x) / 2 - (dy / len) * bow,
        cy = (a.y + b.y) / 2 + (dx / len) * bow;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(cx, cy, b.x, b.y);
      ctx.stroke();
    }
    function drawNode(n, p, r, alpha) {
      const c = COLORS[n.section] || COLORS.DAILY;
      ctx.globalAlpha = alpha;
      wobblyCircle(p.x, p.y, r, n.seed);
      ctx.fillStyle = c.fill;
      ctx.fill();
      // Pencil echo: a thin, slightly offset outline for the hand-drawn feel.
      ctx.save();
      ctx.translate(0.5, 0.35);
      wobblyCircle(p.x, p.y, r + 0.3, n.seed >> 2);
      ctx.strokeStyle = c.edge;
      ctx.globalAlpha = alpha * 0.55;
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.restore();
      ctx.globalAlpha = 1;
    }
    function drawLabels(screen, active, near, r) {
      const visible = nodes.filter((n) => {
        const p = screen.get(n.id);
        return p.x > -20 && p.x < W + 20 && p.y > -20 && p.y < H + 20;
      });
      const wanted = [];
      const push = (id, prio) => id && screen.has(id) && wanted.push([id, prio]);
      push(selected, 0);
      push(hover, 1);
      push(focused, 1);
      if (active) for (const id of near) push(id, 2);
      if (matches && matches.size <= 30) for (const id of matches) push(id, 3);
      if (!anim && visible.length <= 26) for (const n of visible) push(n.id, 4);
      if (!wanted.length) return;
      wanted.sort((a, b) => a[1] - b[1]);
      ctx.font = '12px "LXGW WenKai", "PingFang SC", serif';
      ctx.textBaseline = "middle";
      const placed = [];
      const done = new Set();
      for (const [id, prio] of wanted) {
        if (done.has(id)) continue;
        done.add(id);
        const n = byId.get(id),
          p = screen.get(id);
        let text = n.title;
        if (text.length > 14) text = text.slice(0, 13) + "…";
        const w = ctx.measureText(text).width;
        let x = p.x + r + 6,
          y = p.y;
        if (x + w > W - 6) x = p.x - r - 6 - w;
        const rect = [x - 3, y - 9, x + w + 3, y + 9];
        if (prio > 0 && placed.some((q) => rect[0] < q[2] && rect[2] > q[0] && rect[1] < q[3] && rect[3] > q[1])) continue;
        placed.push(rect);
        ctx.globalAlpha = active && prio > 2 && !(near?.has(id) || id === active) ? 0.4 : 1;
        ctx.lineWidth = 4;
        ctx.strokeStyle = PAPER;
        ctx.lineJoin = "round";
        ctx.strokeText(text, x, y);
        ctx.fillStyle = INK;
        ctx.fillText(text, x, y);
      }
      ctx.globalAlpha = 1;
    }

    // ---------- camera ----------
    function setCamera(next, animate = false) {
      const target = clampCamera(next);
      if (animate && !reduced()) camAnim = { start: performance.now(), duration: 220, from: { ...cam }, to: target };
      else {
        camAnim = null;
        cam = target;
      }
      requestRender();
    }
    function zoomAt(factor, sx, sy, animate = false) {
      const k = clamp(cam.k * factor, kMin(), kMax());
      const w = toWorld(sx, sy);
      setCamera({ k, tx: sx - w.x * k, ty: sy - w.y * k }, animate);
    }

    // ---------- hit testing ----------
    function hit(sx, sy) {
      let best = null,
        bestD = HIT_RADIUS;
      const now = performance.now();
      for (const n of nodes) {
        const p = toScreen(animatedPos(n, now));
        const d = Math.hypot(p.x - sx, p.y - sy);
        if (d < bestD || (d === bestD && best && n.id < best.id)) {
          best = n;
          bestD = d;
        }
      }
      return best;
    }

    // ---------- pointer / touch ----------
    const pointers = new Map();
    let gesture = null; // {type:'pending'|'pan'|'pinch', ...}
    const local = (e) => {
      const b = canvas.getBoundingClientRect();
      return { x: e.clientX - b.left, y: e.clientY - b.top };
    };
    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic or non-capturable pointer */
      }
      pointers.set(e.pointerId, local(e));
      camAnim = null;
      if (pointers.size === 1) {
        const p = local(e);
        gesture = { type: "pending", start: p, last: p, time: performance.now(), pointerType: e.pointerType };
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        gesture = { type: "pinch", dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      }
    });
    canvas.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (!pointers.has(e.pointerId)) {
        if (e.pointerType === "mouse") {
          const n = hit(p.x, p.y);
          const id = n?.id || null;
          canvas.style.cursor = n ? "pointer" : "grab";
          if (id !== hover) {
            hover = id;
            requestRender();
          }
        }
        return;
      }
      pointers.set(e.pointerId, p);
      if (!gesture) return;
      if (gesture.type === "pinch" && pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1,
          mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const k = clamp(cam.k * (dist / gesture.dist), kMin(), kMax());
        const w = toWorld(gesture.mid.x, gesture.mid.y);
        cam = clampCamera({ k, tx: mid.x - w.x * k, ty: mid.y - w.y * k });
        gesture.dist = dist;
        gesture.mid = mid;
        requestRender();
        return;
      }
      const threshold = gesture.pointerType === "mouse" ? 4 : 8;
      if (gesture.type === "pending" && Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > threshold) {
        gesture.type = "pan";
        canvas.classList.add("is-panning");
        if (hover) (hover = null), requestRender();
      }
      if (gesture.type === "pan") {
        cam = clampCamera({ k: cam.k, tx: cam.tx + p.x - gesture.last.x, ty: cam.ty + p.y - gesture.last.y });
        gesture.last = p;
        requestRender();
      }
    });
    function endPointer(e, cancelled) {
      if (!pointers.has(e.pointerId)) return;
      const p = local(e);
      pointers.delete(e.pointerId);
      if (!gesture) return;
      if (gesture.type === "pinch") {
        // Stay in a "finished" state until every finger lifts so the last finger cannot tap.
        if (pointers.size === 0) gesture = null;
        else gesture = { type: "done" };
        return;
      }
      if (pointers.size) return;
      const g = gesture;
      gesture = null;
      canvas.classList.remove("is-panning");
      if (cancelled || g.type !== "pending") return;
      if (performance.now() - g.time > 650) return; // long press is not a tap
      const n = hit(p.x, p.y);
      if (n) {
        focused = n.id;
        options.onOpen(n.id);
      }
    }
    canvas.addEventListener("pointerup", (e) => endPointer(e, false));
    canvas.addEventListener("pointercancel", (e) => endPointer(e, true));
    canvas.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && hover && !pointers.size) {
        hover = null;
        requestRender();
      }
    });
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const p = local(e);
        const unit = e.deltaMode === 1 ? 16 : 1;
        zoomAt(Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0016)), p.x, p.y);
      },
      { passive: false },
    );
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    // ---------- keyboard ----------
    function moveFocus(dx, dy) {
      const now = performance.now();
      const from = focused && byId.get(focused);
      if (!from) {
        const c = toWorld(W / 2, H / 2);
        let best = null,
          bd = Infinity;
        for (const n of nodes) {
          const d = Math.hypot(n.x - c.x, n.y - c.y);
          if (d < bd) (bd = d), (best = n);
        }
        return best && setFocus(best.id);
      }
      let best = null,
        score = Infinity;
      for (const n of nodes) {
        if (n === from) continue;
        const vx = n.x - from.x,
          vy = n.y - from.y;
        const along = vx * dx + vy * dy;
        if (along <= 0) continue;
        const across = Math.abs(vx * dy - vy * dx);
        if (across > along * 1.8) continue;
        const s = along + across * 2;
        if (s < score) (score = s), (best = n);
      }
      void now;
      if (best) setFocus(best.id);
    }
    function setFocus(id) {
      focused = id;
      ensureVisible(id);
      const n = byId.get(id);
      options.announce(`${n.title}，${COLORS[n.section].label}，${(adjacency.get(id) || new Set()).size} 条关联。回车打开卡片。`);
      requestRender();
    }
    canvas.addEventListener("keydown", (e) => {
      const step = 60;
      const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (dirs[e.key]) {
        e.preventDefault();
        const [dx, dy] = dirs[e.key];
        if (e.shiftKey) setCamera({ k: cam.k, tx: cam.tx - dx * step, ty: cam.ty - dy * step }, true);
        else moveFocus(dx, dy);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomAt(1.3, W / 2, H / 2, true);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomAt(1 / 1.3, W / 2, H / 2, true);
      } else if (e.key === "0") {
        e.preventDefault();
        setCamera(fitCamera(), true);
      } else if ((e.key === "Enter" || e.key === " ") && focused) {
        e.preventDefault();
        options.onOpen(focused);
      }
    });
    canvas.addEventListener("focus", () => requestRender());
    canvas.addEventListener("blur", () => requestRender());

    // ---------- visibility helpers ----------
    /** Pan (never zoom) just enough to show a node outside `avoid` (e.g. the bottom sheet). */
    function ensureVisible(id, avoid = null, animate = true) {
      const n = byId.get(id);
      if (!n) return;
      const p = toScreen(n);
      const margin = 40;
      const limitBottom = avoid ? Math.min(H, avoid.top) : H;
      const limitRight = avoid?.left != null ? Math.min(W, avoid.left) : W;
      let dx = 0,
        dy = 0;
      if (p.x < margin) dx = margin - p.x;
      else if (p.x > limitRight - margin) dx = limitRight - margin - p.x;
      if (p.y < margin) dy = margin - p.y;
      else if (p.y > limitBottom - margin) dy = limitBottom - margin - p.y;
      if (dx || dy) {
        // Explicit move requested by opening a card: bypass the soft pan bounds only as far as needed.
        const next = { k: cam.k, tx: cam.tx + dx, ty: cam.ty + dy };
        if (animate && !reduced()) camAnim = { start: performance.now(), duration: 220, from: { ...cam }, to: next };
        else cam = next;
        requestRender();
      }
    }

    // ---------- sizing ----------
    let sized = false;
    const ro = new ResizeObserver(() => {
      const b = host.getBoundingClientRect();
      const w = Math.round(b.width),
        h = Math.round(b.height);
      if (!w || !h || (w === W && h === H)) return;
      const center = sized ? toWorld(W / 2, H / 2) : null;
      W = w;
      H = h;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px";
      canvas.style.height = H + "px";
      if (!sized) {
        cam = fitCamera();
        sized = true;
      } else {
        fitCamera();
        cam = clampCamera({ k: cam.k, tx: W / 2 - center.x * cam.k, ty: H / 2 - center.y * cam.k });
      }
      requestRender();
    });
    ro.observe(host);

    // ---------- public api ----------
    function setData(list, rels, positions, { animate = true, spreadIds = null } = {}) {
      nodes = list.map((m) => ({
        id: m.id,
        title: m.title,
        section: m.section,
        x: positions.get(m.id).x,
        y: positions.get(m.id).y,
        seed: hash("node:" + m.id),
        origin: null,
      }));
      byId = new Map(nodes.map((n) => [n.id, n]));
      links = rels
        .filter((r) => byId.has(r.from_memory_id) && byId.has(r.to_memory_id))
        .map((r) => ({ source: r.from_memory_id, target: r.to_memory_id, kind: r.kind, seed: hash("link:" + r.id) }));
      adjacency = new Map(nodes.map((n) => [n.id, new Set()]));
      for (const l of links) {
        adjacency.get(l.source).add(l.target);
        adjacency.get(l.target).add(l.source);
      }
      if (selected && !byId.has(selected)) selected = null;
      if (focused && !byId.has(focused)) focused = null;
      if (sized && !spreadIds) cam = fitCamera();
      else if (sized) fitCamera();
      if (spreadIds) {
        for (const id of spreadIds) {
          const n = byId.get(id);
          const nb = [...(adjacency.get(id) || [])].map((x) => byId.get(x)).find((x) => x && !spreadIds.has(x.id));
          n.origin = nb ? { x: nb.x, y: nb.y } : { x: n.x, y: n.y };
        }
      }
      if (animate && !reduced()) {
        const b = bbox();
        anim = { start: performance.now(), duration: spreadIds ? 600 : 1300, centroid: { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }, ids: spreadIds };
      } else {
        anim = null;
        queueMicrotask(() => options.onSettled?.());
      }
      requestRender();
    }
    return {
      canvas,
      setData,
      select(id) {
        selected = id;
        if (id) focused = id;
        requestRender();
      },
      setHover(id) {
        hover = id;
        requestRender();
      },
      setMatches(set) {
        matches = set;
        requestRender();
      },
      fit(animate = true) {
        setCamera(fitCamera(), animate);
      },
      zoomBy(f) {
        zoomAt(f, W / 2, H / 2, true);
      },
      getCamera: () => ({ ...cam }),
      restoreCamera(c, animate = true) {
        if (animate && !reduced()) camAnim = { start: performance.now(), duration: 200, from: { ...cam }, to: { ...c } };
        else (camAnim = null), (cam = { ...c });
        requestRender();
      },
      ensureVisible,
      focusNode: setFocus,
      neighbours: (id) => [...(adjacency.get(id) || [])],
      debug: () => ({
        nodes: nodes.length,
        links: links.length,
        drawnEdges: stats.drawnEdges,
        camera: { ...cam },
        fitK,
        animating: !!anim,
        selected,
        focused,
        stats: { renders: stats.renders, lastMs: stats.lastMs, maxMs: stats.maxMs, samples: stats.samples.slice() },
        screenOf(id) {
          const n = byId.get(id);
          if (!n) return null;
          const p = toScreen(n),
            b = canvas.getBoundingClientRect();
          return { x: p.x + b.left, y: p.y + b.top };
        },
        positions: () => Object.fromEntries(nodes.map((n) => [n.id, [n.x, n.y]])),
        resetStats() {
          stats.maxMs = 0;
          stats.samples = [];
          stats.renders = 0;
        },
      }),
      destroy() {
        cancelAnimationFrame(frame);
        ro.disconnect();
        canvas.remove();
      },
    };
  }
  window.SkyGraph = { create, COLORS };
})();
