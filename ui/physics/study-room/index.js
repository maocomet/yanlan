import { mountRoom } from '../room/room.js';
import { createFolio } from './folios.js';
import { button, element, readerPaper } from './paper.js';
import { createParticleSurface, pageTransition, roomTransition } from './particles.js';

const marker = 'yanlanStudySpace';
const path = '/reading';
const size = 9;
const fixed = [
  { slot:8, entry:{ id:'folio:import', title:'导入书籍', kind:'import' } },
  { slot:9, entry:{ id:'folio:record', title:'共读记录', kind:'record' } },
  { slot:10, entry:{ id:'folio:binding', title:'共读设置', kind:'binding' } },
];
const regularSlots = [0,1,2,3,4,5,6,7,11];
const errors = error => error?.message || '未完成，请重试';

function createShell() {
  const root = element('section');
  root.id = 'physics-study';
  root.setAttribute('aria-label','第一视角书房');
  root.innerHTML = `
    <section class="study-room-world" data-style="print" data-render="loading">
      <div id="study-stage" tabindex="-1" role="group" aria-label="第一视角三维书房" aria-describedby="study-help">
        <canvas aria-hidden="true"></canvas>
        <img id="study-still" data-print-src="${window.YanlanTheme.assets}room-print.png" data-src="${window.YanlanTheme.assets}room-fallback.png" alt="书房静态构图" hidden>
        <div id="study-look" aria-hidden="true"><div id="study-stick" hidden></div></div>
      </div>
      <header class="study-room-bar">
        <button class="study-room-control" type="button" data-study-back>返回小屋</button>
        <div class="study-room-tools">
          <button class="study-room-control" type="button" data-style="print" aria-pressed="true">版画</button>
          <button class="study-room-control" type="button" data-style="lines" aria-pressed="false">线条</button>
        </div>
      </header>
      <section class="study-catalog" aria-label="当前书架分组"></section>
      <footer class="study-room-foot">
        <p class="study-keyboard-only" id="study-help" role="status">正在绘制书房…</p>
        <button class="study-room-control" type="button" id="study-reset" hidden>复位</button>
        <button class="study-room-control" type="button" id="study-exit" hidden>退出书本</button>
        <button class="study-room-control" type="button" id="study-retry" hidden>重试三维</button>
      </footer>
    </section>
    <section class="study-paper-layer" hidden></section>
    <canvas class="study-particles" aria-hidden="true" hidden></canvas>
    <p class="study-status" role="status"></p>
    <input type="file" aria-label="导入 EPUB 或 TXT" accept=".epub,.txt" hidden>
    <button class="study-room-control study-cancel" type="button">取消</button>`;
  return root;
}

export function createStudy(math, { onClose, started = performance.now() }) {
  const live = window.YanlanDiaryLive;
  if (!live?.isAuthenticated()) throw Error('请先登录');
  const controller = new AbortController(), {signal} = controller;
  const shell = createShell();
  const world = shell.querySelector('.study-room-world');
  const paperLayer = shell.querySelector('.study-paper-layer');
  const catalog = shell.querySelector('.study-catalog');
  const status = shell.querySelector('.study-status');
  const upload = shell.querySelector('input[type=file]');
  const roomBack = shell.querySelector('[data-study-back]');
  const cancelButton = shell.querySelector('.study-cancel');
  const canvas = shell.querySelector('.study-particles');
  const particles = createParticleSurface(canvas, signal);
  const token = crypto.randomUUID(), base = { ...history.state }, oldURL = location.href;
  const svg = math.querySelector('.physics-diagram'), curve = svg.querySelector('.physics-curve');
  const grid = [...svg.querySelectorAll('rect,.physics-warped-grid,.physics-axes,.physics-ticks')];
  const ink = [curve, ...math.querySelectorAll('.physics-heading,.physics-footer,.physics-nodes,.physics-node-leaders')];
  const api = (url, options = {}) => live.api(url, { ...options, signal:options.signal ? AbortSignal.any([signal,options.signal]) : signal });
  const initialFocus = math.querySelector('[data-node="reading"]');
  let room, phase = 'waiting', alive = true, ready = false, session, folio, reader, libraryReady = false, library = [], group = 0;
  let pendingHistory = false, pendingLibrary = false, leaveAfterBook = false, uploading = false, loadEpoch = 0, enabled = true;
  let roomEntry, watchdog, libraryDeadline;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const entry = roomTransition(particles, curve, fadeSymbols, {started});
  let entryAnimation;
  const inHistory = () => history.state?.[marker]?.token === token;
  const depth = () => inHistory() ? history.state[marker].depth : 0;
  function mark(depth) {
    history.pushState({ ...base, [marker]:{token,depth} }, '', '#study-room');
  }
  function setPhase(next) {
    phase = next;
    shell.dataset.phase = next;
    document.documentElement.toggleAttribute('data-study-paper', ['preparing','bridge','paper','unbridge'].includes(next));
    world.inert = !['room','door'].includes(next);
    paperLayer.inert = next !== 'paper';
    cancelButton.hidden = !['waiting','entry','preparing'].includes(next);
    roomBack.hidden = next !== 'room' || room?.mode !== 'fallback' || !!session;
    catalog.inert = next !== 'room' || !!session || uploading;
    shell.querySelectorAll('.study-room-tools [data-style]').forEach(toggle => { toggle.disabled = !!session; });
  }
  function feedback(text = '') { status.textContent = text; }
  function fadeSymbols(grids, marks) {
    grid.forEach(el => { el.style.opacity = grids === 1 ? '' : String(grids); });
    ink.forEach(el => { el.style.opacity = marks === 1 ? '' : String(marks); });
  }
  function clearPaper() {
    if (reader) window.YanlanReading.close();
    reader?.remove();
    reader = null;
    folio?.dispose();
    folio = null;
    paperLayer.hidden = true;
    paperLayer.style.opacity = '';
    paperLayer.style.removeProperty('--study-text-opacity');
  }
  function dispose({restore = true} = {}) {
    if (!alive) return;
    alive = false;
    clearTimeout(watchdog);
    clearTimeout(libraryDeadline);
    controller.abort();
    session?.controller.abort();
    clearPaper();
    room?.dispose();
    shell.remove();
    fadeSymbols(1,1);
    math.inert = false;
    document.documentElement.removeAttribute('data-study-space');
    document.documentElement.removeAttribute('data-study-paper');
    if (restore && inHistory()) history.replaceState(base, '', oldURL);
    if (restore && initialFocus?.isConnected) initialFocus.focus({preventScroll:true});
    onClose?.();
  }

  function getPlacements() {
    const books = library.slice(group * size, (group + 1) * size);
    return [...fixed, ...books.map((entry, i) => ({slot:regularSlots[i],entry:{...entry,kind:'book'}}))]
      .sort((a,b) => a.slot-b.slot);
  }
  function refreshCatalog() {
    catalog.replaceChildren();
    for (const {entry} of getPlacements()) {
      const select = button(entry.title, () => {
        if (room.mode==='fallback') { if (pick(entry)) void focused({book:entry}); }
        else room.choose(entry.id);
      });
      if (entry.author) select.append(element('small','',entry.author));
      select.disabled = entry.kind==='import' && !enabled;
      select.dataset.catalogId = entry.id;
      catalog.append(select);
    }
    if (!library.length && libraryReady) catalog.append(element('p','','暂无藏书，可导入 EPUB 或 TXT。'));
    const count = Math.max(1,Math.ceil(library.length/size));
    const nav = element('nav','study-catalog-nav');
    const previous = button('‹', () => switchGroup(-1), 'study-room-control');
    const next = button('›', () => switchGroup(1), 'study-room-control');
    previous.setAttribute('aria-label','上一组藏书'); next.setAttribute('aria-label','下一组藏书');
    previous.disabled = group===0; next.disabled = group>=count-1;
    nav.append(previous,element('span','',(group+1)+' / '+count),next);
    catalog.append(nav,button('刷新书架', () => void loadLibrary(), 'study-room-control'));
    if (room?.mode==='live') catalog.append(button('开门返回小屋', () => void leaveDoor(), 'study-room-control'));
  }
  function switchGroup(delta) {
    if (session || phase!=='room') return;
    group = Math.max(0,Math.min(Math.ceil(library.length/size)-1,group+delta));
    room.setCatalog(getPlacements());
    refreshCatalog();
  }
  async function loadLibrary(find) {
    if (pendingLibrary || session) return false;
    pendingLibrary = true;
    try {
      const shelf = await api(path+'/library');
      if (!alive || session) return false;
      library = shelf.books;
      libraryReady = true;
      enabled = shelf.enabled !== false;
      const index = find ? library.findIndex(entry => entry.id===find) : -1;
      group = index < 0 ? Math.max(0,Math.min(group,Math.ceil(library.length/size)-1)) : Math.floor(index/size);
      room.setCatalog(getPlacements());
      refreshCatalog();
      return true;
    } catch (error) {
      if (alive) feedback('书架读取失败。'+errors(error));
      return false;
    } finally { pendingLibrary = false; }
  }
  function pick(book) {
    if (!alive || phase !== 'room' || session || pendingHistory || uploading) return false;
    if (book.kind === 'import') {
      if (enabled) upload.click();
      else feedback('当前书房暂不能导入书籍');
      return false;
    }
    feedback();
    const selection = { book, controller:new AbortController() };
    if (book.kind === 'book') selection.details = api(path+'/books/'+encodeURIComponent(book.id),{signal:selection.controller.signal})
      .then(data => ({data}),error => ({error}));
    session = selection;
    mark(2);
    setPhase('room');
    return true;
  }

  function readerHost(ticket, preloaded) {
    const selection = session;
    const paper = readerPaper(() => alive && loadEpoch===ticket && !signal.aborted);
    paper.preloaded = preloaded;
    return {
      api: (url, options = {}) => api(url, {...options,
        signal: url.endsWith('/progress') ? undefined : selection.controller.signal}),
      paper,
      ui:{
        get state() { return live.state; },
        back: () => back({ chromeClosed:true }),
        notice: feedback,
        async go(page, route) {
          if (page!=='reading-reader' || route.bid!==reader?.dataset.studyBook) return;
          await mountReader(route);
          reader?.querySelector('.reading-pages')?.focus({preventScroll:true});
        },
      },
    };
  }
  async function mountReader(route, preloaded) {
    const ticket = ++loadEpoch;
    if (reader) window.YanlanReading.close();
    reader?.remove();
    const target = element('div');
    reader = target;
    target.dataset.studyBook = route.bid;
    paperLayer.append(target);
    try {
      if (preloaded?.error) throw preloaded.error;
      if (preloaded && preloaded.id!==route.bid) throw Error('取出的书与阅读数据不一致');
      await window.YanlanReading.reader(target,route,readerHost(ticket,preloaded));
      if (!alive || ticket!==loadEpoch) return null;
      return target.querySelector('.reading-pages');
    } catch (error) {
      if (ticket!==loadEpoch || !alive) return null;
      window.YanlanReading.close();
      target.replaceChildren();
      target.className='study-reader';
      const retry = element('div','study-sheet study-reader-error');
      retry.append(element('p','',errors(error)),button('重试', () => void retryReader(route)),button('返回', () => back({chromeClosed:true})));
      target.append(retry);
      return retry;
    }
  }
  async function retryReader(route) {
    const target = await mountReader(route);
    target?.focus?.({preventScroll:true});
  }
  async function openRecord(route) {
    if (phase!=='paper' || !folio || !alive) return;
    // Fetch the exact historical book before hiding the folio. Keep its page on missing books.
    const data = await api(path+'/books/'+encodeURIComponent(route.bid),{signal:session.controller.signal});
    if (!folio || !alive || phase!=='paper') return;
    if (data.id!==route.bid) throw Error('这条共读记录的书籍已不可用');
    folio.root.hidden = true;
    await mountReader(route,data);
    reader?.querySelector('.reading-pages')?.focus({preventScroll:true});
  }
  async function focused(selection) {
    const current = session;
    if (!alive || !current || current.book!==selection?.book || phase!=='room') return;
    room.freeze(true);
    setPhase('preparing');
    paperLayer.hidden = false;
    paperLayer.style.opacity = '0';
    feedback('正在读取…');
    let target;
    if (current.book.kind==='book') {
      const result = await current.details;
      if (!alive || current!==session || phase!=='preparing') return;
      if (result.error) {
        target = await mountReader({bid:current.book.id,rid:null}, {id:current.book.id, error:result.error});
      } else target = await mountReader({bid:current.book.id,rid:null},result.data);
    } else {
      folio = createFolio(current.book.kind,{api,state:live.state,openRecord,close:() => back(),signal:current.controller.signal});
      paperLayer.append(folio.root);
      target = folio.sheet;
      void folio.load();
    }
    if (!target || !alive || current!==session || phase!=='preparing') return;
    feedback();
    setPhase('bridge');
    if (selection.project) await pageTransition(particles,selection,target.getBoundingClientRect(),(a,b,box) => fadePaper(a,b,target,box),false);
    if (!alive || current!==session || phase!=='bridge') return;
    setPhase('paper');
    fadePaper(1,1,target);
    if (folio) folio.focus();
    else target.focus({preventScroll:true});
  }
  function fadePaper(opacity, text, target, box) {
    paperLayer.style.opacity = '1';
    paperLayer.style.setProperty('--study-text-opacity',String(text));
    target.style.opacity = box ? String(opacity) : '';
    target.style.transformOrigin = box ? 'top left' : '';
    target.style.transform = box ? `translate(${box.x}px,${box.y}px) scale(${box.sx},${box.sy})` : '';
  }
  function backLayers() {
    if (reader && window.YanlanReading.back()) return true;
    if (folio && reader) {
      ++loadEpoch;
      window.YanlanReading.close();
      reader.remove();
      reader = null;
      folio.root.hidden = false;
      void folio.load(false,folio.root.dataset.folioId);
      folio.focus();
      return true;
    }
    return !!folio?.back();
  }
  async function returnBook() {
    if (!session || ['unbridge','closing'].includes(phase)) return;
    const visible = ['paper','bridge'].includes(phase);
    const selection = room.selection();
    const target = reader?.querySelector('.study-sheet') ?? folio?.sheet;
    ++loadEpoch;
    if (reader) window.YanlanReading.close();
    particles.cancel();
    if (visible && target && selection?.side) {
      setPhase('unbridge');
      room.reframe();
      await pageTransition(particles,selection,target.getBoundingClientRect(),(a,b,box) => fadePaper(a,b,target,box),true);
      if (!alive || phase!=='unbridge') return;
    }
    clearPaper();
    feedback();
    setPhase('closing');
    session.controller.abort();
    room.freeze(false);
    room.cancel();
    if (!room.active) finishedBook();
  }
  function finishedBook() {
    if (!session) return;
    session.controller.abort();
    session = null;
    pendingHistory = false;
    setPhase('room');
    if (leaveAfterBook) { leaveAfterBook=false; void leave(); }
  }
  async function leave(opened = false) {
    if (!alive || phase==='leaving') return;
    const animate = !reduced.matches && ['room','door'].includes(phase) && room?.mode==='live';
    particles.cancel();
    room?.freeze(true);
    setPhase('leaving');
    feedback();
    if (animate) {
      const snapshot = room.capture({ drawn:opened, scale:.64 });
      if (snapshot) {
        const exit = roomTransition(particles,curve,fadeSymbols,{reverse:true,duration:opened ? 2720 : 3500});
        exit.target(snapshot);
        await exit.play();
      }
    }
    dispose();
  }
  async function leaveDoor() {
    if (phase!=='room' || session || pendingHistory || room.mode!=='live') return;
    setPhase('door');
    const opened = await room.openDoor(780);
    if (alive && phase==='door') await leave(opened);
  }
  function action(name) {
    if (phase!=='room' || session || uploading) return;
    if (name==='door') void leaveDoor();
    else if (name==='shelf-next') switchGroup(1);
    else if (name==='shelf-previous') switchGroup(-1);
    else if (name==='shelf-refresh') void loadLibrary();
  }
  function back({chromeClosed = false} = {}) {
    if (!alive || pendingHistory || ['door','leaving','unbridge','closing'].includes(phase)) return;
    if (!chromeClosed && backLayers()) return;
    if (depth()) {
      pendingHistory=true;
      history.back();
    } else if (session) void returnBook();
    else void leave();
  }
  function pop(event) {
    if (!alive) return;
    event.stopImmediatePropagation();
    pendingHistory = false;
    if (session) {
      if (event.state?.[marker]?.token === token && event.state[marker].depth===1 && backLayers()) {
        mark(2);
        return;
      }
      leaveAfterBook = event.state?.[marker]?.token !== token;
      void returnBook();
    } else if (phase!=='door') void leave();
  }
  async function readyFrame(drawn = false) {
    if (!ready || !room || !['waiting','entry'].includes(phase) || roomEntry) return;
    roomEntry = room.capture({drawn,scale:.64});
    if (!roomEntry) return;
    clearTimeout(watchdog);
    shell.setAttribute('data-target-ready','');
    room.freeze(true);
    entry.target(roomEntry);
    setPhase('entry');
    if (!reduced.matches) await entryAnimation;
    if (!alive || phase!=='entry') return;
    roomEntry = null;
    setPhase('room');
    if (!pendingLibrary) refreshCatalog();
    room.freeze(false);
    shell.querySelector('#study-stage').focus({preventScroll:true});
  }
  function contextMode(mode) {
    if (!alive) return;
    if (mode==='fallback' && ['waiting','entry'].includes(phase)) {
      clearTimeout(watchdog);
      particles.cancel();
      fadeSymbols(1,1);
      setPhase('room');
      room?.freeze(false);
      feedback('三维书房暂不可用。');
      refreshCatalog();
    } else if (mode==='fallback' && phase==='room' && session) back({chromeClosed:true});
    else if (phase==='room' && !session) { setPhase('room'); refreshCatalog(); }
  }

  math.inert=true;
  document.documentElement.setAttribute('data-study-space','');
  document.body.append(shell);
  setPhase('waiting');
  mark(1);
  if (!reduced.matches) entryAnimation = entry.play();
  const libraryLoad = loadLibrary();
  const prepared = () => {
    if (!alive) return;
    ready=true;
    if (room?.mode==='live') room.requestFrame();
  };
  libraryDeadline = setTimeout(prepared,1250);
  void libraryLoad.finally(() => { clearTimeout(libraryDeadline); prepared(); });
  room = mountRoom(world,{ catalog:getPlacements(), blocked:() => phase!=='room' || pendingHistory,
    onPick:pick, onAction:action, onFrame:() => void readyFrame(true), onFocus:selection => void focused(selection),
    onDismiss:() => back({chromeClosed:true}), onIdle:finishedBook, onMode: mode => queueMicrotask(() => contextMode(mode)) });
  refreshCatalog();
  watchdog = setTimeout(() => {
    room.useFallback();
    feedback('三维准备超时，可重试或从静态书架选书。');
  },8000);
  // Pointer/keyboard activity stays owned by the math, room, bridge, or paper layer.
  window.addEventListener('popstate',pop,{capture:true,signal});
  window.addEventListener('keydown',event => {
    if (event.key!=='Escape') return;
    if (event.defaultPrevented || event.target.closest?.('dialog[open]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    back();
  },{signal});
  window.addEventListener('pagehide',() => dispose({restore:false}),{signal});
  roomBack.onclick = cancelButton.onclick = () => back();
  shell.querySelector('#study-retry').addEventListener('click',() => { feedback(); },{signal});
  upload.addEventListener('change',async () => {
    const file=upload.files[0];
    if (!file || uploading || !alive) return;
    uploading=true;
    catalog.inert=true;
    feedback('正在导入…');
    try {
      const form = new FormData();
      form.append('file',file);
      const result=await api(path+'/import',{method:'POST',body:form});
      if (!alive) return;
      if (await loadLibrary(result.id)) {
        const title=library.find(book=>book.id===result.id)?.title || file.name;
        feedback((result.duplicate ? '书架中已有《' : '已导入《')+title+'》');
      }
    } catch (error) {
      if (alive) feedback(errors(error));
    } finally { upload.value=''; uploading=false; catalog.inert=!alive||!!session; }
  },{signal});
  return { dispose, back };
}
