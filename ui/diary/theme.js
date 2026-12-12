(() => {
function createInlineBridge() {
  let current, source, returning, overlay, sequence = 0;
  return {
    attach(value) { source = value; },
    mount(visit) { return source?.mount(visit); },
    isDirty() { return source?.isDirty(); },
    clean() { source?.clean(); },
    setChoice(make) { this.choice = make; },
    session(controller) {
      const marker = ++sequence;
      const page = history.state?.page;
      current = { controller, marker, page };
      history.pushState({ ...history.state, physicsCard: marker }, '', location.href);
      return () => {
        if (current?.marker !== marker) return;
        current = null;
        if (history.state?.physicsCard === marker) {
          returning = page;
          history.back();
        }
      };
    },
    overlay(controller) {
      overlay=controller;
      return ()=>{if (overlay===controller) overlay=undefined;};
    },
    onPopState(event) {
      if (overlay?.pop(event)) return true;
      if (returning === event.state?.page && returning) { returning = null; return true; }
      if (!current || event.state?.page !== current.page || event.state?.physicsCard === current.marker) return false;
      const { controller, marker } = current;
      if (!controller.close(true)) history.pushState({ ...event.state, physicsCard: marker }, '', location.href);
      return true;
    },
    leaving() {
      const covered=Boolean(overlay);
      overlay?.leave();overlay=undefined;
      const replace = current && history.state?.physicsCard === current.marker;
      const controller = current?.controller;
      current = null;
      controller?.leave();
      returning = null;
      return covered||Boolean(replace);
    },
    route: () => current?.controller.route(),
    navigate: (page, options) => current?.controller.navigate(page, options),
    refresh: () => current?.controller.refresh(),
    showSheet: (title, html, kind) => current?.controller.showSheet(title, html, kind),
    closeSheet: () => current?.controller.closeSheet(),
    beginCreation: (origin, kind) => current?.controller.beginCreation?.(origin, kind),
    active: () => Boolean(current),
  };
}

const key = 'yanlan.ui.style.v1';
const root = document.documentElement;
const revision = new URL(document.currentScript.src).searchParams.get('rev');
const assets = '/physics/' + revision + '/';
const recovery = document.getElementById('theme-recovery');
const inline = createInlineBridge();
let active, pending, navigate, route, back, redraw, owns;
const params = new URL(location.href);
const reset = params.searchParams.get('style') === 'paper';
if (reset) {
  params.searchParams.delete('style');
  history.replaceState(history.state, '', params);
  try { localStorage.removeItem(key); } catch {}
}
function remember(value) {
  try { localStorage.setItem(key, value); }
  catch { window.YanlanStatus?.notice('本机无法保存风格，仅本次生效'); }
}
function clear() {
  pending?.abort();
  pending = null;
  const previous = active;
  active = null;
  const restore = owns?.(route?.()?.page);
  previous?.();
  owns = undefined;
  root.dataset.uiStyle = 'paper';
  root.removeAttribute('data-physics-space');
  root.removeAttribute('data-physics-assistant');
  document.querySelector('#theme-style')?.remove();
  document.querySelectorAll('#physics-stage,#assistant-space').forEach(node => node.remove());
  if (restore && document.body.dataset.auth === "ready") redraw();
  if (history.state?.physicsCard) {
    const {physicsCard, ...base} = history.state;
    history.replaceState(base, '', location.href);
  }
}
function fallback(){
  clear();
  remember('paper');
  recovery.hidden = false;
  window.YanlanStatus?.notice('风格加载失败，已恢复原版手绘');
}
async function select(value, startup=false) {
  if (value === 'physics' && pending) return;
  if (active && value === 'physics') return;
  if (!startup && (inline.isDirty() || window.YanlanDiaryResources?.inlineMcpDirty?.())) {
    window.YanlanStatus?.notice('请先保存当前修改');
    return;
  }
  clear();
  if (value !== 'physics') {
    if (!startup) remember('paper');
    return;
  }
  const ticket = pending = new AbortController();
  const { signal } = ticket;
  const link = document.createElement('link');
  link.id = 'theme-style';
  link.rel = 'stylesheet';
  link.media = 'not all';
  link.href = assets + 'physics.css';
  const styles = new Promise((resolve,reject) => {
    link.onload = resolve;
    link.onerror = reject;
    signal.addEventListener('abort',resolve,{once:true});
  });
  document.head.append(link);
  const timer = setTimeout(()=>{if (ticket === pending) fallback()},15000);
  try {
    const [renderer] = await Promise.all([import(assets+'physics.js'), styles]);
    if (signal.aborted) return;
    root.dataset.uiStyle = 'physics';
    link.media = 'all';
    const grid = new EventTarget();
    grid.checked = true;
    owns = renderer.owns;
    active = renderer.mount({route, back, grid, navigate, assistantShape: renderer.assistantShape});
    pending = null;
    if (owns(route().page)) redraw();
    if (!startup) remember('physics');
  } catch {
    if (!signal.aborted) fallback();
  } finally { clearTimeout(timer); }
}
window.YanlanTheme = { inline, select, assets,
  owns: page => owns?.(page),
  attachNavigation(open,current,previous,render) {
    redraw=render;
    navigate=open; route=current; back=previous;
    recovery.hidden = true;
    try { if (!window.YanlanNative && !reset && localStorage.getItem(key)==='physics') void select('physics',true); } catch {}
  },
};
document.addEventListener('click', event=>{
  const control=event.target.closest('[data-ui-choice]');
  if (control) void select(control.dataset.uiChoice);
});
window.addEventListener('error',event=>{
  if (event.filename?.startsWith(location.origin+assets)) fallback();
});
})();
