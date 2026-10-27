// The supplied drawing plays immediately; only real application readiness releases it.
(() => {
  const overlay = document.getElementById('yl-splash');
  const started = performance.now();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let settled = false, ready = false, leaving = false, timer;
  const underneath = [document.getElementById('app'), document.getElementById('floatingSpark')].filter(Boolean);
  const previous = underneath.map(el => el.inert);
  function status(text) {
    document.querySelectorAll('[data-boot-status]').forEach(el => { el.textContent = text; });
  }
  function exit() {
    if (leaving) return;
    leaving = true; clearTimeout(timer);
    underneath.forEach((el, i) => { el.inert = previous[i]; });
    overlay?.classList.add('yl-out');
    setTimeout(() => overlay?.remove(), reduced ? 0 : 520);
  }
  function fail() {
    if (leaving && !ready) return;
    settled = true; ready = false; status('加载失败'); exit();
    const root = document.getElementById('app');
    if (!root) return;
    const main = document.createElement('main'); main.className = 'page boot-page'; main.dataset.bootFailed = 'true';
    const message = document.createElement('p'); message.setAttribute('role', 'alert'); message.textContent = '加载失败，请检查网络后重试。';
    const retry = document.createElement('a'); retry.href = location.pathname + location.search + location.hash; retry.textContent = '重新加载'; retry.dataset.bootRetry = '';
    const diagnostics = document.createElement('button'); diagnostics.className = 'quiet'; diagnostics.dataset.diagOpen = ''; diagnostics.textContent = '查看本机诊断';
    main.append(message, retry, diagnostics); root.replaceChildren(main);
  }
  window.YanlanSplash = {
    status, fail,
    ready(text = '已准备好') {
      if (leaving) return;
      settled = true; ready = true; status(text);
      overlay?.setAttribute('aria-busy', 'false');
      overlay?.setAttribute('aria-label', '檐岚已就绪，点击进入');
      overlay?.setAttribute('role', 'button'); overlay?.classList.add('yl-ready');
      timer = setTimeout(exit, Math.max(0, (reduced ? 0 : 2200) - (performance.now() - started)));
    },
  };
  overlay?.addEventListener('click', () => { if (ready) exit(); });
  overlay?.addEventListener('keydown', event => {
    if (ready && ['Enter', ' '].includes(event.key)) { event.preventDefault(); exit(); }
  });
  window.addEventListener('error', event => {
    if (settled) return;
    const source = event.target?.src || event.filename;
    if (source && ['/app.js', '/live.js'].includes(new URL(source, location.href).pathname)) fail();
  }, true);
  window.addEventListener('unhandledrejection', () => { if (!settled) fail(); });
  document.addEventListener('DOMContentLoaded', () => {
    if (!window.YanlanDiaryLive || document.body.dataset.diaryBoot !== 'started') fail();
  }, { once: true });
  if (overlay && getComputedStyle(overlay).position !== 'fixed') overlay.remove();
  if (overlay?.isConnected) underneath.forEach(el => { el.inert = true; });
})();
