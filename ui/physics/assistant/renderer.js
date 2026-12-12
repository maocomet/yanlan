import {
  BufferAttribute, BufferGeometry, Color, DoubleSide, DynamicDrawUsage, Line, LineSegments, LineBasicMaterial,
  MeshBasicMaterial, OrthographicCamera, Scene, Vector3, WebGLRenderer,
} from 'three';
import { models } from './models.js';
import { createSketchMaterials } from './sketch-material.js';

const palettes = {
  chalk: { background: '#0e0f0f', paper: '#2c2e2d', ink: '#d1d1c5', edge: '#e5e2d4', guide: '#646761' },
  ink: { background: '#ede6d5', paper: '#e2d7bd', ink: '#514637', edge: '#302922', guide: '#8f8473' },
  space: { background: '#000', paper: '#252727', ink: '#d4d4d1', edge: '#e7e7e3', guide: '#676767' },
};
const ramp = (start, end, t) => Math.max(0, Math.min(1, (t - start) / (end - start)));

function dynamicLine(count, segments, color) {
  const geometry = new BufferGeometry();
  const buffer = new BufferAttribute(new Float32Array(count * 3), 3).setUsage(DynamicDrawUsage);
  geometry.setAttribute('position', buffer);
  const material = new LineBasicMaterial({ color, transparent: true, depthWrite: false });
  const object = segments ? new LineSegments(geometry, material) : new Line(geometry, material);
  object.frustumCulled = false;
  return { geometry, buffer, material, object };
}

export function createRenderer(canvas, { transparent = false } = {}) {
  const context = canvas.getContext('webgl2', {
    alpha: transparent, antialias: true, powerPreference: 'low-power',
  });
  if (!context) return null;
  const renderer = new WebGLRenderer({ canvas, context, alpha: transparent });
  const coarse = matchMedia('(pointer: coarse)');
  const scene = new Scene();
  const camera = new OrthographicCamera(-2, 2, 2, -2, .1, 24);
  const focusPoint = new Vector3(), value = new Vector3(), target = new Vector3();
  const eye = new Vector3(), unprojected = new Vector3();
  if (!transparent) scene.background = new Color();
  const materials = {
    ...createSketchMaterials(),
    stroke: new MeshBasicMaterial(),
    edge: new LineBasicMaterial(),
    guide: new LineBasicMaterial(),
  };
  materials.sheet = materials.surface.clone();
  materials.sheet.uniforms = materials.surface.uniforms;
  materials.sheet.side = DoubleSide;
  const inkBridge = dynamicLine(321, false, '#eeeeee');
  const plane = dynamicLine(256, true, '#646464');
  scene.add(inkBridge.object, plane.object);
  let current, broadSurface, pixelRatio = 0, canvasWidth = 0, canvasHeight = 0;
  let width = 0, height = 0;

  function disposeModel() {
    if (!current) return;
    const geometries = new Set();
    current.root.traverse(object => { if (object.geometry) geometries.add(object.geometry); });
    for (const geometry of geometries) geometry.dispose();
    current.root.removeFromParent();
  }

  function view(input, out, z = 0) {
    return out.set(input[0] / width * 2 - 1, 1 - input[1] / height * 2, z).unproject(camera);
  }

  function bridge(transition, navigation) {
    inkBridge.object.visible = plane.object.visible = Boolean(transition);
    if (!transition) return 1;
    const { progress, points, grid, center } = transition;
    const n = Math.min(points.length, inkBridge.buffer.count);
    const tilt = ramp(0, navigation ? .53 : .88, progress) * 1.19;
    const curl = (navigation ? ramp(.04, .49, progress) : ramp(.11, .90, progress));
    const { elements } = camera.matrixWorld;
    const zPlane = (6 - camera.near) / (camera.far - camera.near) * 2 - 1;
    view(center, target, zPlane);
    function tilted(input, out) {
      view(input, out, zPlane);
      const dx = input[0] - center[0], dy = input[1] - center[1];
      const scale = (camera.top - camera.bottom) / height;
      const y = -dy * scale;
      const depth = y * Math.sin(tilt) + dx * scale * .23 * Math.sin(tilt);
      const lift = y * (Math.cos(tilt) - 1);
      out.x += elements[4] * lift + elements[8] * depth;
      out.y += elements[5] * lift + elements[9] * depth;
      out.z += elements[6] * lift + elements[10] * depth;
      return out;
    }
    for (let i = 0; i < n; i++) {
      tilted(points[i], value);
      const index = Math.round(i / (n - 1) * (current.outline.length - 1));
      value.lerp(current.outline[index], curl);
      inkBridge.buffer.setXYZ(i, value.x, value.y, value.z);
    }
    inkBridge.buffer.needsUpdate = true;
    inkBridge.geometry.setDrawRange(0, n);
    inkBridge.material.opacity = 1 - (navigation ? ramp(.47, .90, progress) : ramp(.63, .98, progress));
    const count = Math.min(grid.length, plane.buffer.count);
    for (let i = 0; i < count; i++) {
      tilted(grid[i], value);
      value.lerp(target, progress * .56);
      plane.buffer.setXYZ(i, value.x, value.y, value.z);
    }
    plane.buffer.needsUpdate = true;
    plane.geometry.setDrawRange(0, count);
    plane.material.opacity = .68 * (1 - ramp(.08, .84, progress));
    return navigation ? ramp(.37, .995, progress) : ramp(.47, .95, progress);
  }

  const api = {
    resize(w, h, navigation = false) {
      const limit = navigation && broadSurface && coarse.matches ? 330000 : 470000;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(limit / (w * h)));
      if (w === canvasWidth && h === canvasHeight && dpr === pixelRatio) return;
      canvasWidth = w; canvasHeight = h; pixelRatio = dpr;
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
    },
    setPalette(key) {
      const { background, paper, ink, edge, guide } = palettes[key];
      scene.background?.set(background);
      materials.surface.uniforms.paper.value.set(paper);
      materials.surface.uniforms.ink.value.set(ink);
      materials.hull.uniforms.edge.value.set(edge);
      materials.stroke.color.set(edge);
      materials.edge.color.set(edge);
      materials.guide.color.set(guide);
    },
    setModel(key) {
      disposeModel();
      current = models[key].create(materials);
      broadSurface = ['knot', 'helicoid', 'hyperboloid'].includes(key);
      current.pose(0);
      scene.add(current.root);
    },
    draw({ width: w, height: h, yaw, pitch, zoom = 1, seconds, portrait = false,
      navigation = false, anchor = -1, anchorMix = 0, offset = [0, 0], transition }) {
      width = w; height = h;
      const span = navigation ? 1.55 * Math.max(1, (h - 145) / Math.min(w, 620)) : (portrait ? 1.50 : 1.65);
      const halfHeight = span / zoom;
      const halfWidth = halfHeight * width / height;
      camera.top = halfHeight + offset[1];
      camera.bottom = -halfHeight + offset[1];
      camera.right = halfWidth + offset[0];
      camera.left = -halfWidth + offset[0];
      current.pose(seconds);
      current.root.updateMatrixWorld(true);
      if (anchor >= 0) current.anchors[anchor].getWorldPosition(focusPoint).multiplyScalar(anchorMix);
      else focusPoint.set(0, 0, 0);
      eye.set(6 * Math.sin(yaw) * Math.cos(pitch), 6 * Math.sin(pitch), 6 * Math.cos(yaw) * Math.cos(pitch));
      camera.position.copy(eye).add(focusPoint);
      camera.lookAt(focusPoint);
      camera.updateMatrixWorld();
      camera.updateProjectionMatrix();
      const reveal = bridge(transition, navigation);
      current.root.visible = reveal > 0;
      if (current.guide) current.guide.visible = !portrait && reveal > .83;
      materials.surface.uniforms.reveal.value = reveal;
      materials.surface.uniforms.compact.value = navigation && broadSurface;
      materials.hull.visible = materials.stroke.visible = materials.edge.visible = reveal > .74;
      renderer.setViewport(0, 0, width, height);
      const dpr = renderer.getPixelRatio();
      materials.hull.uniforms.resolution.value.set(Math.round(width * dpr), Math.round(height * dpr));
      materials.hull.uniforms.width.value = (portrait ? 1.18 : 1.6) * dpr;
      renderer.render(scene, camera);
      return dpr;
    },
    preheat() {
      api.resize(64, 64, true);
      const view = { width: 64, height: 64, yaw: .2, pitch: .1, seconds: 0, navigation: true };
      api.draw(view);
      api.draw({ ...view, transition: { progress: .45, points: [[8, 32], [56, 32]], grid: [[8, 16], [56, 16]], center: [32, 32] } });
    },
    projectAnchors() {
      return current.anchors.map(anchor => {
        anchor.getWorldPosition(value);
        value.project(camera);
        return [(value.x + 1) * width / 2, (1 - value.y) * height / 2, value.z];
      });
    },
    dispose() {
      disposeModel();
      for (const material of Object.values(materials)) material.dispose();
      for (const { geometry, material } of [inkBridge, plane]) { geometry.dispose(); material.dispose(); }
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
  return api;
}
