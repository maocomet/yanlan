import { button, element } from './controls.js';

export function createBreadcrumb(header) {
  const title = header.querySelector('h2');
  const ancestors = element('span', 'physics-ancestors');
  header.prepend(ancestors);
  let path = '';
  return ({ label, parents }) => {
    title.textContent = label;
    title.setAttribute('aria-current', 'page');
    const next = parents.map(([name]) => name).join('/');
    if (next === path) return;
    path = next;
    ancestors.replaceChildren(...parents.flatMap(([name, action]) => {
      const link = button('physics-crumb', name);
      link.onclick = action;
      const slash = element('span', 'physics-slash', '/');
      slash.setAttribute('aria-hidden', 'true');
      const segment = element('span', 'physics-segment');
      segment.append(link, slash);
      return [segment];
    }));
  };
}

const labelFont = '12px system-ui, sans-serif';
const overlaps = (a, b) => a[0] < b[2] + 2 && a[2] + 2 > b[0] && a[1] < b[3] + 2 && a[3] + 2 > b[1];
const placements = [[0, -1], [1, 0], [-1, 0], [0, 1], [1, -1], [-1, -1], [1, 1], [-1, 1]];
const bounds = (x, y, w, h) => [x, y, x + w, y + h];

export function createLabels() {
  let context;
  const textWidths = new Map();
  const preferred = new WeakMap();
  function measure(text) {
    if (!textWidths.has(text)) {
      context ??= document.createElement('canvas').getContext('2d');
      context.font = labelFont;
      textWidths.set(text, Math.ceil(context.measureText(text).width) + 4);
    }
    return textWidths.get(text);
  }
  function place(nodes, points, width, height, obstructions = [], card = null) {
    const occupied = [...obstructions];
    const dots = points.map(([x, y]) => bounds(x - 12, y - 12, 24, 24));
    const within = box => box[0] >= 18 && box[2] <= width - 18 && box[1] >= 18 && box[3] <= height - 18;
    nodes.forEach((control, index) => {
      const label = control.firstElementChild;
      const [x, y] = points[index];
      if (!label || x < 10 || x > width - 10 || y < 10 || y > height - 10) return;
      const desired = Math.min(measure(label.textContent), 148, Math.max(72, width * .34));
      const fontHeight = 17;
      const order = [preferred.get(control) ?? 0, ...placements.keys()];
      let choice;
      for (const w of [...new Set([desired, Math.min(desired, 94), Math.min(desired, 66)])]) {
        for (const gap of [15, 25, 37, 53, 71, 96]) {
          for (const side of order) {
            const [dx, dy] = placements[side];
            const a = x + dx * (gap + w / 2) - w / 2;
            const b = y + dy * (gap + fontHeight / 2) - fontHeight / 2;
            const box = bounds(a, b, w, fontHeight);
            if (!within(box) || dots.some(dot => overlaps(dot, box)) || occupied.some(other => overlaps(other, box))) continue;
            if (card && overlaps(card, box)) continue;
            choice = { box, side };
            break;
          }
          if (choice) break;
        }
        if (choice) break;
      }
      if (!choice) {
        const w = Math.min(desired, 66);
        const fallback = [y - 20, y + 15, 67, height - 87].map(top =>
          bounds(Math.max(18, Math.min(width - 18 - w, x - w / 2)), Math.max(18, top), w, fontHeight));
        const best = fallback.find(box => within(box) && ![...dots, ...occupied].some(other => overlaps(other, box)));
        if (best) choice = { box: best, side: 0 };
      }
      if (!choice) return;
      const [left, top, right] = choice.box;
      preferred.set(control, choice.side);
      occupied.push(choice.box);
      label.style.transform = `translate(${left - x}px,${top - y}px)`;
      label.style.width = `${right - left}px`;
    });
  }
  return { place, clear() { textWidths.clear(); } };
}
