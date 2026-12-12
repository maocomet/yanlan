export const timing = Object.freeze({ focus: 470, card: 175, morph: 800, node: 180 });
const ease = t => t * t * (3 - 2 * t);

// One frame queue for camera, geometry and the interactive grid.
export function createMotion(draw, reduced) {
  const tracks = new Map();
  let frame = 0;
  function invalidate() {
    if (!frame) frame = requestAnimationFrame(tick);
  }
  function tick(now) {
    frame = 0;
    for (const [key, track] of [...tracks]) {
      const progress = Math.min(1, Math.max(0, (now - track.started) / track.duration));
      if (progress === 1) tracks.delete(key);
      track.paint(track.easing(progress));
      if (progress === 1) track.complete?.();
    }
    draw();
    if (tracks.size) invalidate();
  }
  function cancel() {
    cancelAnimationFrame(frame);
    frame = 0;
    tracks.clear();
  }
  return {
    invalidate,
    start(key, duration, paint, complete, easing = ease) {
      tracks.delete(key);
      if (reduced()) {
        paint(1);
        complete?.();
        draw();
      } else {
        tracks.set(key, { started: performance.now(), duration, paint, complete, easing });
        invalidate();
      }
    },
    stop(key) { tracks.delete(key); },
    finish() {
      const current = [...tracks.values()];
      cancel();
      for (const { paint, complete } of current) {
        paint(1);
        complete?.();
      }
      if (current.length) draw();
    },
    cancel,
  };
}
