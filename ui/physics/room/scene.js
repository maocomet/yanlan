import {
  BoxGeometry, Color, EdgesGeometry, Euler, Group, LineSegments, Mesh,
  PerspectiveCamera, Raycaster, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { batch } from './batch.js';
import { addBook } from './book.js';
import { studyMaterials } from './paint.js';
import { createStudyStyle, touchPrintPixels } from './style.js';
import { makeTitles } from './titles.js';

import { room } from './locomotion.js';

const titles = [
  '石阶记录', '远岸来信', '纸船测绘', '松林索引',
  '晚风草稿', '雾灯观测册', '白昼航线', '潮汐札记',
  '冬日标本', '云层笔记', '沿河散步', '夜间地形',
];
const cameraEuler = new Euler(0, 0, 0, 'YXZ');
export function createScene(canvas, { style = 'print', anchor = 'surface', catalog, furnished = false } = {}) {
  const context = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'low-power' });
  if (!context) return null;
  const renderer = new WebGLRenderer({ canvas, context });
  const coarse = matchMedia('(pointer: coarse)');
  const world = new Scene();
  world.background = new Color('#111111');
  const camera = new PerspectiveCamera(room.fov, 1, .06, 26);
  const ray = new Raycaster();
  const click = new Vector2();
  const projection = new Vector3();
  const geometries = new Set();
  const materials = studyMaterials();
  const styling = createStudyStyle(materials, anchor);
  function box(parent, dimensions, position, material, line) {
    const geometry = new BoxGeometry(...dimensions);
    geometries.add(geometry);
    const mesh = new Mesh(geometry, material);
    mesh.position.set(...position);
    parent.add(mesh);
    if (line) {
      const edges = new EdgesGeometry(geometry);
      geometries.add(edges);
      mesh.add(new LineSegments(edges, line));
    }
    return mesh;
  }

  const { left, right, back, front, ceiling } = room.walls;
  const span = right - left, depth = front - back, middle = (front + back) / 2;
  const border = .065;
  box(world, [span, .052, depth], [0, -.026, middle], materials.floor, materials.floorEdge);
  box(world, [span, .06, depth], [0, ceiling + .03, middle], materials.ceiling, materials.wallEdge);
  for (const [side, z] of [[-1, back], [1, front]]) {
    box(world, [span, ceiling, border], [0, ceiling / 2, z + side * border / 2], materials.wall, materials.wallEdge);
    box(world, [span, .076, .026], [0, .038, z - side * .013], materials.board, materials.wallEdge);
  }
  for (const [side, x] of [[-1, left], [1, right]]) {
    box(world, [border, ceiling, depth], [x + side * border / 2, ceiling / 2, middle], materials.sideWall, materials.wallEdge);
    box(world, [.026, .076, depth], [x - side * .013, .038, middle], materials.board, materials.wallEdge);
  }

  const shelf = new Group(), desk = new Group(), shelfBooks = new Group();
  world.add(shelf, desk, shelfBooks);
  const shelfParts = [];
  const centerZ = -2.38;
  shelfParts.push(box(shelf, [room.shelfWidth, 1.83, .03], [room.shelfX, 1.105, -2.595], materials.back));
  for (const x of [room.shelfX - .80, room.shelfX + .80])
    shelfParts.push(box(shelf, [.046, 2.06, .42], [x, 1.03, centerZ], materials.board, materials.woodEdge));
  for (const y of [...room.shelves, 2.02])
    shelfParts.push(box(shelf, [room.shelfWidth, .045, .42], [room.shelfX, y, centerZ], materials.board, materials.woodEdge));

  const deskParts = [box(desk, [1.48, .065, .72], [room.deskX, .755, -2.17], materials.wood, materials.woodEdge)];
  for (const x of [room.deskX - .64, room.deskX + .64]) {
    for (const z of [-2.46, -1.88]) deskParts.push(box(desk, [.065, .725, .068], [x, .36, z], materials.board, materials.woodEdge));
  }

  const slots = room.shelves.flatMap((y, row) => [-.54, -.19, .16, .51].map((offset, column) => {
    const i = row * 4 + column;
    return {
      x: room.shelfX + offset + (row % 2) * .03, y: y + .035, z: room.shelfFront - .084,
      width: [.31, .28, .33, .29][(i + row) % 4], height: [.38, .42, .34, .39][(i + row) % 4],
      thickness: [.14, .18, .16, .195][(i + row) % 4], variant: i,
    };
  }));
  const books = [];
  const targets = new Map([
    ...shelfParts.map(part => [part, 'shelf']), ...deskParts.map(part => [part, 'desk']),
  ]);
  const details = new Group(), door = new Group();
  const physical = new Map();
  function addAction(name, mesh) {
    targets.set(mesh, name);
    physical.set(name, mesh);
  }
  if (furnished) {
    const x = -.02, z = front - .075;
    for (const edge of [-.57, .57]) box(details, [.095, 2.16, .14], [x + edge, 1.08, z], materials.wood, materials.bookEdge);
    box(details, [1.22, .105, .14], [x, 2.16, z], materials.wood, materials.bookEdge);
    door.position.set(x + .52, 0, z);
    details.add(door);
    addAction('door', box(door, [1.04, 2.09, .08], [-.52, 1.05, 0], materials.sideWall, materials.bookEdge));
    for (const y of [.56, 1.59]) {
      targets.set(box(door, [.87, .82, .035], [-.52, y, -.045], materials.sideWall, materials.bookEdge), 'door');
    }
    targets.set(box(door, [.09, .15, .032], [-.88, 1.03, -.063], materials.sideWall, materials.bookEdge), 'door');
    targets.set(box(door, [.17, .036, .075], [-.845, 1.03, -.10], materials.wood, materials.bookEdge), 'door');
    for (const [name, offset] of [['shelf-previous', -.51], ['shelf-refresh', 0], ['shelf-next', .51]]) {
      const tab = new Group(), facing = room.shelfFront + .045;
      tab.position.set(room.shelfX + offset, 1.995, facing);
      details.add(tab);
      addAction(name, box(tab, [.34, .13, .055], [0, 0, 0], materials.board, materials.woodEdge));
      if (offset) {
        for (const dy of [-.027, .027]) {
          const bar = box(tab, [.115, .018, .012], [0, dy, .035], materials.wood, materials.bookEdge);
          bar.rotation.z = Math.sign(offset) * -Math.sign(dy) * .54;
        }
      } else {
        for (const dx of [-.037, .037]) box(tab, [.025, .064, .012], [dx, 0, .036], materials.wood, materials.bookEdge);
        box(tab, [.099, .018, .012], [0, -.034, .036], materials.wood, materials.bookEdge);
      }
    }
    world.add(details);
  }
  const titleCache = new Map();
  let titlesAtlas;
  const fixed = world.children.filter(group => group !== shelfBooks && group !== details);
  const furniture = batch(fixed);
  fixed.forEach(item => { item.visible = false; });
  world.add(furniture.model);

  let bookBatch, movingBook;
  function syncBooks(moving) {
    if (bookBatch && movingBook === moving) return;
    bookBatch?.dispose();
    styling.apply(movingBook?.root, 'lines');
    movingBook = moving;
    for (const book of books) book.root.visible = book === moving;
    bookBatch = batch(books.filter(book => book !== moving).map(book => book.root));
    world.add(bookBatch.model);
    styling.apply(bookBatch.model, style);
    styling.apply(movingBook?.root, style);
  }
  function setCatalog(entries) {
    if (movingBook) return false;
    bookBatch?.dispose();
    bookBatch = null;
    for (const book of books.splice(0)) {
      targets.delete(book.pick);
      book.root.removeFromParent();
      book.root.traverse(object => {
        if (object.geometry) {
          object.geometry.dispose();
          geometries.delete(object.geometry);
        }
      });
    }
    titlesAtlas?.dispose();
    titlesAtlas = entries?.length ? makeTitles(entries,titleCache) : null;
    const placements = entries ?? titles.map((title, slot) => ({ slot, entry: { id: 'book-' + (slot + 1), title } }));
    for (const { slot, entry } of placements) {
      const book = addBook({
        parent: shelfBooks, ...slots[slot], id: entry.id, title: entry.title, materials,
        entry: titlesAtlas ? entry : undefined, catalogMaterial: titlesAtlas?.material,
      });
      books.push(book);
      targets.set(book.pick, book);
      book.root.traverse(object => { if (object.geometry) geometries.add(object.geometry); });
    }
    syncBooks();
    world.updateMatrixWorld(true);
    return true;
  }
  setCatalog(catalog);
  function setStyle(next) {
    style = next;
    world.background.set(styling.background(style));
    styling.apply(furniture.model, style);
    styling.apply(details, style);
    styling.apply(bookBatch.model, style);
    styling.apply(movingBook?.root, style);
  }
  setStyle(style);
  world.updateMatrixWorld(true);
  let width, height, ratio;

  function resize(w, h) {
    const budget = coarse.matches ? (style === 'print' ? touchPrintPixels : room.touchPixels) : room.pixels;
    const next = Math.min(devicePixelRatio || 1, room.maxDpr, Math.sqrt(budget / (w * h)));
    if (width === w && height === h && ratio === next) return;
    width = w; height = h; ratio = next;
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }
  function aim(x, y, bounds) {
    click.set((x - bounds.left) / bounds.width * 2 - 1, 1 - (y - bounds.top) / bounds.height * 2);
    ray.setFromCamera(click, camera);
  }
  function pose(view) {
    camera.position.set(view.x, view.y, view.z);
    cameraEuler.set(view.pitch, view.yaw, 0, 'YXZ');
    camera.quaternion.setFromEuler(cameraEuler);
    camera.updateMatrixWorld(true);
  }
  return {
    books, world, camera, resize, pose, syncBooks, setStyle, setCatalog,
    render() {
      renderer.render(world, camera);
      return renderer.info.render.calls;
    },
    metrics() {
      cameraEuler.setFromQuaternion(camera.quaternion, 'YXZ');
      return [...camera.position.toArray(), cameraEuler.y, cameraEuler.x];
    },
    doorOpen(amount) { door.rotation.y = -1.32 * amount; },
    actionPoints() {
      return [...physical].flatMap(([name, mesh]) => {
        mesh.localToWorld(projection.set(0,name==='door' ? .54 : 0,0)).project(camera);
        const {x,y,z} = projection;
        return z > -1 && z < 1 && Math.abs(x) < 1 && Math.abs(y) < 1
          ? [[name, [Math.round((x + 1) * width / 2), Math.round((1 - y) * height / 2)]]] : [];
      });
    },
    get screen() { return { width, height }; },
    pick(x, y, bounds) {
      aim(x, y, bounds);
      const hit = ray.intersectObjects([...targets.keys()], false)[0];
      return hit && targets.get(hit.object);
    },
    hitBook(book, x, y, bounds) {
      aim(x, y, bounds);
      const hit = ray.intersectObjects(book.meshes.filter(mesh => mesh.visible), false)[0];
      if (!hit) return;
      const local = book.root.worldToLocal(hit.point);
      return { face: hit.object.userData.studyFace, edge: Math.abs(local.x) > book.width * .81 };
    },
    project(point) {
      projection.copy(point).project(camera);
      return [(projection.x + 1) * width / 2, (1 - projection.y) * height / 2];
    },
    dispose() {
      furniture.dispose();
      bookBatch.dispose();
      geometries.forEach(geometry => geometry.dispose());
      styling.dispose();
      titlesAtlas?.dispose();
      titleCache.clear();
      new Set(Object.values(materials).flat()).forEach(material => material.dispose());
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
