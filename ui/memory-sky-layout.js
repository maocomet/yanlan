/* Deterministic, bounded force layout for the sky prototype (no dependency, no Math.random).
 * - Same ids + same links + same seed => identical coordinates (stable reopen).
 * - Runs to convergence synchronously once; the page then animates a one-off "spread" to the
 *   final coordinates and stops. Nothing keeps simulating afterwards.
 * - `pinned` (Map id -> {x,y}) keeps known nodes fixed so new data only relaxes locally.
 * World units are abstract; the renderer fits them to the viewport. */
(() => {
  "use strict";
  function hash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function components(ids, links) {
    const adj = new Map(ids.map((id) => [id, []]));
    for (const l of links) {
      adj.get(l.source)?.push(l.target);
      adj.get(l.target)?.push(l.source);
    }
    const seen = new Set(),
      out = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      const comp = [],
        queue = [id];
      seen.add(id);
      while (queue.length) {
        const cur = queue.shift();
        comp.push(cur);
        for (const n of adj.get(cur).slice().sort()) if (!seen.has(n)) { seen.add(n); queue.push(n); }
      }
      out.push(comp);
    }
    // Larger clusters first, ties by first id: deterministic order.
    return out.sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1));
  }
  /**
   * @param {string} seed
   * @param {string[]} ids
   * @param {{source:string,target:string}[]} links only real relation rows
   * @param {{pinned?:Map<string,{x:number,y:number}>, iterations?:number}} [opts]
   */
  function layout(seed, ids, links, opts = {}) {
    const sorted = ids.slice().sort();
    const index = new Map(sorted.map((id, i) => [id, i]));
    const valid = links.filter((l) => index.has(l.source) && index.has(l.target) && l.source !== l.target);
    const n = sorted.length;
    const x = new Float64Array(n),
      y = new Float64Array(n),
      vx = new Float64Array(n),
      vy = new Float64Array(n),
      fixed = new Uint8Array(n),
      degree = new Uint16Array(n);
    for (const l of valid) { degree[index.get(l.source)]++; degree[index.get(l.target)]++; }
    const pinned = opts.pinned || new Map();
    // Initial placement: components laid out on a golden-angle spiral so clusters start together.
    const golden = Math.PI * (3 - Math.sqrt(5));
    let slot = 0;
    const comps = components(sorted, valid);
    const jitter = (id, k) => ((hash(seed + ":" + k + ":" + id) % 1000) / 1000 - 0.5) * 6;
    for (const comp of comps) {
      for (const id of comp) {
        const i = index.get(id);
        if (pinned.has(id)) {
          const p = pinned.get(id);
          x[i] = p.x;
          y[i] = p.y;
          fixed[i] = 1;
          continue;
        }
        // New node in an incremental update: start next to a pinned neighbour if there is one.
        const nb = valid.find((l) => (l.source === id && pinned.has(l.target)) || (l.target === id && pinned.has(l.source)));
        if (pinned.size && nb) {
          const p = pinned.get(nb.source === id ? nb.target : nb.source);
          x[i] = p.x + jitter(id, "ax") * 3;
          y[i] = p.y + jitter(id, "ay") * 3;
        } else {
          const r = 14 * Math.sqrt(slot + 0.5),
            a = slot * golden;
          x[i] = r * Math.cos(a) + jitter(id, "x");
          y[i] = r * Math.sin(a) + jitter(id, "y");
        }
        slot++;
      }
    }
    const iterations = opts.iterations ?? (pinned.size ? 160 : 320);
    const linkDist = 34,
      repulse = 420,
      collide = 15,
      gravity = 0.035,
      decay = 0.55;
    const li = valid.map((l) => [index.get(l.source), index.get(l.target)]);
    for (let step = 0; step < iterations; step++) {
      const alpha = 1 - step / iterations;
      // Pairwise repulsion + collision (O(n²); fine up to a few hundred nodes, see README).
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let dx = x[j] - x[i],
            dy = y[j] - y[i];
          let d2 = dx * dx + dy * dy;
          if (d2 < 0.01) {
            dx = ((i * 7 + j * 3) % 5) - 2 || 1;
            dy = ((i * 3 + j * 7) % 5) - 2 || 1;
            d2 = dx * dx + dy * dy;
          }
          if (d2 > 160 * 160) continue;
          const d = Math.sqrt(d2);
          let f = (repulse * alpha) / d2;
          if (d < collide) f += (collide - d) * 0.5;
          const fx = (dx / d) * f,
            fy = (dy / d) * f;
          vx[i] -= fx;
          vy[i] -= fy;
          vx[j] += fx;
          vy[j] += fy;
        }
      }
      // Springs: only along real relation rows.
      for (const [a, b] of li) {
        const dx = x[b] - x[a],
          dy = y[b] - y[a];
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const k = ((d - linkDist) / d) * 0.12 * alpha;
        const wa = degree[b] / (degree[a] + degree[b]),
          wb = 1 - wa;
        vx[a] += dx * k * wa;
        vy[a] += dy * k * wa;
        vx[b] -= dx * k * wb;
        vy[b] -= dy * k * wb;
      }
      for (let i = 0; i < n; i++) {
        if (fixed[i]) {
          vx[i] = vy[i] = 0;
          continue;
        }
        // Gentle pull to centre keeps isolated memories in the sky instead of drifting away.
        const g = degree[i] ? gravity : gravity * 1.6;
        vx[i] -= x[i] * g * alpha;
        vy[i] -= y[i] * g * alpha;
        vx[i] *= decay;
        vy[i] *= decay;
        x[i] += Math.max(-12, Math.min(12, vx[i]));
        y[i] += Math.max(-12, Math.min(12, vy[i]));
      }
    }
    const out = new Map();
    for (let i = 0; i < n; i++) out.set(sorted[i], { x: Math.round(x[i] * 100) / 100, y: Math.round(y[i] * 100) / 100 });
    return out;
  }
  globalThis.YanlanSkyLayout = { hash, layout };
})();
