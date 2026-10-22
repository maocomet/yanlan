/* eslint-disable @typescript-eslint/no-unused-vars -- Keep the supplied animation and its catch bindings verbatim. */
function ylSplash(){
  var el=document.getElementById('yl-splash');if(!el)return;
  var seen=false;try{seen=sessionStorage.getItem('yl-splash')==='1'}catch(e){}
  if(seen){el.remove();return}            // 同一次打开只放一遍
  try{sessionStorage.setItem('yl-splash','1')}catch(e){}
  var reduce=false;try{reduce=matchMedia('(prefers-reduced-motion: reduce)').matches}catch(e){}
  var timer=setTimeout(done,reduce?700:2500);
  function done(){clearTimeout(timer);el.classList.add('yl-out');setTimeout(function(){el.remove()},520)}
  el.addEventListener('click',done);       // 点一下就跳过
}

// 页面初始化时调用一次：
// ylSplash();
/* eslint-enable @typescript-eslint/no-unused-vars */

// Host integration. The supplied SVG, keyframes and ylSplash timeline stay intact.
(() => {
  let settled = false;
  const status = (text) => {
    document.querySelectorAll('[data-boot-status]').forEach(el => { el.textContent = text; });
  };
  function fail() {
    settled = true;
    document.getElementById('yl-splash')?.click();
    const root = document.getElementById('app');
    if (!root) return;
    const main = document.createElement('main');
    main.className = 'page boot-page';
    main.dataset.bootFailed = 'true';
    const message = document.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = '加载失败，请检查网络后重试。聊天和草稿不会被清除。';
    const retry = document.createElement('a');
    retry.href = location.pathname + location.search + location.hash;
    retry.textContent = '重新加载';
    retry.dataset.bootRetry = '';
    const diagnostics = document.createElement('button');
    diagnostics.className = 'quiet';
    diagnostics.dataset.diagOpen = '';
    diagnostics.textContent = '查看本机诊断';
    main.append(message, retry, diagnostics);
    root.replaceChildren(main);
  }
  window.YanlanSplash = {
    status,
    ready(text = '已准备好') { settled = true; status(text); },
    fail,
  };
  const overlay = document.getElementById('yl-splash');
  overlay?.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      overlay.click();
    }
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
  ylSplash();
  if (overlay?.isConnected) {
    const underneath = [document.getElementById('app'), document.getElementById('floatingSpark')].filter(Boolean);
    const previous = underneath.map(el => el.inert);
    underneath.forEach(el => { el.inert = true; });
    const removed = new MutationObserver(() => {
      if (overlay.isConnected && !overlay.classList.contains('yl-out')) return;
      underneath.forEach((el, index) => { el.inert = previous[index]; });
      removed.disconnect();
    });
    removed.observe(document.body, { childList: true });
    removed.observe(overlay, { attributes: true, attributeFilter: ['class'] });
  }
})();
