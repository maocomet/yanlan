import { modelCatalog } from './assistant/catalog.js';
import { assistantCardFor, assistantNodes, assistantRoutes, assistantTiming } from './levels.js';
import { createMotion } from './motion.js';
import { createAnchoredCard } from './anchored-card.js';
import { createWorkspace } from './workspaces.js';
import { createBreadcrumb, createLabels } from './navigation.js';
import { button, element } from './controls.js';

const emptyView = () => ({ yaw: 0, pitch: 0, zoom: 1, anchor: -1, anchorMix: 0, offset: [0, 0] });
const loadRenderer = () => import('./assistant/renderer.js');
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const interp = (a, b, t) => a + (b - a) * t;

// Keep 44px hit zones reachable even when two surface projections share depth or a seam.
export function separateAnchors(points, width, height) {
  const limits = [26, width - 26, 105, height - 50];
  const moved = points.map(([x, y]) => [clamp(x, ...limits.slice(0, 2)), clamp(y, ...limits.slice(2))]);
  for (let pass = 0; pass < 17; pass++) {
    for (let i = 0; i < moved.length; i++) {
      for (let j = i + 1; j < moved.length; j++) {
        const a = moved[i], b = moved[j];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const distance = Math.hypot(dx, dy);
        if (distance >= 48) continue;
        const angle = distance > .01 ? Math.atan2(dy, dx) : i * 2.4;
        const step = (48 - distance) * .52;
        const x = Math.cos(angle) * step, y = Math.sin(angle) * step;
        a[0] = clamp(a[0] - x, ...limits.slice(0, 2));
        b[0] = clamp(b[0] + x, ...limits.slice(0, 2));
        a[1] = clamp(a[1] - y, ...limits.slice(2));
        b[1] = clamp(b[1] + y, ...limits.slice(2));
      }
    }
  }
  return moved;
}

export function createAssistantSpace(app, host, reduced) {
  const abort = new AbortController();
  const { signal } = abort;
  const stage = element('section', 'assistant-space');
  stage.id = 'assistant-space';
  stage.hidden = true;
  stage.innerHTML = '<canvas aria-hidden="true"></canvas><img class="assistant-still" alt="" hidden>' +
    '<svg class="assistant-leaders" aria-hidden="true"><path class="assistant-source"/><path class="assistant-anchors"/></svg>' +
    '<header class="physics-heading" aria-label="当前位置"><h2 tabindex="-1"></h2></header>' +
    '<div class="assistant-orbit" tabindex="0" aria-label="使用方向键或拖动观察模型"></div>' +
    '<div class="physics-nodes" role="group" aria-label="助手设置光点"></div>' +
    '<footer class="physics-footer"><p class="physics-curve-name"></p><p class="assistant-notice" role="status"></p></footer>';
  app.before(stage);
  let canvas = stage.querySelector('canvas');
  const still = stage.querySelector('img');
  const breadcrumb = createBreadcrumb(stage.querySelector('.physics-heading'));
  const labels = createLabels();
  const orbit = stage.querySelector('.assistant-orbit');
  const group = stage.querySelector('.physics-nodes');
  const leaders = stage.querySelector('.assistant-anchors');
  const sourceLine = stage.querySelector('.assistant-source');
  const caption = stage.querySelector('.physics-curve-name');
  const notice = stage.querySelector('.assistant-notice');
  const controls = assistantNodes.map(({ route, label }, i) => {
    const node = button('physics-node assistant-node', '');
    node.dataset.node = route;
    node.setAttribute('aria-label', label);
    node.setAttribute('aria-expanded', 'false');
    node.append(element('span', 'physics-node-label', label));
    node.addEventListener('click', event => { void open(i, event.detail === 0); }, { signal });
    group.append(node);
    return node;
  });
  const api = { provided: null };
  let render, canvasEvents, warmed, prepared, current, source, request, phase, page, pointer, frame = 0, last = 0;
  let view = emptyView(), overview = emptyView(), selected = -1, seconds = 0, generation = 0;
  let visibleAnchors = [], hover = false, slowFrames = 0, passive = false, memory;
  const overviews = new Map();
  const pauseForNodes = () => hover;
  group.addEventListener('pointerover', event => { if (event.target.closest('button')) hover = true; }, { signal });
  group.addEventListener('pointerout', event => {
    if (!group.contains(event.relatedTarget)) { hover = false; last = 0; draw(); }
  }, { signal });
  group.addEventListener('focusout', () => queueMicrotask(draw), { signal });
  const animate = createMotion(draw, reduced);

  const card = createAnchoredCard({ stage, motion: animate, adapter: {
    point: entry => visibleAnchors[entry.index],
    view: () => ({ ...view, offset: [...view.offset] }),
    target: (entry, box) => {
      const width = stage.clientWidth, height = stage.clientHeight;
      const zoom = width < 620 ? 1.4 : 1.58;
      const scale = 1.55 * Math.max(1, (height - 145) / Math.min(width, 620)) / zoom;
      return { ...overview, anchor: entry.index, anchorMix: 1, zoom,
        offset: [scale * width / height * (1 - 2 * box.x / width), scale * (2 * box.y / height - 1)],
        fallback: [box.x, box.y] };
    },
    apply: (from, to, t) => {
      const fallbackFrom = from.fallback || visibleAnchors[selected]?.slice(0, 2);
      const fallbackTo = to.fallback || (selected >= 0 ? fallbackPoints(stage.clientWidth, stage.clientHeight)[selected] : null);
      view = {
        yaw: interp(from.yaw, to.yaw, t), pitch: interp(from.pitch, to.pitch, t),
        zoom: interp(from.zoom, to.zoom, t), anchor: t === 1 ? to.anchor : Math.max(from.anchor, to.anchor),
        anchorMix: interp(from.anchorMix, to.anchorMix, t),
        offset: to.offset.map((value, i) => interp(from.offset[i], value, t)),
        ...(fallbackFrom && fallbackTo && { fallback: fallbackTo.map((value, i) => interp(fallbackFrom[i], value, t)) }),
      };
    },
    selected(entry) {
      cancelAnimationFrame(frame); frame = 0; last = 0;
      releasePointer();
      overview = { ...view, offset: [...view.offset] };
      selected = entry.index;
      drawBreadcrumb();
      hover = false;
      stage.classList.add('has-selection');
      controls[selected].setAttribute('aria-expanded', 'true');
    },
    released(entry, restore) {
      selected = -1;
      drawBreadcrumb();
      hover = false;
      last = 0;
      releasePointer();
      stage.classList.remove('has-selection');
      controls[entry.index].setAttribute('aria-expanded', 'false');
      if (restore && !stage.hidden) orbit.focus({ preventScroll: true });
    },
  }});
  for (const control of controls) {
    if (control.dataset.node !== 'memory') control.setAttribute('aria-controls', card.panel.id);
    else control.removeAttribute('aria-expanded');
  }
  function fallbackPoints(width, height) {
    const bounds = Math.min(width * .65, height * .54, 540);
    return controls.map((_, i) => {
      const t = i * Math.PI * 2 / controls.length;
      return [width / 2 + Math.cos(t) * bounds / 2, height * .51 + Math.sin(t) * bounds / 2, 0];
    });
  }
  function releasePointer() {
    const id = pointer?.id;
    pointer = null;
    if (id != null && orbit.hasPointerCapture(id)) orbit.releasePointerCapture(id);
  }

  function warm() {
    warmed ??= loadRenderer().catch(() => { warmed = null; return null; });
    return warmed;
  }
  function makeRenderer(module, model, targetCanvas) {
    const renderer = module.createRenderer(targetCanvas, { transparent: true });
    if (!renderer) return null;
    try {
      renderer.setPalette('space');
      renderer.setModel(model);
      return renderer;
    } catch (error) {
      renderer.dispose();
      throw error;
    }
  }
  async function prepare(id, entrySignal) {
    if (reduced()) return;
    const model = host.assistantShape(id) || 'pendulum';
    const module = await warm();
    if (!module || entrySignal.aborted || signal.aborted) return;
    // Yield the first diagram focus frame before running synchronous WebGL setup.
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    if (entrySignal.aborted || signal.aborted) return;
    const target = canvas.cloneNode();
    let renderer;
    try {
      renderer = makeRenderer(module, model, target);
      if (!renderer) return;
      renderer.preheat();
      const release = () => {
        if (prepared?.renderer === renderer) prepared = null;
        renderer.dispose();
      };
      entrySignal.addEventListener('abort', release, { once: true });
      prepared = { id, target, renderer, take: () => entrySignal.removeEventListener('abort', release) };
    } catch { renderer?.dispose(); }
  }
  function capture(geometry) { api.provided = geometry; }
  function dispose() {
    animate.cancel();
    cancelAnimationFrame(frame);
    frame = 0; last = 0;
    canvasEvents?.abort();
    render?.dispose();
    render = null;
  }
  function hide() {
    generation++;
    request?.abort();
    request = null;
    finishMemory(false);
    if (current) overviews.set(current.id, { ...overview, offset: [...overview.offset] });
    card.reset();
    releasePointer();
    dispose();
    stage.hidden = true;
    current = undefined;
    phase = undefined;
    controls.filter(node => node.hasAttribute('aria-expanded')).forEach(node => node.setAttribute('aria-expanded', 'false'));
  }
  function fallback() {
    stage.classList.remove('tilting');
    phase = undefined;
    stage.dataset.render = 'fallback';
    still.src = window.YanlanTheme.assets + current.model + '-chalk.png';
    still.hidden = false;
    notice.textContent = '静态模型预览';
    stage.dataset.tilt = '1.000';
    draw();
  }
  async function setup(from) {
    const ticket = ++generation;
    const ready = prepared?.id === current.id ? prepared : null;
    if (ready) { prepared = null; ready.take(); }
    const module = ready ? null : await warm();
    if (ticket !== generation || !current) { ready?.renderer.dispose(); return; }
    if (!module && !ready) { fallback(); return; }
    const newCanvas = ready?.target ?? canvas.cloneNode();
    newCanvas.hidden = false;
    canvas.replaceWith(newCanvas);
    canvas = newCanvas;
    canvasEvents = new AbortController();
    const listeners = { signal: canvasEvents.signal };
    try {
      render = ready?.renderer ?? makeRenderer(module, current.model, canvas);
      if (!render) { fallback(); return; }
    } catch {
      dispose();
      fallback();
      return;
    }
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      cancelAnimationFrame(frame); frame = 0;
      animate.finish();
      fallback();
      canvas.hidden = true;
    }, listeners);
    canvas.addEventListener('webglcontextrestored', () => {
      canvas.hidden = false;
      still.hidden = true;
      stage.dataset.render = 'live';
      notice.textContent = '';
      draw();
    }, listeners);
    stage.dataset.render = 'live';
    notice.textContent = passive ? '已暂停自动运动 · 仍可拖动观察' : '';
    if (from) tilt(from, 1);
    else { phase = undefined; draw(); }
  }
  function tilt(geometry, direction, done) {
    phase = { ...geometry, progress: direction === 1 ? 0 : 1 };
    stage.classList.add('tilting');
    animate.start('tilt', assistantTiming.tilt, t => {
      phase.progress = direction === 1 ? t : 1 - t;
      stage.dataset.tilt = phase.progress.toFixed(3);
    }, () => {
      phase = undefined;
      stage.classList.remove('tilting');
      done?.();
    }, t => t);
  }
  function draw() {
    if (stage.hidden || !current || document.hidden) return;
    const width = stage.clientWidth, height = stage.clientHeight;
    if (!width || !height) return;
    const running = stage.dataset.render === 'live';
    if (running) {
      render.resize(width, height, true);
      render.draw({ width, height, seconds, ...view, navigation: true, transition: phase });
    }
    const loading = stage.dataset.render === 'loading';
    sourceLine.setAttribute('d', loading && source ? 'M' + source.points.map(pair => pair.join(' ')).join('L') : '');
    const showNodes = !phase && !loading && stage.dataset.render !== 'suspended';
    group.inert = !showNodes || card.active || Boolean(memory);
    group.hidden = !showNodes;
    if (showNodes) {
      const points = running ? render.projectAnchors() : fallbackPoints(width, height);
      if (!running && selected >= 0 && view.fallback) points[selected] = view.fallback;
      visibleAnchors = points;
      const solved = memory ? points : separateAnchors(points, width, height);
      if (selected >= 0) solved[selected] = points[selected];
      leaders.setAttribute('d', memory ? '' : points.map(([x, y], i) => `M${x} ${y}L${solved[i][0]} ${solved[i][1]}`).join(''));
      if (selected < 0 && !memory) labels.place(controls, solved, width, height, [[0, 0, width, 72], [0, height - 58, width, height]]);
      controls.forEach((node, i) => {
        node.style.transform = `translate(${solved[i][0]}px,${solved[i][1]}px)`;
        node.toggleAttribute('data-selected', i === selected);
      });
    } else leaders.removeAttribute('d');
    stage.dataset.camera = view.zoom.toFixed(3);
    stage.dataset.yaw = view.yaw.toFixed(5);
    stage.dataset.pitch = view.pitch.toFixed(5);
    stage.dataset.offset = view.offset.map(value => value.toFixed(4)).join(',');
    card.draw();
    if (canPlay() && !frame) frame = requestAnimationFrame(tick);
  }
  function canPlay() {
    return !passive && !document.hidden && !stage.hidden && stage.dataset.render === 'live' &&
      !reduced() && !card.active && !memory && !phase && !pointer && !pauseForNodes();
  }
  function tick(now) {
    frame = 0;
    if (!canPlay()) { last = 0; return; }
    const interval = now - last;
    if (last && interval < 32) { frame = requestAnimationFrame(tick); return; }
    if (last) {
      slowFrames = interval > 79 ? slowFrames + 1 : Math.max(0, slowFrames - 1);
      seconds += Math.min(interval / 1000, .1);
      if (slowFrames >= 12) {
        passive = true;
        notice.textContent = '已暂停自动运动 · 仍可拖动观察';
      }
    }
    last = now;
    draw();
  }
  async function open(index, keyboard, initial) {
    if (!current || phase || request || memory || card.active) return;
    const entry = assistantNodes[index];
    if (entry.route === 'memory') {
      void openMemory(index);
      return;
    }
    card.open({ ...entry, index }, session => createWorkspace(host, {
      id: entry.route, label: entry.label, pid: current.id, signal: session, initial,
      close: restore => card.close(restore),
      leave: () => { card.reset(); view = overview; releasePointer(); },
    }).root, { keyboard, canClose: () => !(window.YanlanTheme.inline.isDirty() || window.YanlanDiaryResources?.inlineMcpDirty?.()) || confirm('放弃未保存的修改？') });
  }
  function finishMemory(restore) {
    const session=memory;
    if (!session) return;
    memory=undefined;
    session.endOverlay?.();
    session.abort.abort();
    session.field?.dispose();
    session.style?.remove();
    delete stage.dataset.memoryFocus;
    animate.stop('memory-focus');
    stage.inert=false;
    view=session.before;
    overview=session.before;
    if (session.snapshot) {
      if (restore&&current) {
        if (!session.restoring) void setup().finally(()=>session.snapshot.remove());
      } else session.snapshot.remove();
    }
    if (restore) {
      draw();
      orbit.focus({preventScroll:true});
    }
  }
  async function openMemory(index) {
    const person={...current};
    const before={...view,offset:[...view.offset]};
    const abort=new AbortController();
    const session=memory={abort,before};
    const focused=t=>({
      ...before,zoom:interp(before.zoom,1.4,t),anchor:index,
      anchorMix:t,offset:before.offset.map(value=>interp(value,0,t)),
    });
    const theme=window.YanlanTheme;
    const historyKey='physicsMemorySpace';
    history.pushState({...history.state,page:'memory',[historyKey]:person.id},'','#memory');
    session.endOverlay=theme.inline.overlay({
      pop(event) {
        if (event.state?.[historyKey]===person.id) return true;
        if (event.state?.page==='partner'&&event.state.pid===person.id) {
          if (!session.field) finishMemory(true);
          return true;
        }
        finishMemory(false);
        return false;
      },
      leave:()=>finishMemory(false),
    });
    const legacy=()=>void host.navigate('memory',new AbortController().signal,{pid:person.id});
    releasePointer();
    cancelAnimationFrame(frame);frame=0;last=0;
    stage.inert=true;
    stage.dataset.memoryFocus='in';
    animate.start('memory-focus',assistantTiming.focus,t=>{view=focused(t);});
    const sheet=element('link');
    sheet.rel='stylesheet';
    sheet.href=window.YanlanTheme.assets+'field.css';
    session.style=sheet;
    const styles=new Promise((resolve,reject)=>{
      sheet.onload=resolve;sheet.onerror=()=>reject(new Error('记忆空间样式读取失败'));
      abort.signal.addEventListener('abort',resolve,{once:true});
    });
    document.head.append(sheet);
    try {
      const [module]=await Promise.all([import('./memory/field.js'),styles]);
      // Commit the real source focus frame before synchronous GL setup.
      await new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
      if (abort.signal.aborted||memory!==session) return;
      const business=module.createMemoryBusiness(window.YanlanDiaryLive,person.id,{
        signal:abort.signal,legacy,
        globalModels:()=>void host.navigate('function-models',new AbortController().signal),
      });
      function suspendAssistant() {
        if (!render||session.snapshot) return;
        draw();
        const snapshot=element('canvas','assistant-memory-still');
        snapshot.width=canvas.width;
        snapshot.height=canvas.height;
        snapshot.getContext('2d').drawImage(canvas,0,0);
        session.snapshot=snapshot;
        canvas.after(snapshot);
        dispose();
        stage.dataset.render='suspended';
      }
      session.field=module.mountMemory(stage.parentElement,{
        business,name:person.name,legacy,
        restore(t) {
          if (stage.dataset.memoryFocus!=='out') {
            stage.dataset.memoryFocus='out';
            animate.stop('memory-focus');
            session.returnFrom=view;
          }
          const from=session.returnFrom;
          view=t===1?before:{
            ...from, zoom:interp(from.zoom,before.zoom,t),
            anchorMix:interp(from.anchorMix,0,t),
            offset:from.offset.map((value,i)=>interp(value,before.offset[i],t)),
          };
          if (session.snapshot && !session.restoring && t>=.10) {
            session.restoring=setup().finally(()=>session.snapshot.remove());
          } else if (render) draw();
        },
        onEntered:suspendAssistant,
        onExit:()=>finishMemory(true),
      });
      session.field.enter();
    } catch {
      if (abort.signal.aborted) return;
      function failed() {
        if (current?.id!==person.id) return;
        notice.replaceChildren(document.createTextNode('记忆空间读取失败 '));
        const fallbackButton=button('physics-action','打开原版记忆');
        fallbackButton.onclick=legacy;
        notice.append(fallbackButton);
      }
      addEventListener('popstate',failed,{once:true,signal});
      history.back();
    }
  }
  function drawBreadcrumb() {
    if (!current) return;
    const parents = [['小屋', () => jump('home')], ['伙伴', () => jump('partners')]];
    if (selected >= 0) parents.push([current.name, () => card.close(true)]);
    breadcrumb({ label: assistantNodes[selected]?.label ?? current.name, parents });
  }
  function jump(page) {
    if (request || !card.permitsExit()) return;
    const ticket = new AbortController();
    request = ticket;
    void host.navigate(page, ticket.signal).finally(() => { if (request === ticket) request = null; });
  }
  function close() {
    if (memory) {if (!memory.field) history.back();return;}
    if (card.active) card.close(true);
    else if (request) { request.abort(); request = null; }
    else host.back();
  }

  function update(route, from) {
    const next = route?.page;
    const previous = page;
    page = next;
    if (next !== previous) hover = false;
    if (!assistantRoutes.has(next)) {
      if (current && next === 'partners' && from && render && !reduced()) {
        card.reset();
        view = overview;
        tilt(from, -1, hide);
      } else hide();
      return false;
    }
    const partner = window.YanlanDiaryLive?.state.partners.find(person => person.id === route.pid);
    if (!partner) { hide(); return false; }
    const fresh = current?.id !== partner.id;
    if (fresh) {
      dispose();
      const model = host.assistantShape(partner.id) || 'pendulum';
      current = { id: partner.id, name: partner.name, model };
      source = api.provided; api.provided = null;
      stage.hidden = false;
      stage.dataset.model = model;
      stage.dataset.assistant = partner.id;
      stage.dataset.render = 'loading';
      stage.dataset.tilt = source ? '0.000' : '1.000';
      const { yaw, pitch, name } = modelCatalog[model];
      overview = overviews.get(partner.id) ?? { ...emptyView(), yaw, pitch };
      view = { ...overview };
      selected = -1;
      seconds = 0;
      slowFrames = 0;
      passive = false;
      still.hidden = true;
      caption.textContent = name;
      notice.textContent = '正在准备模型…';
      void setup(source).then(() => {
        const index = assistantNodes.findIndex(node => node.route === assistantCardFor(next));
        if (index >= 0 && !stage.hidden && current?.id === partner.id) void open(index, false, route);
      });
    }
    current.name = partner.name;
    drawBreadcrumb();
    draw();
    return true;
  }

  document.addEventListener('yanlan:assistant-name', event => {
    if (event.detail.id === current?.id) { current.name = event.detail.name; drawBreadcrumb(); }
  }, { signal });
  document.fonts?.addEventListener('loadingdone', () => { labels.clear(); draw(); }, { signal });
  orbit.addEventListener('click', () => { if (card.active) card.close(true); }, { signal });
  orbit.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || phase || card.active) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    orbit.setPointerCapture(event.pointerId);
  }, { signal });
  orbit.addEventListener('pointermove', event => {
    if (pointer?.id !== event.pointerId) return;
    view.yaw -= (event.clientX - pointer.x) * .008;
    view.pitch = clamp(view.pitch + (event.clientY - pointer.y) * .008, -.62, .73);
    pointer.x = event.clientX; pointer.y = event.clientY;
    draw();
  }, { signal });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    orbit.addEventListener(event, value => {
      if (pointer?.id !== value.pointerId) return;
      releasePointer(); overview = { ...view }; draw();
    }, { signal });
  }
  orbit.addEventListener('keydown', event => {
    if (!event.key.startsWith('Arrow') || card.active) return;
    event.preventDefault();
    if (event.key === 'ArrowLeft') view.yaw -= .14;
    if (event.key === 'ArrowRight') view.yaw += .14;
    if (event.key === 'ArrowUp') view.pitch = clamp(view.pitch - .12, -.62, .73);
    if (event.key === 'ArrowDown') view.pitch = clamp(view.pitch + .12, -.62, .73);
    overview = { ...view }; draw();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || memory?.field || stage.hidden || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    close();
  }, { signal });
  window.addEventListener('resize', draw, { signal });
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
    if (reduced()) animate.finish();
    draw();
  }, { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelAnimationFrame(frame); frame = 0; last = 0; animate.finish(); }
    else draw();
  }, { signal });
  window.addEventListener('pagehide', () => {finishMemory(false);dispose();}, { signal });
  window.addEventListener('pageshow', event => { if (event.persisted && current) void setup(); }, { signal });

  return { warm, prepare, capture, update, get visible() { return !stage.hidden; }, dispose() {
    abort.abort();
    hide();
    card.dispose();
    stage.remove();
  } };
}
