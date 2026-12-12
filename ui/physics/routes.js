const node = (id, label, route) => ({ id, label, route });
const chart = (name, label, nodes = []) => ({ name, label, nodes });

export const charts = {
  home: chart('复合正弦', '小屋', [
    [node('partners', '伙伴', 'partners'), .078], [node('chat', '聊天', 'sessions'), .218],
    [node('diagnostics', '诊断', 'diagnostics'), .37], [node('settings', '设置', 'settings'), .5],
    [node('appearance', '外观', 'appearance'), .63], [node('reading', '书房', 'reading'), .782],
    [node('coming', '未完待续'), .922],
  ]),
  partners: chart('高斯波包', '伙伴', [[node('partner-directory', '伙伴目录'), .045], [node('create-partner', '添加伙伴'), .93]]),
  chat: chart('单通道波形', '聊天', [[node('session-directory', '会话目录'), .045], [node('new-chat', '新会话'), .93]]),
  settings: chart('对数螺线', '设置', [
    [node('profile', '个人资料'), .046], [node('privacy', '隐私与安全'), .26],
    [node('model-connections', '模型与连接'), .53], [node('mcp-skill', 'MCP 与 Skill'), .80],
  ]),
  appearance: chart('玫瑰曲线', '外观', [
    [node('spark', 'Spark'), 0], [node('style', 'UI 风格'), .20], [node('font', '字体大小'), .40], [node('pet', '小宠物'), .60],
  ]),
  diagnostics: chart('阻尼振荡', '诊断', [
    [node('connection', '运行状态'), .058], [node('events', '事件记录'), .36],
    [node('records', '记录管理'), .70],
  ]),
  reading: chart('椭圆', '书房'),
  detail: chart('正弦曲线', ''),
};

export const scenes = {
  ...Object.fromEntries(['home', 'partners', 'settings', 'appearance', 'diagnostics'].map(page => [page, charts[page]])),
  sessions: charts.chat,
};

export const modes = {
  partners: { id: 'spectrum', forward: '切换到群聊 · 频谱', reverse: '切换到普通伙伴 · 波包' },
  sessions: { id: 'combined', forward: '切换到群聊 · 波形叠加', reverse: '切换到伙伴聊天 · 单波' },
};

export function chartFor(page) {
  if (page === 'sessions') return 'chat';
  if (page?.startsWith('reading')) return 'reading';
  if (page === 'partner') return 'partners';
  return Object.hasOwn(charts, page) ? page : 'detail';
}

const indexes = [.19, .38, .59, .79];
export function partnerNodes(partners, page) {
  return partners.slice(page * 4, page * 4 + 4).map(({ id, name }, i) =>
    [{ id: 'partner-' + id, label: name, partner: id }, indexes[i]]);
}
export function sessionNodes(sessions, page) {
  return sessions.slice(page * 4, page * 4 + 4).map(({ id, title, partner }, i) =>
    [{ id: 'session-' + id, label: title, route: 'chat', options: { cid: id, pid: partner } }, indexes[i]]);
}
