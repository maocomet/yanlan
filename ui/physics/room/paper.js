import { BufferGeometry, BufferAttribute, Float32BufferAttribute, DynamicDrawUsage, LineSegments, Mesh } from 'three';

const blend = (a, b, t) => a + (b - a) * t;

function positionBuffer(size) {
  const geometry = new BufferGeometry();
  const attribute = new BufferAttribute(new Float32Array(size * 3), 3).setUsage(DynamicDrawUsage);
  geometry.setAttribute('position', attribute);
  return { geometry, attribute };
}

export function patch(parent, material, solid = false, face) {
  const samples = face === 'leaf' ? 20 : 16;
  const heights = face === 'leaf' ? 6 : 1;
  const rows = heights + 1, columns = samples + 1;
  const count = rows * columns;
  const { geometry, attribute } = positionBuffer(solid ? 2 * count : count);
  const paperCoordinates = [];
  for (let layer = 0; layer < (solid ? 2 : 1); layer++) {
    for (let row = 0; row <= heights; row++) {
      for (let column = 0; column <= samples; column++) {
        paperCoordinates.push(column / samples, row / heights);
      }
    }
  }
  geometry.setAttribute('studyPaper', new Float32BufferAttribute(paperCoordinates, 2));
  const indices = [];
  const cell = (a, b, c, d) => indices.push(a, b, d, b, c, d);
  for (let layer = 0; layer < (solid ? 2 : 1); layer++) {
    for (let row = 0; row < heights; row++) {
      for (let column = 0; column < samples; column++) {
        const a = layer * count + row * columns + column;
        cell(a, a + 1, a + columns + 1, a + columns);
      }
    }
  }
  if (solid) {
    for (let i = 0; i < samples; i++) {
      for (const row of [0, heights]) {
        const a = row * columns + i;
        cell(a, a + 1, count + a + 1, count + a);
      }
    }
    for (let i = 0; i < heights; i++) {
      for (const column of [0, samples]) {
        const a = i * columns + column;
        cell(a, a + columns, count + a + columns, count + a);
      }
    }
  }
  geometry.setIndex(indices);
  const mesh = new Mesh(geometry, material);
  mesh.userData.studyFace = face;
  parent.add(mesh);
  return {
    mesh, attribute,
    update(point) {
      let i = 0;
      for (let layer = 0; layer < (solid ? 2 : 1); layer++) {
        for (let row = 0; row <= heights; row++) {
          for (let column = 0; column <= samples; column++) {
            attribute.setXYZ(i++, ...point(column / samples, row / heights, layer));
          }
        }
      }
      attribute.needsUpdate = true;
      geometry.computeBoundingSphere();
    },
  };
}

export function strokes(parent, material, traces, rate = 12) {
  const { geometry, attribute } = positionBuffer(traces.length * rate * 2);
  const lines = new LineSegments(geometry, material);
  parent.add(lines);
  return {
    lines,
    update(point) {
      let i = 0;
      for (const [u0, v0, u1, v1, level] of traces) {
        for (let step = 0; step < rate; step++) {
          const a = step / rate, b = (step + 1) / rate;
          attribute.setXYZ(i++, ...point(blend(u0, u1, a), blend(v0, v1, a), level));
          attribute.setXYZ(i++, ...point(blend(u0, u1, b), blend(v0, v1, b), level));
        }
      }
      attribute.needsUpdate = true;
      geometry.computeBoundingSphere();
    },
  };
}

export const contour = [[0, 0, 1, 0, 0], [0, 1, 1, 1, 0], [1, 0, 1, 1, 0]];
export const layers = [.12, .32, .51, .69, .85].flatMap(d =>
  [[1, 0, 1, 1, d], [.08, 0, 1, 0, d], [.08, 1, 1, 1, d]]);
export function inkLines(variant) {
  return Array.from({ length: 11 }, (_, line) => {
    const y = .76 - line * .048;
    const length = line === 0 ? .38 : [.63, .58, .68, .51, .61][(line + variant) % 5];
    return [.17, y, .17 + length, y, 0];
  });
}
