export const room = {
  fov: 59, eye: 1.60, pixels: 470_000, touchPixels: 365_000, maxDpr: 1.5,
  walls: { left: -2.47, right: 2.47, back: -2.64, front: 5.05, ceiling: 2.88 },
  shelfX: -.99, shelfFront: -2.15, shelfWidth: 1.64, shelves: [.30, .87, 1.44],
  deskX: .99, initial: { x: -.05, y: 1.60, z: 4.55, yaw: .01, pitch: -.11 },
};
export const travel = { radius: .20, speed: 1.9, step: .065, maxDelta: 80, look: .0058,
  stickRange: 49, deadZone: 8, lowerStart: .55, leftEnd: .43 };
export const obstacles = [
  { x0: room.shelfX - .82, x1: room.shelfX + .82, z0: -2.61, z1: -2.17 },
  { x0: room.deskX - .74, x1: room.deskX + .74, z0: -2.53, z1: -1.81 },
];
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
export const angle = radians => Math.atan2(Math.sin(radians), Math.cos(radians));
const mix = (from, to, t) => from + (to - from) * t;

export function walkable(x, z) {
  const { left, right, front, back } = room.walls;
  const r = travel.radius;
  return x >= left + r && x <= right - r && z >= back + r && z <= front - r &&
    !obstacles.some(({ x0, x1, z0, z1 }) =>
      (x - clamp(x, x0, x1)) ** 2 + (z - clamp(z, z0, z1)) ** 2 < r * r);
}

export function shift(view, dx, dz) {
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / travel.step));
  const xStep = dx / steps, zStep = dz / steps;
  const { left, right, front, back } = room.walls;
  for (let i = 0; i < steps; i++) {
    const x = clamp(view.x + xStep, left + travel.radius, right - travel.radius);
    if (walkable(x, view.z)) view.x = x;
    const z = clamp(view.z + zStep, back + travel.radius, front - travel.radius);
    if (walkable(view.x, z)) view.z = z;
  }
  return view;
}

export function walk(view, sideways, forward, elapsed) {
  const distance = travel.speed * clamp(Number.isFinite(elapsed) ? elapsed : 0, 0, travel.maxDelta) / 1000;
  const amount = distance / Math.max(1, Math.hypot(sideways, forward));
  const c = Math.cos(view.yaw), s = Math.sin(view.yaw);
  return shift(view, amount * (sideways * c - forward * s), amount * (-sideways * s - forward * c));
}

export function turn(view, dx, dy) {
  view.yaw = angle(view.yaw - dx * travel.look);
  view.pitch = clamp(view.pitch + dy * travel.look, -.92, .93);
}

export function lookout(from, to) {
  const yaw = angle(to.yaw - from.yaw);
  const xDistance = Math.abs(to.x - from.x), zDistance = Math.abs(to.z - from.z);
  const split = zDistance / Math.max(.001, xDistance + zDistance);
  return t => {
    if (!t) return { ...from };
    if (t === 1) return { ...to };
    // Walk forward of the furniture before crossing its X coordinates.
    const view = { ...from, yaw: angle(from.yaw + t * yaw), pitch: mix(from.pitch, to.pitch, t) };
    shift(view, 0, (to.z - from.z) * (split ? Math.min(1, t / split) : 0));
    shift(view, (to.x - from.x) * (split < 1 ? Math.max(0, (t - split) / (1 - split)) : 0), 0);
    return view;
  };
}

export function shelfView(book) {
  const target = book.home.position;
  const x = target.x * .65 + room.shelfX * .35, z = .66;
  return { x, y: room.eye, z, yaw: Math.atan2(x - target.x, z - target.z) * .72,
    pitch: Math.atan2(clamp(target.y, .94, 1.28) - room.eye, z - target.z) };
}
