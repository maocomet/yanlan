export const assistantNodes = [
  ['basic', '基础信息'], ['prompt', '提示词'], ['memory', '记忆'],
  ['tools', 'MCP 工具'], ['partner-skills', 'Skill'], ['wakeups', '定时唤醒'],
  ['local-tools', '本地工具'], ['history', '查看历史聊天'], ['model', '其他设置'],
].map(([route, label]) => ({ route, label }));

export const assistantChildren = {
  basic: ['basic', 'gallery'],
  prompt: ['prompt'],
  tools: ['tools'],
  'partner-skills': ['partner-skills', 'skill-detail'],
  wakeups: ['wakeups', 'wakeup-detail', 'wakeup-history', 'wakeup-run'],
  'local-tools': ['local-tools', 'rotation-detail', 'rotation-runs', 'rotation-tasks'],
  history: ['history'],
  model: ['model'],
};

export const assistantCardFor = page => Object.hasOwn(assistantChildren, page) ? page :
  Object.keys(assistantChildren).find(id => assistantChildren[id].includes(page));
export const assistantRoutes = new Set([
  'partner', ...Object.values(assistantChildren).flat().filter(page => page !== 'gallery' && page !== 'skill-detail'),
]);
export const protectedRoute = page => page === 'chat' || page?.startsWith('reading') ||
  page === 'memory' || page?.startsWith('memory-');

export const spaceTiming = Object.freeze({ tilt: 960, focus: 470, grow: 405, shrink: 330, resize: 350 });
export const assistantTiming = Object.freeze({ focus: 400, tilt: 1030 });
export const prefersLess = () => matchMedia('(prefers-reduced-motion: reduce)').matches ||
  document.documentElement.dataset.reduced === 'true';
