// Timing and displacement from the approved accelerated entry reference.
const clamp = value => Math.max(0, Math.min(1, value));
const range = (value, start, end) => clamp((value - start) / (end - start));
const smooth = value => value * value * (3 - 2 * value);
const mix = (a, b, t) => a + (b - a) * t;

function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };
}

function plotSample(curve, width, height) {
  const points = [];
  const extent = curve.getTotalLength();
  for (let i = 0; i <= 192; i++) {
    const point = curve.getPointAtLength(extent * i / 192);
    if (point.x >= 3 && point.x <= width - 3 && point.y >= 3 && point.y <= height - 3)
      points.push([point.x / width, point.y / height]);
  }
  return points.length ? points : [[.5,.5]];
}

function roomPoints(snapshot, points, limit) {
  const {width:w, height:h} = snapshot;
  const pixels = snapshot.getContext('2d').getImageData(0, 0, w, h).data;
  const seed = random(311), stride = Math.max(1, Math.ceil(Math.sqrt(w * h / limit)));
  const particles = [];
  for (let y = 0; y < h; y += stride) for (let x = 0; x < w; x += stride) {
    if (pixels[(y * w + x) * 4] < 100) continue;
    const tx = (x + .5) / w, ty = (y + .5) / h;
    const ux = clamp(.08 + .84 * tx + (seed() - .5) * .1);
    const [sx, sy] = points[Math.min(points.length - 1, Math.floor(ux * points.length))];
    const a = seed() * Math.PI * 2, magnitude = .04 + seed() * .14;
    particles.push({ sx, sy, tx, ty, dx:Math.cos(a)*magnitude, dy:Math.sin(a)*magnitude*.7,
      delay:seed()*.65, seed:seed(), size:.6+seed()*.8 });
  }
  return particles;
}

function roomReveal(ctx, snapshot, v, width, height) {
  if (v <= 4.62) return;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  const {width:w, height:h} = snapshot;
  if (v >= 5.58) ctx.drawImage(snapshot, 0, 0, width, height);
  else {
    const step = Math.max(8, Math.ceil(w / 15));
    for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
      const delay = .30 * ((x * 73 + y * 137) % 97) / 97 + .15 * Math.abs(x / w - .5);
      const alpha = smooth(range(v, 4.62 + delay, 5.22 + delay));
      if (alpha < .01) continue;
      const tw = Math.min(step, w - x), th = Math.min(step, h - y);
      ctx.globalAlpha = alpha;
      ctx.drawImage(snapshot, x, y, tw, th, x / w * width, y / h * height, tw / w * width, th / h * height);
    }
  }
  ctx.restore();
}

export function roomTransition(surface, curve, fade, { reverse = false, duration = 3500, started = performance.now() } = {}) {
  const {width, height} = surface;
  const curvePoints = plotSample(curve, width, height);
  const seed = random(311);
  const spark = Array.from({length: 880}, (_, i) => {
    const [sx, sy] = curvePoints[i % curvePoints.length];
    const angle = seed() * Math.PI * 2, distance = .035 + seed() * .13;
    return {sx, sy, dx:Math.cos(angle)*distance, dy:Math.sin(angle)*distance*.65, delay:seed()*.64};
  });
  let snapshot, particles = [];
  return {
    target(image) {
      snapshot = image;
      particles = roomPoints(image, curvePoints, matchMedia('(pointer:coarse)').matches ? 5200 : 7600);
    },
    play() {
      return surface.play('room', duration, reverse, spark.length, (ctx, t, w, h) => {
        const v = t <= .5 ? t * 7.8 : 3.9 + (t - .5) * 4.6;
        fade(1 - smooth(range(v, .18, 1.62)), 1 - smooth(range(v, .22, 1.52)));
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = '#e0e1d2';
        const sourceOpacity = (1 - smooth(range(v, 2.42, 3.9))) * smooth(range(v, 0, .34));
        if (sourceOpacity) {
          ctx.globalAlpha = sourceOpacity;
          for (const p of spark) {
            const d = smooth(range(v, .55 + p.delay, 2.72 + p.delay));
            ctx.fillRect((p.sx + p.dx * d) * w, (p.sy + p.dy * d) * h, 1.4, 1.4);
          }
        }
        if (snapshot && v > 2.06 && v < 5.83) {
          ctx.globalAlpha = smooth(range(v, 2.06, 3.72)) * (1 - smooth(range(v, 5.15, 5.83)));
          for (const p of particles) {
            const q = smooth(range(v, 2.25 + p.delay * .5, 4.82 + p.delay * .53));
            const swirl = Math.sin(q * Math.PI) * .022;
            const x = mix(p.sx + p.dx, p.tx, q) + Math.sin(p.seed * 20 + q * 7) * swirl;
            const y = mix(p.sy + p.dy, p.ty, q) + Math.cos(p.seed * 17 + q * 6) * swirl;
            ctx.fillRect(x * w, y * h, 1.3 + p.size * q, 1.3 + p.size * q);
          }
        }
        ctx.globalAlpha = 1;
        if (snapshot) roomReveal(ctx, snapshot, v, w, h);
      }, { started, hold: reverse ? undefined : () => snapshot ? 1 : .43 });
    },
  };
}

export function pageTransition(surface, selection, rect, fade, reverse) {
  const seed = random(385), points = [];
  const {width,height} = surface;
  const corners = [[0,0],[1,0],[0,1],[1,1]].map(([u,v]) => selection.project(u,v));
  const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
  const origin = { x:Math.min(...xs), y:Math.min(...ys), w:Math.max(...xs)-Math.min(...xs), h:Math.max(...ys)-Math.min(...ys) };
  for (let y = 0; y <= 49; y++) for (let x = 0; x <= 33; x++) {
    const u = clamp((x + (seed() - .5) * .70) / 33), v = clamp((y + (seed() - .5) * .70) / 49);
    const [sx, sy] = selection.project(selection.side === 'left' ? 1 - u : u, 1 - v);
    if (!Number.isFinite(sx + sy)) continue;
    const angle = seed() * Math.PI * 2, radius = .004 + seed() * .025;
    points.push({ sx:sx/width, sy:sy/height, tx:(rect.left + u * rect.width)/width, ty:(rect.top + v * rect.height)/height,
      dx:Math.cos(angle)*radius, dy:Math.sin(angle)*radius, seed:seed(), edge:x < 2 || x > 31 || y < 2 || y > 47 });
  }
  return surface.play('page', 820, reverse, points.length, (ctx, t, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const p = smooth(range(t, .08, .98));
    fade(smooth(range(t, .21, .85)), smooth(range(t, .72, 1)), {
      x:mix(origin.x - rect.left,0,p), y:mix(origin.y - rect.top,0,p),
      sx:mix(Math.max(.05,origin.w / rect.width),1,p), sy:mix(Math.max(.05,origin.h / rect.height),1,p),
    });
    ctx.globalAlpha = smooth(range(t, .01, .21)) * (1 - smooth(range(t, .70, 1)));
    for (const p of points) {
      const q = smooth(range(t, p.seed * .13, .9 - p.seed * .12));
      const arc = Math.sin(q * Math.PI);
      ctx.fillStyle = p.edge && p.seed > .62 ? '#151713' : t < .53 ? '#efebdf' : '#e4e3d5';
      const size = (p.edge ? 2.3 : 1.3) + arc;
      ctx.fillRect((mix(p.sx, p.tx, q) + p.dx * arc) * w, (mix(p.sy, p.ty, q) + p.dy * arc) * h, size, size);
    }
    ctx.globalAlpha = 1;
  });
}

export function createParticleSurface(canvas, signal) {
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let run = null, frame = 0, last;
  function resize() {
    const {clientWidth:w, clientHeight:h} = canvas;
    const ratio = Math.min(devicePixelRatio || 1, 1.5, Math.sqrt(475000 / (w * h)));
    if (canvas.width !== Math.floor(w * ratio) || canvas.height !== Math.floor(h * ratio)) {
      canvas.width = Math.floor(w * ratio);
      canvas.height = Math.floor(h * ratio);
    }
    ctx.setTransform(ratio,0,0,ratio,0,0);
  }
  function finish(completed) {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!run) return;
    if (completed) {
      run.progress = run.reverse ? 0 : 1;
      paint();
    }
    const job = run;
    run = null;
    last = undefined;
    canvas.hidden = true;
    job.resolve(completed);
  }
  function paint() {
    const start = performance.now();
    run.draw(ctx, run.progress, canvas.clientWidth, canvas.clientHeight);
    canvas.dataset.progress = run.progress.toFixed(3);
    run.cost.push(performance.now() - start);
  }
  function update(now) {
    frame = 0;
    if (!run || document.hidden) return;
    const direction = run.reverse ? -1 : 1;
    if (last !== undefined) {
      run.intervals.push(now - last);
      run.progress = Math.min(run.hold?.() ?? 1, clamp(run.progress + direction * (now - last) / run.duration));
    }
    last = now;
    if ((run.reverse ? run.progress <= 0 : run.progress >= 1)) { finish(true); return; }
    paint();
    frame = requestAnimationFrame(update);
  }
  function visibility() {
    cancelAnimationFrame(frame);
    frame = 0;
    last = undefined;
    if (!document.hidden && run) frame = requestAnimationFrame(update);
  }
  document.addEventListener('visibilitychange', visibility, {signal});
  signal.addEventListener('abort', () => finish(false), {once:true});
  reduced.addEventListener('change', () => { if (reduced.matches) finish(true); }, {signal});
  // The destination layout is measured once per bridge. Resize settles to its current destination.
  window.addEventListener('resize', () => finish(true), {signal});
  return {
    get width() { return canvas.parentElement.clientWidth; },
    get height() { return canvas.parentElement.clientHeight; },
    get active() { return !!run; },
    cancel() { finish(false); },
    play(name, duration, reverse, count, draw, { started, hold } = {}) {
      finish(false);
      canvas.hidden = false;
      canvas.dataset.effect = name;
      canvas.dataset.particles = String(count);
      resize();
      return new Promise(resolve => {
        const intervals = [], cost = [];
        const stats = items => {
          const sorted = [...items].sort((a,b) => a-b);
          return sorted.length ? [.5,.95].map(n => +sorted[Math.ceil(sorted.length * n)-1].toFixed(2)) : [];
        };
        run = { duration, reverse, progress:reverse ? 1 : Math.min(hold?.() ?? 1, started ? (performance.now() - started) / duration : 0), hold, draw, intervals, cost, resolve(result) {
          canvas.dataset.samples = JSON.stringify({ name, count, buffer:[canvas.width,canvas.height],
            frames:cost.length, interval:stats(intervals), callback:stats(cost) });
          resolve(result);
        } };
        if (reduced.matches) finish(true);
        else { paint(); visibility(); }
      });
    },
  };
}
