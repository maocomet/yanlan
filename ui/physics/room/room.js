import { Vector3 } from 'three';
import { createScene } from './scene.js';
import { room, turn, walk } from './locomotion.js';
import { animating, bookFrame, moveView, selectBook, timing, viewing } from './motion.js';
import { attachGestures } from './interaction.js';

export function mountRoom(root, options = {}) {
  const stage = root.querySelector('#study-stage');
  const surface = root.querySelector('#study-look');
  const stick = root.querySelector('#study-stick');
  const still = root.querySelector('#study-still');
  const hint = root.querySelector('#study-help');
  const reset = root.querySelector('#study-reset');
  const exit = root.querySelector('#study-exit');
  const retry = root.querySelector('#study-retry');
  const styleButtons = [...root.querySelectorAll('button[data-style]')];
  let style = root.dataset.style === 'lines' ? 'lines' : 'print';
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const keyboard = matchMedia('(hover: hover) and (pointer: fine)');
  const worldPoint = new Vector3();
  const marker = 'yanlanStudyBook';
  const keys = { KeyW: [0, 1], KeyS: [0, -1], KeyA: [-1, 0], KeyD: [1, 0] };
  const held = new Set();
  let canvas = stage.querySelector('canvas');
  let scene, life, contextEvents, resize, cancelGestures;
  let view = { ...room.initial }, plan, resetMove, doorMove, phase = 'idle';
  let frame = 0, previous, renderMode = 'loading', pendingBack = false, frozen = false;
  let catalog = options.catalog;
  let stickX = 0, stickY = 0;

  const compress = values => values.map(value => +value.toFixed(5));
  const roaming = () => !plan && !resetMove && !pendingBack && !doorMove;
  const moving = () => Boolean(plan ? animating(plan) : resetMove || doorMove || (roaming() && (stickX || stickY || held.size)));
  function gestureMode() {
    if (frozen || options.blocked?.() || renderMode !== 'live' || !stage.dataset.camera) return null;
    if (plan) return 'book';
    return roaming() ? 'walk' : null;
  }
  const hints = {
    approach: '靠近书架…', pulling: '抽出…', presenting: '移至眼前…', opening: '展开…',
    pageTurning: '翻页…', focusing: '聚焦…', focused: '点书外空白退出',
    unfocusing: '回到双页…', closing: '合上…', returning: '归位…',
  };
  function show() {
    if (stage.dataset.phase === phase && root.dataset.render === renderMode) return;
    const live = renderMode === 'live';
    root.dataset.render = renderMode;
    options.onMode?.(renderMode);
    stage.dataset.phase = phase;
    canvas.hidden = !live;
    still.hidden = renderMode !== 'fallback';
    retry.hidden = renderMode !== 'fallback';
    reset.hidden = !live || Boolean(plan);
    exit.hidden = !live || !plan;
    stage.tabIndex = live ? 0 : -1;
    stage.setAttribute('aria-label', plan ? '三维书本，按 Escape 退出' : keyboard.matches ?
      '第一视角书房，WASD 移动，方向键转头，数字 1 至 3 取书' : '第一视角三维书房');
    const text = renderMode === 'fallback' ? '三维暂不可用 · 静态构图' :
      renderMode === 'loading' ? '正在绘制书房…' :
      phase === 'spread' ? '滑动翻页 · 点页内聚焦 · 点空白退出' :
      hints[phase] ?? (keyboard.matches ? 'WASD 移动 · 拖动转头 · 点书脊取书' : '左下拖动走路 · 滑动转头 · 点书脊取书');
    if (hint.textContent !== text) hint.textContent = text;
  }

  function screen(point) {
    return scene.project(point).map(Math.round);
  }
  function record(calls) {
    stage.dataset.camera = JSON.stringify(compress(scene.metrics()));
    stage.dataset.drawCalls = calls;
    const book = plan?.book;
    if (book) {
      const metrics = book.metrics();
      stage.dataset.book = book.id;
      stage.dataset.transform = JSON.stringify({
        position: compress(book.root.position.toArray()), quaternion: compress(book.root.quaternion.toArray()),
        parent: book.root.parent === book.home.parent ? 'shelf' : 'room',
        opening: +metrics.opening.toFixed(5), sheet: +metrics.sheet.toFixed(5),
        innerLeft: compress(metrics.innerLeft), innerRight: compress(metrics.innerRight),
        bend: metrics.bend.map(compress), bindingZ: +metrics.bindingZ.toFixed(5), turns: compress(metrics.coverTurns),
      });
      if (phase === 'spread' || phase === 'focused') {
        const marks = {};
        for (const side of ['left', 'right']) {
          marks[side] = [.53, .87].map(u => screen(book.root.localToWorld(book.pagePoint(side, u, .5))));
        }
        stage.dataset.pages = JSON.stringify(marks);
      }
    } else {
      delete stage.dataset.book;
      delete stage.dataset.transform;
      delete stage.dataset.pages;
    }
    if (options.onAction) {
      stage.dataset.actions = JSON.stringify(scene.actionPoints());
      stage.dataset.door = (doorMove?.amount ?? Number(phase === 'door-open')).toFixed(3);
    }
    if (phase !== 'idle') return;
    stage.dataset.spines = JSON.stringify(scene.books.map(book => [
      book.id, screen(book.spine.getWorldPosition(worldPoint)), compress(book.root.position.toArray()),
      compress(book.root.quaternion.toArray()),
    ]));
  }

  function schedule() {
    if (!frame && !frozen && scene && renderMode === 'live' && !document.hidden) frame = requestAnimationFrame(draw);
  }
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    previous = undefined;
  }
  function clearInput() {
    held.clear();
    cancelGestures?.();
    stickX = stickY = 0;
  }
  function draw(now) {
    frame = 0;
    if (!scene || frozen || document.hidden || renderMode !== 'live') return;
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) { previous = undefined; return; }
    scene.resize(width, height);
    const elapsed = previous == null ? 0 : now - previous;
    const transition = motion.matches ? Infinity : Math.min(105, elapsed);
    const prior = phase;
    let doorDone;
    if (doorMove) {
      doorMove.amount = motion.matches ? 1 : Math.min(1, (now - doorMove.started) / doorMove.duration);
      const p = doorMove.amount;
      const ease = p * p * (3 - 2 * p);
      scene.doorOpen(ease);
      view.z = doorMove.startZ - Math.max(0, doorMove.startZ - 3.77) * ease;
      if (p === 1) { doorDone = doorMove.resolve; doorMove = undefined; phase = 'door-open'; }
    }
    if (plan) {
      ({ view, phase } = bookFrame(scene, plan, transition));
      if (phase === 'idle') {
        plan = undefined;
        if (document.activeElement === exit) stage.focus({ preventScroll: true });
      }
    } else {
      if (resetMove) {
        view = moveView(resetMove, transition);
        if (resetMove.elapsed === resetMove.duration) { resetMove = undefined; phase = 'idle'; }
      } else if (roaming()) {
        let x = stickX, y = stickY;
        for (const key of held) { x += keys[key][0]; y += keys[key][1]; }
        if (x || y) walk(view, x, y, elapsed);
      }
      scene.pose(view);
    }
    record(scene.render());
    show();
    previous = moving() ? now : undefined;
    if (moving()) schedule();
    options.onFrame?.();
    doorDone?.(true);
    if (prior !== phase && phase === 'focused' && plan && !plan.returning) options.onFocus?.(selection());
    if (prior !== phase && phase === 'idle') options.onIdle?.();
  }

  function resetView() {
    clearInput();
    resetMove = viewing(view, room.initial, timing.reset);
    phase = 'resetting';
    show();
    schedule();
  }
  function begin(book) {
    if (!roaming()) return;
    if (!book || options.onPick?.(book) === false) return;
    clearInput();
    plan = selectBook(book, view);
    if (!options.onPick && !history.state?.[marker]) history.pushState({ [marker]: book.id }, '');
    phase = 'approach';
    show();
    schedule();
  }
  function clearMarker() {
    if (options.onPick) { options.onDismiss?.(); return; }
    if (!history.state?.[marker] || pendingBack) return;
    pendingBack = true;
    history.back();
  }
  function cancelBook(fromPop = false) {
    if (plan && !plan.returning) {
      clearInput();
      plan.returning = true;
      plan.paperTarget = Math.round(plan.paper);
      schedule();
    }
    if (!fromPop) clearMarker();
  }
  function onPop(event) {
    pendingBack = false;
    if (event.state?.[marker]) {
      if (!plan) history.replaceState(null, '');
    } else if (plan) cancelBook(true);
  }
  function hit(x, y) {
    return scene.hitBook(plan.book, x, y, stage.getBoundingClientRect());
  }
  function turnLeaf(target) {
    if (phase !== 'spread' || plan.paper === target || plan.returning) return;
    plan.paperTarget = target;
    phase = 'pageTurning';
    show();
    schedule();
  }
  function tap(x, y) {
    if (!plan) {
      const target = scene.pick(x, y, stage.getBoundingClientRect());
      if (typeof target === 'string') options.onAction?.(target);
      else if (target) begin(target);
      return;
    }
    if (plan.returning) return;
    const result = hit(x, y);
    if (!result) { cancelBook(); return; }
    if (phase !== 'spread' || !['left', 'right'].includes(result.face)) return;
    if (result.edge) {
      turnLeaf(result.face === 'right' ? 1 : 0);
    } else {
      plan.focusSide = result.face;
      phase = 'focusing';
      show();
      schedule();
    }
  }

  function clearFrameState() {
    for (const key of ['book', 'transform', 'pages', 'camera', 'spines', 'drawCalls']) delete stage.dataset[key];
  }

  function fallback() {
    stop();
    clearInput();
    if (plan) {
      plan.book.restore();
      scene?.syncBooks();
      view = plan.from;
      plan = undefined;
    }
    resetMove = undefined;
    doorMove?.resolve(false);
    doorMove = undefined;
    phase = 'idle';
    clearFrameState();
    if (!options.onPick) clearMarker();
    renderMode = 'fallback';
    updateStill();
    show();
  }
  function release() {
    stop();
    doorMove?.resolve(false);
    doorMove = undefined;
    clearFrameState();
    contextEvents?.abort();
    scene?.dispose();
    scene = undefined;
  }
  function updateStill() {
    const source = style === 'print' ? still.dataset.printSrc : still.dataset.src;
    if (still.getAttribute('src') !== source) still.src = source;
  }

  function setStyle(next) {
    if (next === style) return;
    style = next;
    root.dataset.style = style;
    for (const button of styleButtons) button.setAttribute('aria-pressed', String(button.dataset.style === style));
    scene?.setStyle(style);
    if (renderMode === 'fallback') updateStill();
    else schedule();
  }

  function open() {
    release();
    const next = canvas.cloneNode(false);
    canvas.replaceWith(next);
    canvas = next;
    try { scene = createScene(canvas, { style, catalog, furnished: Boolean(options.onAction) }); } catch (error) {
      console.warn('书房三维初始化失败', error);
      scene = undefined;
    }
    if (!scene) { fallback(); return; }
    contextEvents = new AbortController();
    const { signal } = contextEvents;
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); fallback(); }, { signal });
    canvas.addEventListener('webglcontextrestored', () => {
      renderMode = 'live';
      show();
      schedule();
    }, { signal });
    renderMode = 'live';
    show();
    schedule();
  }

  function start() {
    life = new AbortController();
    const { signal } = life;
    cancelGestures = attachGestures(surface, stick, {
      mode: gestureMode,
      look(x, y) { turn(view, x, y); schedule(); },
      input(x, y) { stickX = x; stickY = y; if (x || y) schedule(); },
      tap,
      swipe(x, y, target) { if (phase === 'spread' && hit(x, y)) turnLeaf(target); },
    }, signal);
    reset.addEventListener('click', resetView, { signal });
    exit.addEventListener('click', () => cancelBook(), { signal });
    retry.addEventListener('click', open, { signal });
    for (const button of styleButtons) {
      button.addEventListener('click', () => setStyle(button.dataset.style), { signal });
    }
    if (!options.onPick) window.addEventListener('popstate', onPop, { signal });
    window.addEventListener('blur', clearInput, { signal });
    document.addEventListener('keydown', event => {
      if (options.onPick || event.key !== 'Escape' || renderMode !== 'live') return;
      event.preventDefault();
      if (plan) cancelBook();
      else resetView();
    }, { signal });
    document.addEventListener('keyup', event => held.delete(event.code), { signal });
    stage.addEventListener('keydown', event => {
      if (gestureMode() !== 'walk') return;
      if (Object.hasOwn(keys, event.code)) {
        event.preventDefault();
        held.add(event.code);
        schedule();
        return;
      }
      const arrows = { ArrowLeft: [-26, 0], ArrowRight: [26, 0], ArrowUp: [0, 22], ArrowDown: [0, -22] };
      if (Object.hasOwn(arrows, event.key)) {
        event.preventDefault();
        turn(view, ...arrows[event.key]);
        schedule();
      } else if (['1', '2', '3'].includes(event.key)) {
        event.preventDefault();
        begin(options.onPick ? scene.books.filter(book => book.kind !== 'import')[(Number(event.key) - 1)] : scene.books[(Number(event.key) - 1) * 4 + 1]);
      }
    }, { signal });
    motion.addEventListener('change', () => { previous = undefined; schedule(); }, { signal });
    window.addEventListener('resize', () => { clearInput(); previous = undefined; schedule(); }, { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { clearInput(); stop(); }
      else schedule();
    }, { signal });
    resize = new ResizeObserver(schedule);
    resize.observe(stage);
    if (!options.onPick && history.state?.[marker]) history.replaceState(null, '');
    open();
  }

  function selection() {
    if (!plan) return null;
    const { book, focusSide: side } = plan;
    return {
      book, side,
      project(u, v) {
        return scene.project(book.root.localToWorld(book.pagePoint(side, u, v)));
      },
    };
  }
  function reframe() {
    if (!scene || renderMode !== 'live' || !stage.clientWidth || !stage.clientHeight) return false;
    scene.resize(stage.clientWidth,stage.clientHeight);
    if (plan) bookFrame(scene,plan,0);
    else scene.pose(view);
    return true;
  }
  function capture({ drawn = false, scale = 1 } = {}) {
    if (!drawn && !reframe()) return null;
    // Copy in the same turn as the draw; WebGL does not preserve the back buffer.
    if (!drawn) scene.render();
    const image = document.createElement('canvas');
    image.width = Math.max(1, Math.round(canvas.width * scale));
    image.height = Math.max(1, Math.round(canvas.height * scale));
    image.getContext('2d', { willReadFrequently: true }).drawImage(canvas, 0, 0, image.width, image.height);
    return image;
  }
  function freeze(value) {
    if (frozen === value) return;
    frozen = value;
    if (value) { clearInput(); stop(); }
    else schedule();
  }
  function setCatalog(entries) {
    if (plan) return false;
    catalog = entries;
    scene?.setCatalog(catalog);
    schedule();
    return true;
  }
  start();
  return {
    capture, freeze, setCatalog, selection, reframe, requestFrame: schedule, useFallback() { release(); fallback(); },
    openDoor(duration) {
      if (doorMove || plan || renderMode !== 'live') return Promise.resolve(false);
      clearInput();
      phase = 'door-opening';
      return new Promise(resolve => {
        doorMove = {duration, amount:0, started:performance.now(), startZ:view.z, resolve};
        show();
        schedule();
      });
    },
    cancel: () => cancelBook(true),
    choose: id => gestureMode() === 'walk' && begin(scene.books.find(book => book.id === id)),
    get active() { return Boolean(plan); },
    get phase() { return phase; },
    get mode() { return renderMode; },
    dispose() {
      clearInput();
      life.abort();
      resize.disconnect();
      release();
    },
  };
}
