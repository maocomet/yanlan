export const gridSettings = Object.freeze({
  strength: .68,
  radiusMin: 85,
  radiusMax: 135,
  radiusRatio: .25,
  press: 170,
  release: 480,
  damping: 3,
  sampleSpacing: 15,
});

export function bendAt(cx, cy, intensity, radius) {
  const falloff = -1 / (2 * radius * radius);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const amount = intensity * Math.exp((dx * dx + dy * dy) * falloff);
    return [x - amount * dx, y - amount * dy];
  };
}

export function createWell(stage, motion, reduced, config, canPress, signal) {
  let pointer, x = 0, y = 0, intensity = 0;
  function phase(value) { stage.dataset.well = value; }
  phase('idle');

  function releasePointer() {
    const id = pointer;
    pointer = undefined;
    if (id !== undefined && stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
  }
  function release() {
    releasePointer();
    if (!intensity) return clear();
    const start = intensity;
    phase('releasing');
    motion.start('well', config.release, t => { intensity = start * (1 - t); },
      () => phase('idle'), t => 1 - (1 - t) ** config.damping);
  }
  function clear() {
    releasePointer();
    motion.stop('well');
    intensity = 0;
    phase('idle');
  }
  function point(event) {
    const box = stage.getBoundingClientRect();
    x = event.clientX - box.left;
    y = event.clientY - box.top;
    motion.invalidate();
  }
  stage.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || pointer !== undefined || reduced() || !canPress(event)) return;
    pointer = event.pointerId;
    stage.setPointerCapture(pointer);
    point(event);
    const start = intensity;
    phase('active');
    motion.start('well', config.press, t => { intensity = start + t * (config.strength - start); });
  }, { signal });
  stage.addEventListener('pointermove', event => { if (event.pointerId === pointer) point(event); }, { signal });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'])
    stage.addEventListener(name, event => { if (event.pointerId === pointer) release(); }, { signal });

  return {
    release, clear,
    project(width) {
      if (!intensity) return null;
      const radius = Math.min(config.radiusMax, Math.max(config.radiusMin, width * config.radiusRatio));
      return bendAt(x, y, intensity, radius);
    },
  };
}
