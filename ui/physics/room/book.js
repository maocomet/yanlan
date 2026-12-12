import { Group, Mesh, BoxGeometry, Vector3 } from 'three';
import { contour, inkLines, layers, patch, strokes } from './paper.js';
import { titlePatch } from './titles.js';

const mix = (a, b, t) => a + (b - a) * t;
const pointVector = values => new Vector3(...values);
const lift = u => Math.sin(Math.PI * u);
const boundDip = .028;

export function addBook({ parent, id, title, x, y, z, width, height, thickness, variant, materials, entry, catalogMaterial }) {
  const root = new Group();
  const spine = new Group();
  const pick = new Mesh(new BoxGeometry(width + .035, height + .026, thickness + .044), materials.pick);
  pick.position.x = width / 2 - .008;
  root.add(spine, pick);
  const cover = materials.spines[variant % materials.spines.length];
  const web = patch(root, cover, false, 'binding');
  const spineTitle = entry && titlePatch(root, catalogMaterial, variant, true);
  const coverTitle = entry && titlePatch(root, catalogMaterial, variant, false);
  const spineMarks = strokes(root, materials.bookEdge,
    [[0, 0, 0, 1, 0], [1, 0, 1, 1, 0], [.12, .22, .88, .22, 0], [.12, .78, .88, .78, 0]]);
  const faces = {};
  for (const side of ['left', 'right']) {
    faces[side] = {
      cover: patch(root, cover, true, side),
      contour: strokes(root, materials.bookEdge, contour),
      block: patch(root, materials.page, true, side),
      layers: strokes(root, materials.pageEdge, layers, 10),
      ink: strokes(root, materials.ink, inkLines(variant + (side === 'left' ? 1 : 0))),
    };
  }
  const leaf = patch(root, materials.leaf, false, 'leaf');
  const leafEdge = strokes(root, materials.pageEdge, contour);
  const twoSidedInk = inkLines(variant + 2).flatMap(trace =>
    [-.0024, .0024].map(level => [...trace.slice(0, 4), level]));
  const leafMarks = strokes(root, materials.ink, twoSidedInk);
  const activeMeshes = [web.mesh, leaf.mesh, ...Object.values(faces).flatMap(side => [side.cover.mesh, side.block.mesh])];
  let opening = -1, sheet = -1;
  const frames = {};
  let sheetPoint;

  function wing(side, open, paper) {
    const left = side === 'left', sign = left ? -1 : 1;
    const turn = open * (left ? Math.PI - .105 : .105);
    const c = Math.cos(turn), s = Math.sin(turn);
    const x0 = (left ? -.004 : .004) * open;
    const z0 = mix(sign * -thickness / 2, -boundDip, open);
    const stacked = mix(thickness * .5 - .011, .028 + (left ? paper : 1 - paper) * .004, open);
    const yAt = (v, cover) => (v - .5) * (height + (cover ? .016 : -.026));
    function surface(u, v, depth, isCover) {
      const d = u * (width + (isCover ? .010 : -.016));
      const curve = isCover ? 0 : open * (.021 * lift(u) + .006 * lift(u * .53)) * depth;
      const offset = sign * (isCover ? depth : .004 + (stacked - .004) * depth + curve);
      return [x0 + c * d - s * offset, yAt(v, isCover), z0 + s * d + c * offset];
    }
    return { turn, center: [x0, 0, z0], surface };
  }

  function fold(open, paper = 0) {
    if (open === opening && paper === sheet) return;
    opening = open;
    sheet = paper;
    for (const side of ['left', 'right']) {
      const parts = faces[side];
      const frame = frames[side] = wing(side, open, paper);
      const coverPoint = (u, v, layer) => frame.surface(u, v, -.009 + layer * .011, true);
      const pagePoint = (u, v, layer) => frame.surface(u, v, 1 - layer, false);
      parts.cover.update(coverPoint);
      if (side === 'left') coverTitle?.update((u, v) => frame.surface(.14 + u * .72, .12 + v * .76, -.012, true));
      parts.contour.update(coverPoint);
      parts.block.update(pagePoint);
      parts.layers.update((u, v, layer) => {
        const point = pagePoint(u, v, layer);
        point[0] += Math.cos(frame.turn) * .0008;
        point[1] += v < .01 ? -.0008 : v > .99 ? .0008 : 0;
        return point;
      });
      parts.ink.update((u, v) => {
        const shifted = side === 'right' ? v + paper * .011 : v - paper * .009;
        const point = pagePoint(u, shifted, 0);
        point[2] += .0015 * (side === 'right' || open > .54 ? 1 : -1);
        return point;
      });
    }

    function binding(u, v, trim = 0) {
      const a = frames.left.center, b = frames.right.center;
      return [mix(a[0], b[0], u) - .021 * (1 - open) * lift(u) - trim * (1 - open),
        (v - .5) * (height + .016), mix(a[2], b[2], u) - .018 * open * lift(u) - trim * open];
    }
    web.update(binding);
    spineTitle?.update((u, v) => {
      const point = binding(.15 + u * .70, .07 + v * .86);
      point[0] -= .0028 * (1 - open);
      point[2] -= .0028 * open;
      return point;
    });
    spineMarks.update((u, v) => binding(u, v, .001));

    const bending = open > .94 && paper > .0001 && paper < .9999;
    leaf.mesh.visible = leafEdge.lines.visible = leafMarks.lines.visible = bending;
    if (!bending) return;
    const right = frames.right, left = frames.left;
    const arch = Math.sin(Math.PI * paper);
    sheetPoint = (u, v, raised = 0) => {
      const first = right.surface(0, v, 1, false), last = left.surface(0, v, 1, false);
      const wave = .96 * arch;
      const start = mix(right.turn, left.turn, paper) - wave * (.27 + v * .23);
      const mean = start + wave * u / 2;
      const length = (width - .016) * u * (wave ? Math.sin(wave * u / 2) / (wave * u / 2 || 1) : 1);
      const reach = u === 0 ? 0 : length;
      const rise = mix(right.surface(u, v, 1, false)[2] - first[2] - Math.sin(right.turn) * (width - .016) * u,
        left.surface(u, v, 1, false)[2] - last[2] - Math.sin(left.turn) * (width - .016) * u, paper);
      return [mix(first[0], last[0], paper) + reach * Math.cos(mean) - raised * Math.sin(mean),
        first[1] + .012 * arch * u * u * (v - .28),
        mix(first[2], last[2], paper) + .002 + reach * Math.sin(mean) + (1 - arch * .80) * rise + raised * Math.cos(mean)];
    };
    leaf.update(sheetPoint);
    leafEdge.update(sheetPoint);
    leafMarks.update(sheetPoint);
  }

  root.position.set(x, y + height / 2, z);
  root.rotation.y = Math.PI / 2;
  spine.position.x = -.012;
  parent.add(root);
  fold(0);

  return {
    id, title, kind: entry?.kind ?? 'book', entry, slot: variant, root, pick, spine, width, height, thickness, meshes: activeMeshes,
    home: { parent, position: root.position.clone(), rotation: root.quaternion.clone(), scale: root.scale.clone() },
    fold,
    pagePoint(side, u, v) { return pointVector(frames[side].surface(u, v, 1, false)); },
    metrics() {
      const innerLeft = frames.left.surface(0, .5, 1, false);
      const innerRight = frames.right.surface(0, .5, 1, false);
      const bend = leaf.mesh.visible ? [0, .5, 1].map(u => sheetPoint(u, .48)) : [];
      return { opening, sheet, innerLeft, innerRight, bend,
        bindingZ: web.attribute.getZ(0), coverTurns: [frames.left.turn, frames.right.turn] };
    },
    restore() {
      if (root.parent !== parent) parent.add(root);
      root.position.copy(this.home.position);
      root.quaternion.copy(this.home.rotation);
      root.scale.copy(this.home.scale);
      fold(0);
    },
  };
}
