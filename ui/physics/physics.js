import { curves, mix, sampleCurve } from './curves.js';
import { chartFor, modes, partnerNodes, sessionNodes, scenes } from './routes.js';
import { createMotion, timing } from './motion.js';
import { createWell, gridSettings } from './grid.js';
import { createPlot, projection } from './plot.js';
import { createCards } from './cards.js';
import { button, choiceField, element } from './controls.js';
import { createAnchoredCard } from './anchored-card.js';
import { createAssistantSpace, separateAnchors } from './assistant.js';
import { mountStandaloneDiagnostics } from './diagnostics.js';
import { createBreadcrumb, createLabels } from './navigation.js';
import { assistantTiming, prefersLess } from './levels.js';

const root = document.documentElement;
const overview = [0, 0, 1];
const framingFor = key => curves[key].closed || key === 'settings' ? 1 : 0;
const blend = (a, b, t) => a.map((value, i) => mix(value, b[i], t));

function createStage() {
  const stage = element('section');
  stage.id = 'physics-stage';
  stage.setAttribute('aria-labelledby', 'physics-title');
  stage.innerHTML = `
    <header class="physics-heading" aria-label="当前位置">
      <h2 id="physics-title" tabindex="-1"></h2>
    </header>
    <svg class="physics-diagram" aria-hidden="true" focusable="false">
      <defs><pattern id="physics-grid" patternUnits="userSpaceOnUse"><path class="physics-grid-line"/></pattern></defs>
      <rect width="100%" height="100%" fill="url(#physics-grid)"/>
      <path class="physics-warped-grid physics-grid-line"/>
      <path class="physics-axes"/><g class="physics-ticks"/>
      <path class="physics-curve"/><path class="physics-node-leaders"/>
    </svg>
    <div class="physics-surface" aria-hidden="true"></div>
    <div class="physics-nodes" role="group" aria-label="函数图上的入口"></div>
    <footer class="physics-footer">
      <div><p class="physics-curve-name"></p><button type="button" class="physics-mode" hidden></button><p class="physics-empty" role="status"></p></div>
      <div class="physics-utilities"></div>
    </footer>`;
  stage.hidden = true;
  return stage;
}

export function mount(host) {
  const { navigate, grid } = host;
  const app = document.getElementById('app');
  const stage = createStage();
  app.before(stage);
  const plot = createPlot(stage);
  const title = stage.querySelector('h2');
  const curveName = stage.querySelector('.physics-curve-name');
  const modeButton = stage.querySelector('.physics-mode');
  const empty = stage.querySelector('.physics-empty');
  const breadcrumb = createBreadcrumb(stage.querySelector('.physics-heading'));
  const labels = createLabels();
  const utilities = stage.querySelector('.physics-utilities');
  const nodeGroup = stage.querySelector('.physics-nodes');
  const leaders = stage.querySelector('.physics-node-leaders');
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const events = new AbortController();
  const { signal } = events;
  const assistant = createAssistantSpace(app, host, prefersLess);
  mountStandaloneDiagnostics(signal);
  let page, key, geometryKey, fromKey, points, nodes = [], selection, opening, partnerOrigin, initialized = false;
  let framing = 0, camera = overview, progress = 1, listSignature = '';
  const browse = { partners: { group: false, page: 0 }, sessions: { group: false, page: 0 } };
  const samples = new Map();
  const sampled = id => {
    if (!samples.has(id)) samples.set(id, sampleCurve(curves[id]));
    return samples.get(id);
  };
  const motion = createMotion(draw, prefersLess);
  const well = createWell(stage, motion, prefersLess, gridSettings, event =>
    grid.checked && !card.active && !opening && event.target.classList.contains('physics-surface'), signal);
  let cards, study;
  window.YanlanTheme.inline.setChoice(choiceField);
  host.openAssistant = openAssistant;

  const project = () => projection(stage.clientWidth, stage.clientHeight, camera, framing);
  const coordinates = (entry, view = project()) => [view.x + entry.point[0] * view.sx, view.y - entry.point[1] * view.sy];

  function focused(entry, x, y) {
    const width = stage.clientWidth, height = stage.clientHeight;
    const zoom = width < 560 ? 1.74 : 1.85;
    const v = projection(width, height, [0, 0, zoom], framingFor(key));
    return [(x - v.x - entry.point[0] * v.sx) / width, (y - v.y + entry.point[1] * v.sy) / height, zoom];
  }
  const card = createAnchoredCard({ stage, motion, adapter: {
    point: entry => coordinates(entry),
    view: () => camera,
    target: (entry, box) => focused(entry, box.x, box.y),
    apply: (from, to, t) => { camera = blend(from, to, t); },
    selected(entry) {
      selection = entry;
      drawBreadcrumb();
      well.clear();
      stage.classList.add('has-selection');
      entry.button.setAttribute('aria-expanded', 'true');
    },
    released(entry, restore) {
      selection = null;
      drawBreadcrumb();
      stage.classList.remove('has-selection');
      entry.button.setAttribute('aria-expanded', 'false');
      refreshNodes();
      if (restore) {
        const control = entry.button.isConnected ? entry.button : nodes.find(node => node.id === entry.id)?.button;
        control?.focus({ preventScroll: true });
      }
    },
  }});

  function draw() {
    if (!points || stage.hidden) return;
    const view = project();
    const { width, height } = view;
    const displayed = progress < .5 ? fromKey ?? geometryKey : geometryKey;
    const { screen } = plot.draw(view, points, well.project(width), displayed === 'spectrum' ? 'ω' : 'x');
    const formula = modes[page] && modeButton.firstElementChild;
    const math = curves[displayed]?.formula ?? '';
    const target = formula || curveName;
    if (target.dataset.formula !== math) {
      target.dataset.formula = math;
      target.innerHTML = math.replace(/(?<![a-z])[xyursωtθ](?![a-z])/g, '<i>$&</i>');
    }
    if (modes[page] && stage.dataset.mode !== displayed) {
      stage.dataset.mode = displayed;
      const grouped = displayed === modes[page].id;
      modeButton.setAttribute('aria-label', grouped ? modes[page].reverse : modes[page].forward);
      drawBreadcrumb(grouped);
    }
    stage.dataset.zoom = camera[2].toFixed(3);
    const positions = nodes.map(entry => screen(entry.point));
    const stagger = !selection && !nodeGroup.hidden && ['partners', 'sessions', 'settings'].includes(page);
    const targets = stagger ? separateAnchors(positions, width, height) : positions;
    leaders.setAttribute('d', stagger ? positions.map(([x, y], i) => {
      const [a, b] = targets[i];
      return Math.hypot(x - a, y - b) > 2 ? `M${x} ${y}L${a} ${b}` : '';
    }).join('') : '');
    nodes.forEach((entry, i) => {
      const [x, y] = targets[i];
      entry.button.style.transform = `translate(${x}px, ${y}px)`;
      entry.button.style.visibility = entry !== selection &&
        (x < 20 || x > width - 20 || y < 20 || y > height - 20) ? 'hidden' : '';
    });
    if (!nodeGroup.hidden && !selection) {
      labels.place(nodes.map(entry => entry.button), targets, width, height, [
        [0, 0, width, 66], [0, height - 79, width, height],
        ...plot.obstructions(),
      ]);
    }
    card.draw();
  }
  function park() {
    if (card.active) {
      card.reset();
      camera = overview;
    }
    motion.stop('card-camera');
    well.clear();
  }
  function morph(next, complete) {
    const target = sampled(next), from = points;
    const fromFraming = framing, targetFraming = framingFor(next);
    fromKey = progress < .5 ? fromKey ?? geometryKey : geometryKey;
    geometryKey = next;
    if (!from || from === target) {
      points = target;
      framing = targetFraming;
      progress = 1;
      stage.dataset.morphing = 'false';
      complete?.();
      motion.invalidate();
      return;
    }
    stage.dataset.morphing = 'true';
    progress = 0;
    motion.start('shape', timing.morph, t => {
      progress = t;
      framing = mix(fromFraming, targetFraming, t);
      points = t === 1 ? target : from.map((point, i) => blend(point, target[i], t));
      if (t === 1) stage.dataset.morphing = 'false';
    }, complete);
  }

  async function open(destination, options) {
    if (opening || (destination === page && !options)) return;
    if (card.active && !card.permitsExit()) return;
    const request = new AbortController();
    opening = request;
    try { await navigate(destination, request.signal, options); }
    finally { if (opening === request) opening = null; }
  }
  function geometry(activeCamera) {
    const { width, height, x, y, sx, sy } = projection(stage.clientWidth, stage.clientHeight, activeCamera, framingFor('partners'));
    const grid = [];
    for (let px = ((x % sx) + sx) % sx; px <= width; px += sx) grid.push([px, 0], [px, height]);
    for (let py = ((y % sy) + sy) % sy; py <= height; py += sy) grid.push([0, py], [width, py]);
    return { points: sampled('partners').map(point => [x + point[0] * sx, y - point[1] * sy]), grid, center: [x, y] };
  }
  function openAssistant(id) {
    if (!assistant || opening || page !== 'partners') return;
    park();
    const entry = nodes.find(item => item.partner === id);
    const request = new AbortController();
    opening = request;
    const { signal } = request;
    const target = entry ? focused(entry, stage.clientWidth * .52, stage.clientHeight * .51) : overview;
    const before = camera;
    const focusedView = new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
      motion.start('assistant-entry', assistantTiming.focus, t => { camera = blend(before, target, t); }, resolve,
        t => t * (1.45 - .45 * t));
    });
    const prepared = assistant.prepare(id, signal);
    void navigate('partner', signal, { pid: id }, async () => {
      await Promise.all([focusedView, prepared]);
      if (signal.aborted) return;
      assistant.capture(geometry(target));
      partnerOrigin = { id, camera: target };
    }).finally(() => {
      if (opening !== request) return;
      opening = null;
      request.abort();
      if (page === 'partners') {
        const from = camera;
        motion.start('assistant-entry', assistantTiming.focus, t => { camera = blend(from, overview, t); });
      }
    });
  }
  async function openStudy() {
    if (study || opening) return;
    const request = new AbortController();
    opening = request;

    park();
    draw();
    const started = performance.now();
    const geometry = stage.querySelector('.physics-curve');
    const ink = document.createElementNS(geometry.namespaceURI, 'path');
    const coords = geometry.getAttribute('d').match(/-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?/g);
    ink.setAttribute('class', 'physics-study-ignition');
    ink.setAttribute('d', coords.filter((_, i) => i % 3 === 0).map(point => 'M' + point + 'h.5').join(''));
    geometry.after(ink);
    stage.toggleAttribute('data-study-ignition', true);
    const clear = () => { ink.remove(); stage.removeAttribute('data-study-ignition'); };
    request.signal.addEventListener('abort', clear, { once: true });
    try {
      const importRoom = import('./study-room/index.js');
      // Commit visible source particles before any synchronous WebGL or texture work.
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const { createStudy } = await importRoom;
      if (signal.aborted || request.signal.aborted) return;
      study = createStudy(stage, { started, onClose() { study=null; draw(); } });
    } catch (error) {
      if (!request.signal.aborted) empty.textContent = error.message || '书房载入失败，请重试';
    } finally {
      clear();
      if (opening === request) opening = null;
    }
  }
  function select(entry, keyboard) {
    if (opening || study) return;
    if (page==='home' && entry.id==='reading') { void openStudy(); return; }
    if (entry.partner) { openAssistant(entry.partner); return; }
    if (entry.route) { void open(entry.route, entry.options); return; }
    if (selection === entry && card.phase === 'open') return;
    const compact = ['spark', 'font', 'pet', 'style', 'coming', 'group-create'].includes(entry.id);
    card.open(entry, session => (cards ??= createCards(host)).build(entry, session, {
      close: restore => card.close(restore),
      leave: park,
    }), { keyboard, compact, canClose: () => !(window.YanlanTheme.inline.isDirty() || window.YanlanDiaryResources?.inlineMcpDirty?.()) || confirm('放弃未保存的修改？') });
  }
  function controlFor(entry, parameter, control) {
    const data = { ...entry, button: control, point: curves[key].point(parameter) };
    control.dataset.node = entry.id;
    control.setAttribute('aria-label', entry.label);
    if (!entry.partner && !entry.route) {
      control.setAttribute('aria-expanded', 'false');
      control.setAttribute('aria-controls', card.panel.id);
    }
    control.onclick = event => select(data, event.detail === 0);
    return data;
  }
  function setNodes(entries) {
    nodes = entries.map(([entry, parameter]) => {
      const control = button('physics-node', '');
      control.append(element('span', 'physics-node-label', entry.label));
      return controlFor(entry, parameter, control);
    });
    nodeGroup.replaceChildren(...nodes.map(entry => entry.button));
  }
  function drawBreadcrumb(group = browse[page]?.group) {
    if (!scenes[page]) return;
    const name = group ? '群聊' : scenes[page].label;
    const parents = page === 'home' ? [] : [['小屋', () => void open('home')]];
    if (selection) parents.push([name, () => card.close(true)]);
    breadcrumb({ label: selection?.label || name, parents });
  }
  function refreshNodes(force = false) {
    const scene = scenes[page];
    if (!scene || stage.hidden || stage.dataset.morphing === 'true' || card.active) return;
    const state = window.YanlanDiaryLive?.state;
    const current = browse[page];
    const list = page === 'partners' ? state?.partners ?? [] :
      page === 'sessions' ? (state?.conversations ?? []).filter(entry => !entry.archived) : [];
    const next = JSON.stringify([page, current?.group, current?.page, list.map(entry => [entry.id, entry.name, entry.title])]);
    if (!force && next === listSignature) return;
    listSignature = next;
    empty.textContent = '';
    if (current) {
      modeButton.hidden = false;
      utilities.replaceChildren();
      if (current.group) {
        empty.textContent = '群聊尚未开放';
        setNodes([[{ id: 'group-create', label: '添加群聊' }, .77]]);
      } else {
        current.page = Math.max(0, Math.min(current.page, Math.ceil(list.length / 4) - 1));
        const entries = (page === 'partners' ? partnerNodes : sessionNodes)(list, current.page);
        setNodes([...scene.nodes, ...entries]);
        if (!list.length) empty.textContent = page === 'partners' ? '暂无伙伴' : '暂无会话';
        if (list.length > 4) {
          for (const [label, delta] of [['上一组', -1], ['下一组', 1]]) {
            const turn = button('physics-utility', label);
            turn.disabled = delta < 0 ? current.page === 0 : (current.page + 1) * 4 >= list.length;
            turn.onclick = () => { current.page += delta; refreshNodes(true); };
            utilities.append(turn);
          }
        }
      }
    } else {
      modeButton.hidden = true;
      setNodes(scene.nodes);
    }
    motion.invalidate();
  }
  function showScene(next) {
    drawBreadcrumb();
    utilities.replaceChildren();
    modeButton.hidden = !modes[next];
    curveName.hidden = Boolean(modes[next]);
    stage.dataset.mode = '';
    modeButton.replaceChildren(element('span'));
  }
  function showNodes() {
    nodeGroup.hidden = false;
    nodeGroup.inert = false;
    nodeGroup.style.opacity = '';
    refreshNodes(true);
    draw();

  }
  function mode() {
    const current = browse[page];
    if (!current || card.active || opening || nodeGroup.inert) return;
    const change = modes[page];
    current.group = !current.group;
    key = current.group ? change.id : chartFor(page);
    empty.textContent = '';
    utilities.replaceChildren();
    nodeGroup.inert = true;
    well.clear();
    const next = key;
    motion.start('mode-nodes', 120, t => { nodeGroup.style.opacity = String(Math.min(1 - t, Number(nodeGroup.style.opacity || 1))); }, () => {
      nodeGroup.hidden = true;
      morph(next, showNodes);
    });
  }
  function update() {
    if (prefersLess()) { well.clear(); motion.finish(); }
    stage.dataset.reduced = String(prefersLess());
    const route = host.route?.() ?? { page: root.dataset.page };
    const next = document.body.dataset.auth === 'login' ? undefined : route.page;
    if (initialized && next === page) return;
    initialized = true;
    const previous = page;

    study?.dispose({restore:false});
    motion.stop('mode-nodes');
    park();
    if (next !== 'partner') { opening?.abort(); opening = null; }
    page = next;
    const hasScene = Boolean(scenes[page]);
    stage.hidden = !hasScene;
    root.toggleAttribute('data-physics-space', hasScene);
    const reverse = page === 'partners' && assistant?.visible && partnerOrigin;
    const reverseGeometry = reverse ? geometry(partnerOrigin.camera) : null;
    const assistantVisible = assistant?.update(next ? route : null, reverseGeometry);
    root.toggleAttribute('data-physics-assistant', Boolean(assistantVisible));
    if (!hasScene) {
      motion.cancel();
      camera = overview;
      stage.dataset.morphing = 'false';
      return;
    }
    key = browse[page]?.group ? modes[page].id : chartFor(page);
    stage.dataset.page = page;
    stage.dataset.curve = chartFor(page);
    stage.dataset.level = page === 'home' ? '1' : '2';

    if (reverse) {
      camera = partnerOrigin.camera;
      points = sampled('partners');
      framing = framingFor('partners');
      geometryKey = 'partners';
      stage.dataset.morphing = 'false';
      const before = camera;
      const ticket = partnerOrigin;
      setTimeout(() => {
        if (signal.aborted || page !== 'partners' || partnerOrigin !== ticket) return;
        motion.start('partner-return', assistantTiming.focus, t => { camera = blend(before, overview, t); }, () =>
          nodes.find(entry => entry.partner === ticket.id)?.button.focus({ preventScroll: true }));
      }, prefersLess() ? 0 : assistantTiming.tilt);
    } else camera = overview;
    showScene(page);
    nodeGroup.hidden = true;
    morph(key, showNodes);
    if (previous && !root.classList.contains('keyboard')) return;
    title.focus({ preventScroll: true });
  }

  modeButton.onclick = mode;
  stage.addEventListener('click', event => {
    if (event.target.classList.contains('physics-surface')) card.close(true);
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || study || stage.hidden || document.querySelector('dialog[open]')) return;
    if (card.active) { event.preventDefault(); card.close(true); }
    else if (opening) {
      opening.abort(); opening = null;
      motion.stop('assistant-entry');
      const from = camera;
      motion.start('assistant-entry', assistantTiming.focus, t => { camera = blend(from, overview, t); });
    }
  }, { signal });
  grid.addEventListener('change', () => { if (!grid.checked) { well.clear(); draw(); } }, { signal });
  window.addEventListener('resize', () => motion.invalidate(), { signal });
  document.fonts?.addEventListener('loadingdone', () => { labels.clear(); motion.invalidate(); }, { signal });
  preference.addEventListener('change', update, { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) {  well.clear(); motion.finish(); } }, { signal });
  app.addEventListener('yanlan:view', update, { signal });
  const stateObserver = new MutationObserver(update);
  stateObserver.observe(root, { attributes: true, attributeFilter: ['data-page', 'data-reduced'] });
  stateObserver.observe(document.body, { attributes: true, attributeFilter: ['data-auth'] });
  const appObserver = new MutationObserver(() => refreshNodes());
  appObserver.observe(app, { childList: true });
  update();


  return () => {
    window.YanlanTheme.inline.leaving();
    events.abort();
    opening?.abort();

    stateObserver.disconnect();
    appObserver.disconnect();
    well.clear();
    card.dispose();
    assistant?.dispose();
    study?.dispose();
    motion.cancel();
    root.removeAttribute('data-physics-space');
    root.removeAttribute('data-physics-assistant');
    stage.remove();
  };
}

// Stable per assistant, independent of the user's account preferences.
import { modelIds } from './assistant/catalog.js';
export function assistantShape(id) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return modelIds[hash % modelIds.length];
}
import { assistantRoutes } from './levels.js';
export const owns = page => Object.hasOwn(scenes, page) || assistantRoutes.has(page);
