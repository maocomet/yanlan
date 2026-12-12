import { mix } from './curves.js';
import { element } from './controls.js';
import { spaceTiming } from './levels.js';

const range = (value, min, max) => Math.max(min, Math.min(max, value));
const ramp = (t, start, end) => range((t - start) / (end - start), 0, 1);
const blend = (a, b, t) => Object.fromEntries(Object.entries(b).map(([key, value]) =>
  [key, typeof value === 'number' ? mix(a[key], value, t) : value]));

export function cardWidth(width, compact) {
  return Math.min(compact ? 228 : 448, width < 570 ? width - 81 : width * .53);
}

export function cardGeometry(width, height, cardWidth, natural, side) {
  const short = natural <= height / 2;
  const edgeMargin = width < 570 ? 14 : 28;
  const gap = width < 570 ? 22 : 24;
  const longTop = Math.min(Math.max(62, height * .14), height * .26);
  const cardHeight = Math.max(1, Math.min(natural, height - longTop - 16));
  const top = short ? (height - cardHeight) / 2 : longTop;
  const y = short ? height / 2 : top + Math.min(37, cardHeight / 2);
  const left = side === 'left' ? edgeMargin + gap + 20 : width - edgeMargin - gap - 20 - cardWidth;
  const edge = side === 'left' ? left : left + cardWidth;
  const x = edge + (side === 'left' ? -gap : gap);
  return { left, top, width: cardWidth, height: cardHeight, x, y, edge, short, side };
}

// The SVG frame and the actual scroll viewport share the same rectangle. Only
// the frame changes size; the content always lays out at the final text width.
export function createAnchoredCard({ stage, motion, adapter }) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('anchored-drawing');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  const frame = document.createElementNS(svg.namespaceURI, 'rect');
  frame.classList.add('anchored-edge');
  const spine = document.createElementNS(svg.namespaceURI, 'path');
  spine.classList.add('anchored-spine');
  line.classList.add('physics-connector', 'anchored-line');
  svg.append(line, spine, frame);
  const panel = element('section', 'physics-card anchored-card');
  panel.id = stage.id === 'physics-stage' ? 'physics-card' : stage.id + '-card';
  panel.setAttribute('role', 'region');
  panel.tabIndex = -1;
  const scroller = element('div', 'anchored-scroll');
  const body = element('div', 'anchored-body');
  scroller.append(body);
  panel.append(scroller);
  stage.append(svg, panel);
  let current, geometry, amount = 0, phase = 'idle';
  const observer = new ResizeObserver(relayout);
  observer.observe(body);
  observer.observe(stage);
  window.visualViewport?.addEventListener('resize', relayout);

  function setPhase(value) {
    phase = value;
    stage.dataset.cardPhase = value;
  }
  function measure() {
    const width = stage.clientWidth;
    const viewport = window.visualViewport;
    const height = Math.min(stage.clientHeight, viewport?.height || stage.clientHeight);
    const standard = cardWidth(width, current.compact);
    const available = adapter.width?.(current.entry, standard) ?? standard;
    panel.style.width = available + 'px';
    const natural = body.getBoundingClientRect().height + 2;
    return adapter.layout?.(current.entry, available, height, natural)
      ?? cardGeometry(width, height, available, natural, current.side);
  }
  function draw() {
    if (!current || !geometry || amount <= 0) {
      panel.style.visibility = 'hidden';
      svg.style.visibility = 'hidden';
      frame.style.visibility = 'hidden';
      return;
    }
    const box = geometry;
    const anchor = adapter.point(current.entry);
    if (!anchor) return;
    const [x, y] = anchor;
    const lineProgress = ramp(amount, 0, .24);
    const vertical = ramp(amount, .22, .53);
    const horizontal = ramp(amount, .51, .90);
    const opacity = ramp(amount, .67, 1);
    const contact = mix(x, box.edge, lineProgress);
    svg.style.visibility = 'visible';
    line.setAttribute('d', `M${x} ${y}H${contact}`);
    const edge = box.edge;
    const a = mix(y, box.top, vertical);
    const b = mix(y, box.top + box.height, vertical);
    const openedWidth = box.width * horizontal;
    frame.setAttribute('x', box.side === 'left' ? edge : edge - openedWidth);
    frame.setAttribute('y', a);
    frame.setAttribute('width', openedWidth);
    frame.setAttribute('height', Math.max(0, b - a));
    spine.setAttribute('d', vertical > 0 && horizontal < .012 ? `M${edge} ${a}V${b}` : '');
    frame.style.visibility = horizontal > .012 ? 'visible' : 'hidden';
    panel.style.visibility = opacity > 0 ? 'visible' : 'hidden';
    panel.style.transform = `translate(${box.left}px,${box.top}px)`;
    panel.style.height = box.height + 'px';
    scroller.style.opacity = opacity;
    panel.dataset.position = (box.short ? 'short' : 'long') + '-' + box.side;
    panel.dataset.anchorY = y.toFixed(2);
  }

  function relayout() {
    if (!current || phase === 'closing' || phase === 'returning') return;
    const next = measure();
    if (['top', 'height', 'width', 'x', 'y'].every(key => Math.abs(next[key] - current.goal[key]) < .5)) return;
    current.goal = next;
    if (phase === 'focusing') {
      focus();
      return;
    }
    const from = geometry;
    const before = adapter.view();
    const target = adapter.target(current.entry, next);
    motion.start('card-layout', spaceTiming.resize, t => {
      geometry = blend(from, next, t);
      adapter.apply(before, target, t);
    });
  }
  function focus() {
    const before = adapter.view();
    const target = adapter.target(current.entry, current.goal);
    const ticket = current;
    motion.start('card-camera', adapter.focusDuration?.(current.entry) ?? spaceTiming.focus, t => {
      geometry = current.goal;
      adapter.apply(before, target, t);
    }, () => {
      if (current !== ticket) return;
      setPhase('opening');
      motion.start('card-a2', spaceTiming.grow, t => { amount = t; }, () => {
        if (current !== ticket) return;
        setPhase('open');
        panel.inert = false;
        if (current.keyboard) panel.focus({ preventScroll: true });
        adapter.opened?.(current.entry);
      }, t => t);
    });
  }
  function reset(restore = false) {
    if (!current) return;
    motion.stop('card-camera');
    motion.stop('card-a2');
    motion.stop('card-layout');
    const previous = current;
    current = undefined;
    amount = 0;
    geometry = undefined;
    previous.abort.abort();
    body.replaceChildren();
    panel.inert = true;
    scroller.scrollTop = 0;
    setPhase('idle');
    adapter.released(previous.entry, restore);
    draw();
  }
  function permitsExit() { return !current?.canClose || current.canClose(); }
  function close(restore = false, discard = false) {
    if (!current || phase === 'closing' || phase === 'returning') return false;
    if (!discard && !permitsExit()) return false;
    motion.stop('card-camera');
    motion.stop('card-layout');
    const ticket = current;
    const initial = amount;
    const overview = adapter.returnView?.(ticket.entry, phase) ?? ticket.overview;
    panel.inert = true;
    setPhase('closing');
    const returnView = () => {
      if (current !== ticket) return;
      const before = adapter.view();
      setPhase('returning');
      motion.start('card-camera', spaceTiming.focus, t => adapter.apply(before, overview, t), () => reset(restore));
    };
    if (initial <= 0) { motion.stop('card-a2'); returnView(); }
    else motion.start('card-a2', spaceTiming.shrink, t => { amount = initial * (1 - t); }, returnView, t => t);
    return true;
  }

  function open(entry, factory, { keyboard = false, compact = false, side, canClose } = {}) {
    if (current) {
      const previous = current;
      if (!close(false) && phase !== 'closing' && phase !== 'returning') return;
      if (current === previous) {
        adapter.apply(adapter.view(), previous.overview, 1);
        reset();
      }
    }
    const width = stage.clientWidth;
    const point = adapter.point(entry);
    current = { entry, keyboard, compact, side: side ?? ((point?.[0] ?? width / 2) < width / 2 ? 'left' : 'right'),
      abort: new AbortController(), overview: adapter.view(), goal: null, canClose };
    panel.setAttribute('aria-label', entry.label);
    panel.inert = true;
    panel.style.width = cardWidth(width, compact) + 'px';
    body.append(...[].concat(factory(current.abort.signal)));
    current.goal = measure();
    geometry = current.goal;
    adapter.selected(entry);
    setPhase('focusing');
    focus();
  }
  reset();
  panel.style.visibility = 'hidden';
  panel.inert = true;
  svg.style.visibility = 'hidden';
  setPhase('idle');
  return { open, close, permitsExit, reset, draw, panel, get active() { return Boolean(current); }, get phase() { return phase; },
    dispose() { reset(); observer.disconnect(); window.visualViewport?.removeEventListener('resize', relayout); panel.remove(); svg.remove(); } };
}
