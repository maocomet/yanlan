import {
  BufferAttribute, BufferGeometry, CylinderGeometry, EdgesGeometry, ExtrudeGeometry, Group, LineSegments,
  BoxGeometry, Curve, Mesh, Shape, SphereGeometry, TorusKnotGeometry, TubeGeometry, Vector3,
} from 'three';
import { modelCatalog } from './catalog.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const factories = { pendulum: createPendulum, prism: createPrism, knot: createKnot,
  helicoid: createHelicoid, hyperboloid: createHyperboloid, spring: createSpring };
export const models = Object.fromEntries(Object.entries(modelCatalog).map(([key, data]) =>
  [key, { ...data, create: factories[key] }]));
const tau = Math.PI * 2;

function anchors(parent, points) {
  return points.map(values => {
    const anchor = new Group();
    anchor.position.set(...values);
    parent.add(anchor);
    return anchor;
  });
}

function parameterSurface(rows, columns, sample) {
  const vertices = [], indices = [];
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= columns; column++) {
      vertices.push(...sample(row / rows, column / columns));
      if (row === rows || column === columns) continue;
      const a = row * (columns + 1) + column, b = a + columns + 1;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(vertices), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function curveSegments(points, sample, count = 64) {
  for (let i = 0; i < count; i++) points.push(...sample(i / count), ...sample((i + 1) / count));
  return points;
}

function outline(sample, count = 96) {
  return Array.from({ length: count }, (_, i) => new Vector3(...sample(i / (count - 1))));
}

function sketchMesh(geometry, materials, joinCorners = false) {
  const mesh = new Mesh(geometry, materials.surface);
  let expanded = geometry;
  if (joinCorners) {
    const vertices = geometry.clone();
    vertices.deleteAttribute('normal');
    vertices.deleteAttribute('uv');
    expanded = mergeVertices(vertices);
    vertices.dispose();
    expanded.computeVertexNormals();
  }
  mesh.add(new Mesh(expanded, materials.hull));
  return mesh;
}

function lines(points, material) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(points), 3));
  return new LineSegments(geometry, material);
}

function createPendulum(materials) {
  const root = new Group();
  const pivot = new Group();
  const guidePoints = [];
  const pivotY = 1.03;
  const length = 1.88;
  const amplitude = 0.5;
  pivot.position.y = pivotY;
  root.add(pivot);

  const shaft = new Mesh(new CylinderGeometry(0.048, 0.048, 0.74, 12), materials.stroke);
  shaft.rotation.z = Math.PI / 2;
  shaft.position.y = pivotY;
  root.add(shaft);
  const pin = sketchMesh(new SphereGeometry(0.112, 16, 10), materials);
  pin.position.y = pivotY;
  root.add(pin);

  const wire = new Mesh(new CylinderGeometry(0.021, 0.024, length, 8), materials.stroke);
  wire.position.y = -length / 2;
  pivot.add(wire);
  const ball = sketchMesh(new SphereGeometry(0.38, 32, 20), materials);
  ball.position.y = -length;
  pivot.add(ball);

  // The guide traces the path of the center of the ball.
  for (let i = 0; i < 28; i++) {
    for (const step of [i, i + 0.56]) {
      const angle = (step / 28 * 2 - 1) * amplitude;
      guidePoints.push(Math.sin(angle) * length, pivotY - Math.cos(angle) * length, -0.035);
    }
  }
  const guide = lines(guidePoints, materials.guide);
  root.add(guide);

  return {
    root, guide,
    anchors: [
      ...anchors(root, [[-.37, pivotY, 0], [.37, pivotY, 0], [0, pivotY + .11, 0]]),
      ...anchors(pivot, [[0, -.40, 0], [0, -.88, 0], [0, -1.31, 0], [-.29, -length + .18, .12],
        [.26, -length + .19, .20], [0, -length - .32, .15]]),
    ],
    outline: outline(u => {
      if (u < .15) return [(u / .15 - .5) * .74, pivotY, 0];
      if (u < .52) return [0, pivotY - length * (u - .15) / .37, 0];
      const a = (u - .52) / .48 * tau;
      return [.38 * Math.cos(a), pivotY - length + .38 * Math.sin(a), 0];
    }),
    pose(seconds) {
      // The small-angle approximation with a fixed pivot and rod length.
      pivot.rotation.z = amplitude * Math.sin(seconds * (2 * Math.PI / 3.8) - 0.72);
    },
  };
}

function createPrism(materials) {
  const root = new Group(), spinner = new Group();
  const triangle = new Shape();
  triangle.moveTo(-0.94, -0.70);
  triangle.lineTo(0.94, -0.70);
  triangle.lineTo(0, 1.02);
  triangle.closePath();
  const geometry = new ExtrudeGeometry(triangle, { depth: 1.25, bevelEnabled: false });
  geometry.translate(0, 0, -0.625);
  spinner.add(sketchMesh(geometry, materials, true), prismEdges(geometry, materials.edge));
  root.add(spinner);

  // A few pen strokes suggest a ground shadow without a shadow-map pass.
  const strokes = [];
  for (let i = -7; i <= 7; i++) {
    const x = i * 0.128 + 0.18;
    const span = 0.35 * Math.sqrt(1 - (i / 8) ** 2);
    strokes.push(x - span * 0.58, -0.86, -span, x + span * 0.58, -0.86, span);
  }
  const guide = lines(strokes, materials.guide);
  root.add(guide);
  return {
    root, guide,
    anchors: anchors(spinner, [[-.94,-.7,.625], [0,1.02,.625], [.94,-.7,.625], [0,-.7,.625],
      [-.47,.16,.625], [.47,.16,.625], [0,1.02,-.625], [-.94,-.7,-.625], [.94,-.7,-.625]]),
    outline: outline(u => {
      const path = [[-.94,-.7,.625], [0,1.02,.625], [.94,-.7,.625], [-.94,-.7,.625], [-.94,-.7,-.625],
        [0,1.02,-.625], [0,1.02,.625], [.94,-.7,.625], [.94,-.7,-.625], [0,1.02,-.625], [-.94,-.7,-.625]];
      const position = u * (path.length - 1);
      const i = Math.min(Math.floor(position), path.length - 2);
      return path[i].map((a, axis) => a + (path[i + 1][axis] - a) * (position - i));
    }),
    pose(seconds) {
      spinner.rotation.set(-0.09, 0.67 * Math.sin(seconds * (2 * Math.PI / 8.6) - 0.25), 0.045);
    },
  };
}

// Like SketchOutline's hard-edge pass, stable offsets bow away from the solid and extend past corners.
function prismEdges(geometry, material) {
  const source = new EdgesGeometry(geometry, 28);
  const segments = source.getAttribute('position').array;
  const positions = [];
  const center = new Vector3(0, -0.20, 0);
  const a = new Vector3(), b = new Vector3(), along = new Vector3(), out = new Vector3();
  const side = new Vector3(), point = new Vector3();
  for (let i = 0; i < segments.length; i += 6) {
    a.fromArray(segments, i);
    b.fromArray(segments, i + 3);
    along.subVectors(b, a).normalize();
    out.copy(a).lerp(b, 0.5).sub(center);
    out.addScaledVector(along, -out.dot(along)).normalize();
    side.crossVectors(along, out);
    for (const offset of [0, 1]) {
      const phase = i * 1.03 + offset * 2.1;
      for (let step = 0; step <= 15; step++) {
        const t = step / 15;
        point.copy(a).lerp(b, t * (1.075 + offset * 0.014) - 0.030);
        point.addScaledVector(out, 0.008 + 0.009 * offset);
        point.addScaledVector(side, 0.014 * Math.sin(t * 8.1 + phase) + 0.005 * Math.sin(t * 21 + phase));
        if (step > 0) positions.push(point.x, point.y, point.z);
        if (step < 15) positions.push(point.x, point.y, point.z);
      }
    }
  }
  source.dispose();
  return lines(positions, material);
}

function createKnot(materials) {
  const root = new Group(), head = new Group();
  const radius = 0.77, tube = .16;
  const knot = new TorusKnotGeometry(radius, tube, 108, 9, 2, 3);
  root.add(head);
  head.add(sketchMesh(knot, materials));
  const point = u => {
    const angle = u * tau * 2;
    const r = radius * (1 + .5 * Math.cos(u * tau * 3));
    return [r * Math.cos(angle), r * Math.sin(angle), radius * .5 * Math.sin(u * tau * 3)];
  };
  return {
    root, anchors: anchors(head, Array.from({ length: 9 }, (_, i) => point((i + .25) / 9))),
    outline: outline(point), pose(t) { head.rotation.y = .24 * Math.sin(t * .55); },
  };
}

function createHelicoid(materials) {
  const root = new Group(), head = new Group();
  root.add(head);
  const point = (u, v) => {
    const a = u * tau * 1.42 - Math.PI * 1.42;
    const r = (v * 2 - 1) * .83;
    return [r * Math.cos(a), (2 * u - 1) * 1.03, r * Math.sin(a)];
  };
  const face = new Mesh(parameterSurface(64, 9, point), materials.sheet);
  const guides = [];
  for (const v of [0, .5, 1]) curveSegments(guides, u => point(u, v));
  for (let i = 0; i < 17; i++) guides.push(...point(i / 16, 0), ...point(i / 16, 1));
  head.add(face, lines(guides, materials.edge));
  return {
    root, anchors: anchors(head, Array.from({ length: 9 }, (_, i) => point((i + .2) / 8.5, i % 2))),
    outline: outline(u => point(u <= .5 ? u * 2 : (1 - u) * 2, u <= .5 ? 0 : 1)),
    pose(t) { head.rotation.y = .32 * Math.sin(t * .51); },
  };
}

function createHyperboloid(materials) {
  const root = new Group(), head = new Group();
  root.add(head);
  const point = (u, v) => {
    const y = (u * 2 - 1) * 1.02;
    const r = Math.hypot(.46, y * .72);
    return [r * Math.cos(v * tau), y, r * Math.sin(v * tau)];
  };
  const geometry = parameterSurface(18, 64, point);
  const guides = [];
  for (const u of [0, .5, 1]) curveSegments(guides, v => point(u, v));
  const slip = Math.atan(1.02 * .72 / .46) / Math.PI;
  for (let i = 0; i < 12; i++) {
    for (const direction of [-1, 1]) guides.push(...point(0, i / 12), ...point(1, i / 12 + slip * direction));
  }
  head.add(new Mesh(geometry, materials.sheet), lines(guides, materials.edge));
  const settings = [
    [1,.18], [1,.30], [1,.47], [.59,.04], [.54,.27], [.52,.49], [0,.13], [0,.31], [0,.43],
  ];
  return {
    root, anchors: anchors(head, settings.map(([u, v]) => point(u, v))),
    outline: outline(u => point(u < .49 ? 1 : 0, u < .49 ? u * 2 : (1 - u) * 2)),
    pose(t) { head.rotation.y = .34 * Math.sin(t * .48); },
  };
}

function createSpring(materials) {
  const root = new Group(), moving = new Group(), mass = new Group();
  root.add(moving, mass);
  const point = t => [.43 * Math.cos(t * tau * 6), -1.53 * t, .43 * Math.sin(t * tau * 6)];
  class Coil extends Curve {
    getPoint(t, target = new Vector3()) { return target.set(...point(t)); }
  }
  moving.position.y = .96;
  moving.add(sketchMesh(new TubeGeometry(new Coil(), 126, .037, 7, false), materials));
  mass.add(sketchMesh(new BoxGeometry(.63, .43, .60), materials, true));
  const beam = new Mesh(new BoxGeometry(1.05, .09, .33), materials.stroke);
  beam.position.y = .99;
  root.add(beam);
  return {
    root, anchors: [
      ...anchors(root, [[-.46, 1.035, .16], [.45, 1.035, .16]]),
      ...anchors(moving, [.05,.22,.43,.62,.80].map(point)),
      ...anchors(mass, [[-.28,-.12,.3], [.29,-.12,.3]]),
    ],
    outline: outline(t => { const [x,y,z] = point(t); return [x, y + .96, z]; }),
    pose(t) {
      const stretch = .95 + .19 * Math.sin(t * tau / 3.5 - .24);
      moving.scale.y = stretch;
      mass.position.y = .76 - 1.53 * stretch;
    },
  };
}
