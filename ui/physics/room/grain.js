import { DataTexture, NearestFilter, RedFormat, RepeatWrapping } from 'three';

const side = 32;
const area = side * side;
const mask = side - 1;
const half = area / 2;

// Rank a toroidal half-tone mask by removing dense dots and filling the empty spaces.
// The seed only breaks ties and never depends on time or camera state.
function makeRanks() {
  const kernel = [];
  for (let y = -4; y <= 4; y++) {
    for (let x = -4; x <= 4; x++) kernel.push([x, y, Math.exp(-(x * x + y * y) / 3.7)]);
  }
  let seed = 0x270c94bf;
  function random() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  }
  const tie = Float64Array.from({ length: area }, () => random() * .00001);
  const order = Array.from({ length: area }, (_, i) => i).sort((a, b) => tie[a] - tie[b]);
  const placed = new Uint8Array(area);
  const density = Float64Array.from(tie);
  function place(index, sign) {
    placed[index] = Number(sign > 0);
    const x = index & mask, y = index >> 5;
    for (const [dx, dy, weight] of kernel) density[((y + dy) & mask) * side + ((x + dx) & mask)] += sign * weight;
  }
  function extreme(occupied) {
    let best = -1;
    for (let i = 0; i < area; i++) {
      if (placed[i] !== occupied) continue;
      if (best < 0 || (occupied ? density[i] > density[best] : density[i] < density[best])) best = i;
    }
    return best;
  }
  for (const index of order.slice(0, half)) place(index, 1);
  for (let i = 0; i < half * 2; i++) {
    const largest = extreme(1);
    place(largest, -1);
    const smallest = extreme(0);
    place(smallest, 1);
    if (largest === smallest) break;
  }
  const stable = placed.slice();
  const weights = density.slice();
  const ranks = new Uint8Array(area);
  for (let i = half - 1; i >= 0; i--) {
    const index = extreme(1);
    ranks[index] = Math.floor(i * 256 / area);
    place(index, -1);
  }
  placed.set(stable);
  density.set(weights);
  for (let i = half; i < area; i++) {
    const index = extreme(0);
    ranks[index] = Math.floor(i * 256 / area);
    place(index, 1);
  }
  return ranks;
}

let ranks;
export function studyGrain() {
  ranks ??= makeRanks();
  const texture = new DataTexture(ranks, side, side, RedFormat);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.minFilter = texture.magFilter = NearestFilter;
  texture.needsUpdate = true;
  return texture;
}
