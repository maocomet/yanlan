import { Group, LineSegments, Mesh } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// The fixed objects still own their geometry and transforms for raycasting.
// Merge their visual copies by material to avoid resubmitting each book part on every frame.
export function batch(roots) {
  const entries = new Map();
  for (const root of roots) {
    root.updateWorldMatrix(true, true);
    root.traverse(object => {
      const { geometry, material } = object;
      if (!object.visible || !geometry || !material?.visible) return;
      if (!entries.has(material)) entries.set(material, { parts: [], lines: object.isLineSegments });
      entries.get(material).parts.push(geometry.clone().applyMatrix4(object.matrixWorld));
    });
  }
  const model = new Group();
  for (const [material, { parts, lines }] of entries) {
    const geometry = mergeGeometries(parts);
    parts.forEach(part => part.dispose());
    model.add(lines ? new LineSegments(geometry, material) : new Mesh(geometry, material));
  }
  return {
    model,
    dispose() {
      model.removeFromParent();
      model.children.forEach(object => object.geometry.dispose());
    },
  };
}
