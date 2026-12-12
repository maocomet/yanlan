const tau = 2 * Math.PI;
const fromX = (formula, evaluate) => ({
  formula,
  point(t) {
    const x = 11.6 * t - 5.8;
    return [x, evaluate(x)];
  },
});
const polar = (formula, angle, radius, closed = false) => ({
  formula,
  closed,
  point(t) {
    const a = angle * t;
    const r = radius(a);
    return [-r * Math.cos(a), r * Math.sin(a)];
  },
});

// Closed curves start at the left seam and travel upward. The duplicated
// endpoint lets an open path meet that seam without switching SVG commands.
export const curves = {
  home: fromX('y = 1.15 sin x + 0.58 sin 2x', x => 1.15 * Math.sin(x) + 0.58 * Math.sin(2 * x)),
  partners: fromX('e^(−x²/8) cos 3x', x => Math.exp(-x * x / 8) * Math.cos(3 * x)),
  spectrum: fromX('ℱ[g](ω) = √(2π) [e^(−2(ω−3)²) + e^(−2(ω+3)²)]', w =>
    Math.sqrt(2 * Math.PI) * (Math.exp(-2 * (w - 3) ** 2) + Math.exp(-2 * (w + 3) ** 2))),
  chat: fromX('s₁ = 1.7 e^(−x²/9) cos 2.8x', x => 1.7 * Math.exp(-x * x / 9) * Math.cos(2.8 * x)),
  combined: fromX('s₁ + s₂, s₂ = 0.65 e^(−x²/9) sin 5.6x', x =>
    Math.exp(-x * x / 9) * (1.7 * Math.cos(2.8 * x) + .65 * Math.sin(5.6 * x))),
  settings: polar('r = 2.8 e<sup>−0.17t</sup>, θ = π − t', 2 * tau, t => 2.8 * Math.exp(-0.17 * t)),
  appearance: polar('r = 2.7 cos 5t, θ = π − t', Math.PI, t => 2.7 * Math.cos(5 * t), true),
  diagnostics: fromX('y = 1.95 e<sup>−0.26u</sup> cos 2.8u, u = x + 5.8', x => {
    const u = x + 5.8;
    return 1.95 * Math.exp(-0.26 * u) * Math.cos(2.8 * u);
  }),
  reading: {
    formula: 'x = −3.1 cos t, y = 1.75 sin t',
    closed: true,
    point: t => [-3.1 * Math.cos(tau * t), 1.75 * Math.sin(tau * t)],
  },
  detail: fromX('y = 1.1 sin 1.4x', x => 1.1 * Math.sin(1.4 * x)),
};

export const sampleCount = 321;

// Sample densely first, then place the same number of vertices at equal arc
// length intervals on every curve. Keep the seam and orientation deterministic
// so any pair can be interpolated in either direction.
export function sampleCurve({ point, closed }) {
  const steps = 1600;
  const base = Array.from({ length: steps + 1 }, (_, i) => point(i / steps));
  if (closed) base[steps] = base[0];
  const lengths = [0];
  for (let i = 1; i <= steps; i++) {
    const [x, y] = base[i];
    const [prevX, prevY] = base[i - 1];
    lengths.push(lengths[i - 1] + Math.hypot(x - prevX, y - prevY));
  }
  let segment = 1;
  return Array.from({ length: sampleCount }, (_, i) => {
    if (i === 0) return base[0];
    if (i === sampleCount - 1) return base[steps];
    const distance = lengths[steps] * i / (sampleCount - 1);
    while (lengths[segment] < distance) segment++;
    const fraction = (distance - lengths[segment - 1]) / (lengths[segment] - lengths[segment - 1]);
    return base[segment - 1].map((value, axis) => mix(value, base[segment][axis], fraction));
  });
}

export const mix = (a, b, t) => a + (b - a) * t;
