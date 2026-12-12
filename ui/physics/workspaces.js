import { element, button, scrub, segmented } from './controls.js';
import { bindValue } from './bindings.js';
import { assistantChildren, protectedRoute } from './levels.js';

const settingRoutes = {
  'session-directory': ['sessions'],
  'profile': ['account', 'gallery'],
  'privacy': ['account', 'storage', 'info', 'native-permissions'],
  'model-connections': ['providers', 'provider', 'function-models', 'function-model-editor'],
  'mcp-skill': ['servers', 'server', 'server-new', 'skills', 'skill-detail'],
};

const titleFor = {
  profile: '个人资料', privacy: '隐私与安全', 'model-connections': '模型与连接', 'mcp-skill': 'MCP 与 Skill',
  gallery: '头像图库', providers: 'Provider', servers: 'MCP 连接', skills: 'Skill 库',
  storage: '文件存储', info: '应用信息', 'function-models': '功能模型',
};

function enhanceBusiness(root, signal) {
  for (const picker of root.querySelectorAll('.diary-picker')) {
    const trigger = picker.querySelector('.picker-trigger');
    const panel = picker.querySelector('.picker-scroll');
    if (!trigger || !panel || panel.querySelector('input[type=search]')) continue;
    const options = [...panel.querySelectorAll('button[data-action]')];
    if (options.length < 4) continue;
    panel.setAttribute('role', 'radiogroup');
    for (const option of options) {
      option.setAttribute('role', 'radio');
      option.setAttribute('aria-checked', option.getAttribute('aria-pressed') ?? 'false');
      option.removeAttribute('aria-pressed');
    }
    const search = element('input', 'anchored-search');
    search.type = 'search';
    search.placeholder = '搜索选项';
    search.setAttribute('aria-label', (trigger.firstElementChild?.textContent ?? '') + '搜索选项');
    const empty = element('p', 'physics-placeholder', '没有符合条件的选项');
    empty.hidden = true;
    search.oninput = () => {
      const query = search.value.trim().toLocaleLowerCase();
      options.forEach(control => { control.hidden = !control.textContent.toLocaleLowerCase().includes(query); });
      empty.hidden = options.some(control => !control.hidden);
    };
    panel.prepend(search);
    panel.append(empty);
    picker.classList.add('anchored-legacy-choice');
  }
  const temperature = root.querySelector('input[name=temperature]');
  if (temperature && !temperature.hidden) {
    const label = temperature.closest('label');
    if (label && !label.querySelector('.physics-scrub')) {
      const binding = bindValue(() => Number(temperature.value), async value => {
        temperature.value = String(value);
        temperature.dispatchEvent(new Event('input', { bubbles: true }));
      }, value => { temperature.value = String(value); });
      label.before(scrub('回复温度', binding, signal, {
        min: Number(temperature.min), max: Number(temperature.max), step: Number(temperature.step), pixelsPerStep: 12,
      }));
      label.hidden = true;
    }
  }
  const context = root.querySelector('select[name="context_window_mode"]');
  if (context && !context.hidden) {
    const label = context.closest('label');
    const binding = bindValue(() => context.value, async value => {
      context.value = value;
      context.dispatchEvent(new Event('input', { bubbles: true }));
    });
    label.before(segmented('上下文模式', [...context.options].map(option => [option.value, option.text]), binding, signal));
    label.hidden = context.hidden = true;
  }
  const name = root.querySelector('#partner-name');
  if (name) name.placeholder = '助手名字';
  revealNames(root);
}

function revealNames(root) {
  for (const label of root.querySelectorAll('label')) {
    const field = label.querySelector('input:not([type=checkbox],[type=radio],[type=file],[type=hidden])');
    if (!field || field.closest('.anchored-import')) continue;
    const name = [...label.childNodes].filter(node => node !== field && !node.contains(field))
      .map(node => node.textContent.trim()).filter(Boolean).join(' ');
    if (!name) continue;
    if (!field.hasAttribute('aria-label')) field.setAttribute('aria-label', name);
    field.placeholder ||= name;
    for (const child of [...label.childNodes]) {
      if (child === field || child.contains(field)) continue;
      if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
        const text = element('span', 'sr-only', child.textContent);
        child.replaceWith(text);
      } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'SPAN' && child.textContent.trim() === name) {
        child.classList.add('sr-only');
      }
    }
  }
  for (const input of root.querySelectorAll('input[type=file]')) {
    const label = input.closest('label');
    if (label && input.name !== 'avatar') label.classList.add('anchored-import');
  }
}

// Business views mount into real connected card content. Navigation replaces only
// that outlet; the enclosing card, other folds, and the math/model view remain mounted.
export function createWorkspace(host, { id, label, pid, signal, close, leave, initial }) {
  const root = element('div', 'anchored-business');
  const inline = window.YanlanTheme.inline;
  const permitted = new Set(settingRoutes[id] ?? assistantChildren[id] ?? []);
  let route, outlet, currentTask, sheet, opener, creation, pages = [], sectionSource;
  const dialogs = document.getElementById('sheet');
  const originTitle = dialogs.querySelector('#sheet-title');
  const originBody = dialogs.querySelector('#sheet-body');
  const base = { ...host.route(), ...(pid && { pid }) };

  function clearSheet() {
    if (!sheet) return false;
    window.YanlanDiaryResources?.clearPrivateState?.({ keepDraft: false });
    sheet.remove();
    sheet = null;
    originTitle.id = 'sheet-title';
    originBody.id = 'sheet-body';
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    return true;
  }
  function showSheet(title, html, kind) {
    if (dialogs.open) return false;
    clearSheet();
    opener = document.activeElement;
    originBody.removeAttribute('id');
    originTitle.removeAttribute('id');
    sheet = element('section', 'anchored-inline-editor');
    sheet.dataset.kind = kind;
    const heading = element('h3', '', title);
    heading.id = 'sheet-title';
    const closeEditor = button('physics-action', '取消');
    closeEditor.onclick = () => {
      if (!canClose()) return;
      clearSheet();
      inline.clean();
    };
    const body = element('div');
    body.id = 'sheet-body';
    body.innerHTML = html;
    sheet.append(heading, body);
    if (!['new-chat', 'create-partner'].includes(id)) sheet.append(closeEditor);
    const destination = opener?.closest('.anchored-section')?.querySelector(':scope > .anchored-editor-slot') || root;
    if (destination !== root) destination.prepend(sheet);
    else root.append(sheet);
    window.YanlanPencilSwitch?.enhance(body);
    revealNames(body);
    return true;
  }
  function canClose() {
    return !(inline.isDirty() || window.YanlanDiaryResources?.inlineMcpDirty?.()) || confirm('放弃未保存的修改？');
  }
  function display(page, target, options = {}, preserve = false) {
    currentTask?.abort();
    currentTask = new AbortController();
    const task = currentTask;
    signal.addEventListener('abort', () => task.abort(), { once: true, signal: task.signal });
    route = { ...base, ...options, page };
    outlet = target;
    const currentRoute = route;
    const status = element('p', 'physics-placeholder', '正在读取…');
    status.setAttribute('role', 'status');
    if (!preserve) target.replaceChildren(status);
    void inline.mount({ route, target, signal: task.signal }).then(() => {
      if (task.signal.aborted || route !== currentRoute) return;
      enhanceBusiness(target, task.signal);
      for (const control of target.querySelectorAll('[data-action="new-provider"], [data-action="new-server"]')) control.remove();
    }).catch(error => {
      if (task.signal.aborted || route !== currentRoute) return;
      status.textContent = error.message;
      const retry = button('physics-action', '重试');
      retry.onclick = () => display(page, target, options);
      target.replaceChildren(status, retry);
    });
  }
  function internalBack() {
    if (clearSheet()) return;
    if (!pages.length || !canClose()) return;
    inline.clean();
    const prev = pages.pop();
    display(prev.page, outlet, prev);
  }
  function navigate(page, options) {
    if (protectedRoute(page) || !permitted.has(page)) return false;
    if (!outlet) return false;
    if (!canClose()) return true;
    clearSheet();
    if (route?.page === page && !Object.keys(options ?? {}).length) return refresh();
    if (route) pages.push(route);
    display(page, outlet, options);
    return true;
  }
  function refresh() {
    if (!route || !outlet || !outlet.isConnected) return false;
    display(route.page, outlet, route, true);
    return true;
  }
  function beginCreation(origin, kind) {
    if (id !== kind || !sheet?.contains(origin)) return;
    if (creation) return { busy: true };
    const editor = sheet;
    const stillOpen = () => !signal.aborted && sheet === editor;
    const request = creation = {
      async complete(page, options) {
        if (!stillOpen()) return;
        // The original write has committed. Replace this card's history entry
        // when navigation commits. A destination read failure can close locally.
        inline.clean();
        try { await host.navigate(page, signal, options); }
        finally { if (stillOpen()) close(true); }
      },
      release() {
        if (creation === request) creation = undefined;
        editor.removeAttribute('aria-busy');
        for (const control of controls) control.disabled = false;
      },
    };
    const controls = kind === 'new-chat' ? [...editor.querySelectorAll('[data-action="start-chat"]:enabled')] : [];
    editor.setAttribute('aria-busy', 'true');
    for (const control of controls) control.disabled = true;
    return request;
  }
  const unbind = inline.session({ route: () => route, navigate, refresh, showSheet, closeSheet: clearSheet, close, leave, beginCreation });
  signal.addEventListener('abort', () => {
    clearSheet();
    currentTask?.abort();
    inline.clean();
    unbind();
  }, { once: true });

  function content(page, target, options) {
    function select() {
      if (outlet === target || signal.aborted) return;
      if (!canClose()) return;
      clearSheet();
      inline.clean();
      pages = [];
      display(page, target, options);
    }
    select();
    return target;
  }
  function mount(page, summary, options) {
    const group = element('details', 'anchored-fold');
    const target = element('div', 'anchored-view');
    group.append(element('summary', '', summary ?? titleFor[page]), target);
    const select = () => {
      if (!group.open) return;
      if (sectionSource && sectionSource !== group) {
        if (!canClose()) { group.open = false; return; }
        sectionSource.open = false;
        inline.clean();
      }
      sectionSource = group;
      content(page, target, options);
    };
    group.addEventListener('toggle', select);
    group.addEventListener('physics-activate', select);
    return group;
  }
  function section(name, page, addAction) {
    const area = element('section', 'anchored-section');
    const header = element('header', 'anchored-section-head');
    header.append(element('h3', '', name));
    const slot = element('div', 'anchored-editor-slot');
    const list = mount(page, page === 'providers' ? '连接目录' : '连接与工具目录');
    if (addAction) {
      const add = button('anchored-primary', '添加连接');
      add.onclick = event => {
        if (sheet && slot.contains(sheet)) { if (canClose()) clearSheet(); return; }
        opener = event.currentTarget;
        list.open = true;
        list.dispatchEvent(new Event('physics-activate'));
        if (addAction === 'new-provider') {
          window.YanlanDiaryLive.action(addAction, '', add);
        } else {
          const form = element('div');
          // The original editor supplies the header/OAuth fields and validation.
          const title = '添加 MCP 连接';
          showSheet(title, '', 'mcp-editor');
          sheet.querySelector('#sheet-body').append(form);
          void window.YanlanDiaryLive.inlineOpenMcp(form).catch(error => { if (form.isConnected) form.textContent = error.message; });
        }
      };
      header.append(add);
    }
    area.append(header, slot, list);
    return area;
  }
  const header = element('header', 'anchored-section-head');
  header.append(element('h2', '', label || titleFor[id]));
  root.append(header);
  if (id === 'model-connections') root.append(section('Provider', 'providers', 'new-provider'), mount('function-models'));
  if (id === 'mcp-skill') root.append(section('MCP', 'servers', 'new-server'), mount('skills'));
  if (id === 'session-directory') {
    const search = element('input', 'anchored-search');
    search.type = 'search';
    search.placeholder = '搜索会话';
    search.setAttribute('aria-label', '搜索会话');
    const target = element('div', 'anchored-view');
    const filter = () => {
      const query = search.value.trim().toLocaleLowerCase();
      for (const row of target.querySelectorAll('.row:has([data-action="open-chat"])'))
        row.hidden = !row.textContent.toLocaleLowerCase().includes(query);
    };
    search.oninput = filter;
    target.addEventListener('click', event => {
      if (!event.target.closest('[data-action=delete-conversation]')) return;
      if (!confirm('永久删除这段会话及其消息？')) event.stopPropagation();
    }, { capture: true });
    const watch = new MutationObserver(filter);
    watch.observe(target, { childList: true, subtree: true });
    signal.addEventListener('abort', () => watch.disconnect(), { once: true });
    root.append(search, content('sessions', target));
  }
  if (assistantChildren[id]) {
    const target = element('div', 'anchored-view');
    root.append(content(id, target));
    if (initial && initial.page !== id && permitted.has(initial.page)) {
      pages.push(route);
      display(initial.page, target, initial);
    }
  }
  const subnav = button('physics-action anchored-subnav', '← 返回当前栏目');
  subnav.hidden = pages.length === 0;
  subnav.onclick = internalBack;
  root.insertBefore(subnav, header.nextSibling);
  const observer = new MutationObserver(records => {
    subnav.hidden = pages.length === 0;
    if (records.some(record => [...record.addedNodes].some(node => node.nodeType === Node.ELEMENT_NODE))) revealNames(root);
  });
  observer.observe(root, { childList: true, subtree: true });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  return { root, mount, section, showSheet, closeSheet: clearSheet, canClose };
}
