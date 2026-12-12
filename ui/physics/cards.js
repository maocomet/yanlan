import { createWorkspace } from './workspaces.js';
import { createDiagnostics } from './diagnostics.js';
import { bindValue, preferences } from './bindings.js';
import { button, catalog, element, scrub, segmented, toggle } from './controls.js';

const fontRange = { min: 1, max: 100, step: 1, unit: 'px', pixelsPerStep: 7 };

export function createCards(host) {
  const live = window.YanlanDiaryLive;
  const fields = live ? preferences(live) : null;

  const diag = () => createDiagnostics(window.YanlanDiagnostics);
  let diagnostics;
  const delegated = (label, action, data = {}) => {
    const control = button('physics-action', label);
    Object.assign(control.dataset, { action, ...data });
    if (action === 'live-logout') control.onclick = event => {
      if (!confirm('退出当前浏览器的登录？')) event.stopPropagation();
    };
    return control;
  };
  function directory() {
    const list = element('div', 'physics-diagnostics');
    for (const { id, name } of live.state.partners) {
      const row = element('div', 'physics-directory-row');
      const open = button('physics-action', name);
      open.onclick = () => host.openAssistant(id);
      const remove = delegated('删除', 'delete-partner', { id });
      remove.setAttribute('aria-label', '删除 ' + name);
      remove.onclick = event => {
        if (!confirm('删除伙伴「' + name + '」及其会话？')) event.stopPropagation();
      };
      row.append(open, remove);
      list.append(row);
    }
    if (!list.childElementCount) list.append(element('p', 'physics-placeholder', '暂无伙伴'));
    return list;
  }
  function profile() {
    const name = live.state.profile?.name;
    const editName = delegated(name && name !== '我' ? name : '修改我的名字', 'profile-name');
    editName.setAttribute('aria-label', '修改我的名字');
    const actions = [editName,
      delegated('修改我的头像', 'profile-avatar')];
    const status = window.YanlanStatus?.snapshot();
    const content = element('template');
    content.innerHTML = live.inlineUsage?.() || '';
    const usage = content.content.textContent?.trim();
    actions.unshift(element('p', 'physics-placeholder',
      (status?.connection === 'connected' ? '云端已连接' : '离线或尚未连接') + (usage ? ' · ' + usage : '')));
    return actions;
  }
  function screen(signal) {
    const holder = element('div', 'physics-control');
    const note = element('p', 'physics-control-status', '正在读取…');
    note.setAttribute('role', 'status');
    holder.append(note);

    void window.YanlanNative.getScreenUsageState().then(result => {
      if (signal.aborted) return;
      let current = Boolean(result.enabled && result.systemGranted);
      const binding = bindValue(() => current, async value => {
        const saved = await window.YanlanNative.setScreenUsageEnabled(value);
        current = Boolean(saved.enabled && saved.systemGranted);
        if (current !== value) throw new Error('授权未更新');
      });
      holder.replaceChildren(toggle('读取屏幕使用时长', binding, signal));
    }).catch(error => { if (!signal.aborted) note.textContent = error.message; });
    return holder;
  }
  const cards = {
    coming: () => element('p', 'physics-placeholder', '未完待续 · 尚未开放'),
    style: (_, signal) => segmented('UI 风格', [['paper', '原版手绘'], ['physics', 'Physics']],
      bindValue(() => 'physics', value => window.YanlanTheme.select(value)), signal),
    spark: (_, signal) => toggle('Spark', fields.sparkEnabled, signal),
    font: (_, signal) => scrub('字体大小', fields.fontSize, signal, fontRange),
    pet: (_, signal) => segmented('小宠物', [['codex', 'Codex'], ['clawd', 'Clawd']], fields.composerPet, signal),
    'group-create': () => element('p', 'physics-placeholder', '群聊尚未开放，当前无法创建群聊。'),
    connection: (_, signal) => (diagnostics ??= diag()).connection(signal),
    events: (_, signal) => (diagnostics ??= diag()).events(signal),
    records: (_, signal) => (diagnostics ??= diag()).records(signal),
  };
  return {
    fields,
    build(entry, signal, lifecycle) {
      if (['profile', 'privacy', 'model-connections', 'mcp-skill',
        'create-partner', 'partner-directory', 'new-chat', 'session-directory'].includes(entry.id)) {
        const workspace = createWorkspace(host, { ...lifecycle, id: entry.id, label: entry.label, signal });
        const privacy = () => [
          ...(window.YanlanNative ? [delegated('查看隐私与安全', 'privacy-security'), screen(signal)] : []),
          toggle('应用内新消息提醒', fields.inAppNotifications, signal),
          delegated('登录设备', 'explain-account'), delegated('本机文件', 'local-files'),
          workspace.mount('storage'), workspace.mount('info'),
          delegated('退出当前设备登录', 'live-logout'),
        ];
        if (entry.id === 'profile') {
          workspace.root.append(...profile(), workspace.mount('gallery'));
        }
        if (entry.id === 'privacy') workspace.root.append(...privacy());
        if (entry.id === 'partner-directory') workspace.root.append(directory());
        if (entry.id === 'create-partner' || entry.id === 'new-chat') {
          queueMicrotask(() => {
            if (!signal.aborted) window.YanlanDiaryLive.action(entry.id, '', workspace.root);
          });
        }
        return workspace.root;
      }
      {
        const detach = window.YanlanTheme.inline.session({ ...lifecycle, route: () => null,
          refresh: () => false, navigate: () => false, showSheet: () => false, closeSheet: () => false });
        signal.addEventListener('abort', detach, { once: true });
      }
      return cards[entry.id](entry, signal);
    },
  };
}
