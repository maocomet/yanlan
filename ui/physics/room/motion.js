import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { clamp, lookout, room, shelfView } from './locomotion.js';

export const timing = { approach: 540, pull: 385, present: 545, open: 610, leaf: 660, focus: 560, reset: 475 };
const ease = t => t * t * (3 - 2 * t);
const progress = (elapsed, duration) => ease(clamp(elapsed / duration, 0, 1));
const tilt = new Quaternion().setFromEuler(new Euler(-.11, 0, .018));
const rotation = new Quaternion();
const offset = new Vector3();
const cameraTarget = new Vector3();
const direction = new Vector3(), vertical = new Vector3(0, 1, 0);
const focusRotation = new Quaternion(), lookMatrix = new Matrix4();
const cameraSpan = 2 * Math.tan(room.fov * Math.PI / 360);

export function viewing(from, to, duration) {
  return { sample: lookout(from, to), duration, elapsed: 0 };
}

export function moveView(move, delta) {
  move.elapsed = Math.min(move.duration, move.elapsed + delta);
  return move.sample(progress(move.elapsed, move.duration));
}

export function selectBook(book, view) {
  const from = { ...view };
  const to = shelfView(book);
  const approach = Math.hypot(from.x - to.x, from.z - to.z) < .4 ? 240 : timing.approach;
  const pull = approach + timing.pull, present = pull + timing.present;
  return {
    book, from, to, sample: lookout(from, to), approach, pull, present, end: present + timing.open,
    time: 0, returning: false, paper: 0, paperTarget: 0, focus: 0, focusSide: null,
    pulled: book.home.position.clone().add(new Vector3(0, 0, .49)),
  };
}

function moveToward(value, target, delta) {
  const gap = target - value;
  return Math.abs(gap) <= delta ? target : value + Math.sign(gap) * delta;
}

export function animating(action) {
  return action.returning || action.time < action.end || action.paper !== action.paperTarget ||
    (action.focusSide && action.focus < 1);
}

function moveLens(scene, book, side, amount) {
  const camera = scene.camera, { width, height } = scene.screen;
  const center = book.pagePoint(side, .66, .50);
  const normal = book.pagePoint(side, .85, .50).sub(book.pagePoint(side, .22, .50))
    .cross(vertical).normalize();
  if (normal.z < 0) normal.negate();
  normal.applyQuaternion(book.root.quaternion);
  book.root.localToWorld(center);
  const widthFraction = clamp((width - 74) / width, .56, .76);
  const heightFraction = clamp((height - 144) / height, .55, .69);
  const dist = Math.max(book.width / (cameraSpan * camera.aspect * widthFraction),
    book.height / (cameraSpan * heightFraction), .38);
  cameraTarget.copy(center).addScaledVector(normal, dist);
  direction.copy(vertical).applyQuaternion(book.root.quaternion);
  lookMatrix.lookAt(cameraTarget, center, direction);
  focusRotation.setFromRotationMatrix(lookMatrix);
  camera.position.lerp(cameraTarget, ease(amount));
  camera.quaternion.slerp(focusRotation, ease(amount));
  camera.updateMatrixWorld(true);
}

export function bookFrame(scene, action, delta) {
  const { book, from, to, approach, pull, present, end, returning, pulled } = action;
  let lens = false, turn = false;
  if (returning && action.focus > 0) {
    action.focus = moveToward(action.focus, 0, delta / timing.focus);
    lens = true;
  } else if (returning && action.paper !== action.paperTarget) {
    action.paper = moveToward(action.paper, action.paperTarget, delta / timing.leaf);
    turn = true;
  } else if (returning || action.time < end) {
    action.time = clamp(action.time + (returning ? -delta : delta), 0, end);
  } else if (action.paper !== action.paperTarget) {
    action.paper = moveToward(action.paper, action.paperTarget, delta / timing.leaf);
    turn = true;
  } else if (action.focusSide) {
    action.focus = moveToward(action.focus, 1, delta / timing.focus);
    lens = true;
  }
  const now = action.time;
  const view = now === 0 ? from : now < approach ? action.sample(progress(now, approach)) : to;
  scene.pose(view);

  if (now <= approach) {
    if (book.root.parent !== book.home.parent) {
      book.restore();
      scene.syncBooks();
    }
  } else {
    if (book.root.parent !== scene.world) {
      scene.world.attach(book.root);
      scene.syncBooks(book);
    }
    const open = progress(now - present, timing.open);
    if (now <= pull) {
      book.root.position.lerpVectors(book.home.position, pulled, progress(now - approach, timing.pull));
      book.root.quaternion.copy(book.home.rotation);
    } else {
      const arrival = progress(now - pull, timing.present);
      const distance = clamp(2 * (book.width + .014) / (cameraSpan * scene.camera.aspect * .79), .83, 2.05);
      offset.set(-book.width * .49 * (1 - open), -.045, -distance);
      scene.camera.localToWorld(offset);
      rotation.copy(scene.camera.quaternion).multiply(tilt);
      book.root.position.lerpVectors(pulled, offset, arrival);
      book.root.quaternion.slerpQuaternions(book.home.rotation, rotation, arrival);
    }
    book.fold(open, ease(action.paper));
    if (action.focus > 0) moveLens(scene, book, action.focusSide, action.focus);
  }
  let phase;
  if (returning) phase = now === 0 ? 'idle' : lens ? 'unfocusing' : turn ? 'pageTurning' :
    now > present ? 'closing' : 'returning';
  else phase = now < approach ? 'approach' : now < pull ? 'pulling' : now < present ? 'presenting' :
    now < end ? 'opening' : turn && action.paper !== action.paperTarget ? 'pageTurning' :
      lens ? (action.focus === 1 ? 'focused' : 'focusing') : 'spread';
  return { view: { ...view }, phase };
}
