import { travel } from './locomotion.js';

const tapSlop = 8;
const swipeDistance = 28;

export function attachGestures(surface, stick, { mode, look, input, tap, swipe, cancel }, signal) {
  const fingers = new Map();
  let move, aim;
  function stickAt(contact, dx, dy) {
    const length = Math.hypot(dx, dy);
    const visual = length > travel.stickRange ? travel.stickRange / length : 1;
    const strength = Math.max(0, Math.min(1, (length - travel.deadZone) / (travel.stickRange - travel.deadZone)));
    stick.hidden = false;
    stick.style.setProperty('--stick-x', contact.localX + 'px');
    stick.style.setProperty('--stick-y', contact.localY + 'px');
    stick.style.setProperty('--knob-x', dx * visual + 'px');
    stick.style.setProperty('--knob-y', dy * visual + 'px');
    input(length ? dx / length * strength : 0, length ? -dy / length * strength : 0);
  }
  surface.addEventListener('pointerdown', event => {
    if (!mode() || event.button !== 0) return;
    const { pointerId: id, clientX: x, clientY: y } = event;
    const box = surface.getBoundingClientRect();
    const left = event.pointerType === 'touch' && mode() === 'walk' &&
      x - box.left < box.width * travel.leftEnd && y - box.top > box.height * travel.lowerStart;
    const role = left ? (!move && 'move') : (!aim && 'aim');
    const contact = { id, role, x, y, startX: x, startY: y, localX: x - box.left, localY: y - box.top,
      type: mode(), joint: fingers.size > 0, moved: false };
    for (const finger of fingers.values()) finger.joint = true;
    fingers.set(id, contact);
    surface.setPointerCapture(id);
    if (role === 'move') { move = contact; stickAt(contact, 0, 0); }
    if (role === 'aim') aim = contact;
  }, { signal });

  surface.addEventListener('pointermove', event => {
    const { pointerId: id, clientX: x, clientY: y } = event;
    const contact = fingers.get(id);
    if (!contact || contact.type !== mode()) return;
    if (contact === move) { stickAt(contact, x - contact.startX, y - contact.startY); return; }
    if (contact !== aim) return;
    if (!contact.moved && Math.hypot(x - contact.startX, y - contact.startY) < tapSlop) return;
    contact.moved = true;
    if (mode() === 'walk') look(x - contact.x, y - contact.y);
    contact.x = x;
    contact.y = y;
  }, { signal });

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    surface.addEventListener(type, event => {
      const contact = fingers.get(event.pointerId);
      fingers.delete(event.pointerId);
      if (!contact) return;
      if (type === 'lostpointercapture' && cancel) { cancel(); return; }
      if (contact === move) { move = undefined; stick.hidden = true; input(0, 0); }
      if (contact !== aim) return;
      aim = undefined;
      if (type !== 'pointerup' || contact.type !== mode() || contact.joint) return;
      const dx = event.clientX - contact.startX, dy = event.clientY - contact.startY;
      if (!contact.moved && Math.hypot(dx, dy) < tapSlop) tap(event.clientX, event.clientY);
      else if (mode() === 'book' && Math.abs(dx) > Math.max(swipeDistance, Math.abs(dy) * 1.15)) {
        swipe(contact.startX, contact.startY, dx < 0 ? 1 : 0);
      }
    }, { signal });
  }
  return () => {
    const ids = [...fingers.keys()];
    fingers.clear();
    move = aim = undefined;
    stick.hidden = true;
    input(0, 0);
    for (const id of ids) if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id);
  };
}
