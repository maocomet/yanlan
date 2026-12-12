import { gridSettings } from './grid.js';
import { mix } from './curves.js';

const svgNS = 'http://www.w3.org/2000/svg';
const coords = (x, y) => `${x.toFixed(2)} ${y.toFixed(2)}`;
const segment = (a, b) => `M${coords(...a)}L${coords(...b)}`;
const straight = (x, y) => [x, y];
const format = number => String(number).replace('-', '−');

export function projection(width, height, [dx, dy, zoom], framing) {
  const inset = width < 560 ? 32 : 48;
  const openX = Math.max(1, Math.min((width - 2 * inset) / 11.6, 124));
  const openY = Math.min(height * .145, 148);
  const closedX = Math.max(1, Math.min((width - 2 * inset) / 6.8, 148));
  return {
    width, height,
    x: width * (.5 + dx),
    y: height * (.535 + dy),
    sx: mix(openX, closedX, framing) * zoom,
    sy: mix(openY, Math.min(openY, closedX * 1.65), framing) * zoom,
  };
}

export function createPlot(stage) {
  const svg = stage.querySelector('svg');
  const grid = svg.querySelector('pattern');
  const gridLine = grid.firstElementChild;
  const background = svg.querySelector('rect');
  const warpedGrid = svg.querySelector('.physics-warped-grid');
  const axes = svg.querySelector('.physics-axes');
  const labels = svg.querySelector('.physics-ticks');
  const curve = svg.querySelector('.physics-curve');
  let lastGeometry = '';
  const marks = new Map();

  function place(id, text, x, y, className = '') {
    let mark = marks.get(id);
    if (!mark) {
      mark = document.createElementNS(svgNS, 'text');
      mark.textContent = text;
      mark.setAttribute('class', className);
      labels.append(mark);
      marks.set(id, mark);
    }
    mark.setAttribute('x', x);
    mark.setAttribute('y', y);
    mark.style.display = '';
  }
  function line(x, y, length, vertical, deform) {
    const delta = vertical ? [0, length] : [length, 0];
    if (!deform) return segment([x, y], [x + delta[0], y + delta[1]]);
    const steps = Math.ceil(length / gridSettings.sampleSpacing);
    const parts = [];
    for (let i = 0; i <= steps; i++) parts.push(coords(...deform(x + delta[0] * i / steps, y + delta[1] * i / steps)));
    return 'M' + parts.join('L');
  }
  function coordinates(view, deform) {
    const { width, height, x, y, sx, sy } = view;
    const key = [width, height, x, y, sx, sy].join(',');
    if (!deform && key === lastGeometry) return;
    lastGeometry = deform ? '' : key;
    const map = deform ?? straight;
    const tickX = Math.ceil(-x / sx), tickY = Math.ceil((y - height) / sy);
    const maxX = Math.floor((width - x) / sx), maxY = Math.floor(y / sy);
    let gridPaths = '';
    let axisPaths = line(0, y, width, false, deform) + line(x, 0, height, true, deform);
    for (const mark of marks.values()) mark.style.display = 'none';
    for (let n = tickX; n <= maxX; n++) {
      const gx = x + n * sx;
      if (deform && n) gridPaths += line(gx, 0, height, true, deform);
      axisPaths += segment(map(gx, y - 3), map(gx, y + 3));
      place('x' + n, format(n), ...map(gx + 5, y + 16));
    }
    for (let n = tickY; n <= maxY; n++) {
      if (!n) continue;
      const gy = y - n * sy;
      if (deform) gridPaths += line(0, gy, width, false, deform);
      axisPaths += segment(map(x - 3, gy), map(x + 3, gy));
      place('y' + n, format(n), ...map(x + 8, gy - 7));
    }
    place('axisX', 'x', ...map(width - 24, y - 11), 'axis-name');
    place('axisY', 'y', ...map(x + 20, 28), 'axis-name');
    axes.setAttribute('d', axisPaths);
    background.style.display = deform ? 'none' : '';
    warpedGrid.setAttribute('d', gridPaths);
    if (!deform) {
      grid.setAttribute('x', x);
      grid.setAttribute('y', y);
      grid.setAttribute('width', sx);
      grid.setAttribute('height', sy);
      gridLine.setAttribute('d', `M ${sx} 0 H 0 V ${sy}`);
    }
  }
  return {
    obstructions() {
      return [...marks.values()].filter(mark => mark.style.display !== 'none').map(mark => {
        const x = Number(mark.getAttribute('x')), y = Number(mark.getAttribute('y'));
        const axis = mark.classList.contains('axis-name');
        return [x - 1, y - (axis ? 14 : 9), x + (axis ? 12 : mark.textContent.length * 6), y + 2];
      });
    },
    draw(view, points, deform, axis = 'x') {
      coordinates(view, deform);
      marks.get('axisX').textContent = axis;
      const map = deform ?? straight;
      const screen = ([px, py]) => map(view.x + px * view.sx, view.y - py * view.sy);
      const projected = points.map(screen);
      curve.setAttribute('d', 'M' + projected.map(point => coords(...point)).join('L'));
      return { screen, projected };
    },
  };
}
