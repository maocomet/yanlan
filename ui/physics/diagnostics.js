import { bindValue } from './bindings.js';
import { button, choiceField, element, segmented } from './controls.js';

const categories = {
  all: '全部', rotation: '上下文轮换', network: '网络', timeout: '超时', http: 'HTTP',
  generation: '生成', message: '发送', sse: '回复连接', mcp: 'MCP 工具', tool: '其他工具',
  file: '文件', javascript: '界面', cancelled: '取消', observation: '观测',
};
const kinds = {
  'request.failed': '请求未完成', 'rotation.failed': '上下文轮换失败', 'generation.failed': '回复生成失败',
  'javascript.error': '界面脚本异常', 'promise.rejected': '未处理的异步异常',
  'network.online': '系统报告网络在线', 'network.offline': '系统报告网络离线',
};
const rangeOptions = [['fault', '最近故障'], ['hour', '一小时'], ['day', '一天']];
const time = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '尚无记录';
const label = e => kinds[e.kind] || categories[e.category] || e.kind;
function readout(entries) {
  const box = element('dl', 'physics-readout');
  for (const [name, value] of entries) {
    if (value === undefined || value === null || value === '') continue;
    const row = element('div');
    row.append(element('dt', '', name), element('dd', '', String(value)));
    box.append(row);
  }
  return box;
}
function observe(api, signal, update) {
  update();
  const unsubscribe = api.subscribe(update);
  signal.addEventListener('abort', unsubscribe, { once: true });
}

function detail(event, opener, holder) {
  const dialog = element('section', 'anchored-event-detail');
  dialog.setAttribute('aria-label', label(event));
  const close = button('physics-action', '← 返回事件记录');
  close.onclick = () => { dialog.remove(); opener.focus({ preventScroll: true }); };
  const diagnostic = event.diagnostic;
  const finish = event.completion;
  const values = [
    ['时间', time(event.time)], ['原因', event.summary], ['建议', event.action], ['来源', event.source],
    ['方法及路径', [event.method, event.path].filter(Boolean).join(' ')], ['HTTP 状态', event.status],
    ['耗时（ms）', event.duration], ['事件序号', event.seq], ['重试', event.retry], ['重复次数', event.count],
    ['错误代码', event.code], ['具体原因代码', diagnostic?.reason], ['SQLSTATE', event.databaseCode],
    ['异常类型', diagnostic?.errorType], ['构建版本', diagnostic?.release],
    ['请求 ID', event.requestId], ['生成 ID', event.generationId], ['任务 ID', event.taskId],
    ['模型结束原因', finish?.finish_reason], ['输出上限', finish?.output_limit], ['输出 token', finish?.output_tokens],
    ['思考 token', finish?.reasoning_tokens], ['模型轮次', finish?.response_rounds],
    ['原始错误码', diagnostic?.originCodes?.join(' · ')], ['出错位置', diagnostic?.frames?.join('\n')],
    ['前端位置', event.frames?.join('\n')],
  ];
  const copy = button('physics-action', '复制技术数据');
  const status = element('p'); status.setAttribute('role','status');
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(values.filter(([,v]) => v != null).map(([k,v]) => k + ' ' + v).join('\n')); status.textContent = '已复制'; }
    catch { status.textContent = '复制不可用。可选择文字手动复制。'; }
  };
  dialog.append(close, element('h2', '', label(event)), readout(values), copy, status);
  holder.append(dialog);
  close.focus({ preventScroll: true });
  return dialog;
}

export function createDiagnostics(api) {
  let range = 'hour', filter = 'all';
  return {
    connection(signal) {
      const holder = element('div', 'physics-diagnostics');
      observe(api, signal, () => {
        const s = api.snapshot();
        holder.replaceChildren(readout([
          ['设备网络', navigator.onLine ? '在线，服务状态需另行观测' : '离线'],
          ['当前入口', location.origin], ['最近连接结果', s.lastResult || '本次打开后尚未观测'],
          ['最近成功连接', time(s.lastSuccess)], ['观测时间', time(s.observationTime)],
          ['回复恢复', s.reconnect], ['服务端错误记录', { persistent: '已持久化', 'memory-only': '暂存内存' }[s.backendErrorStorage] || '尚未观测'],
          ['本机记录', (s.persistence === 'saved' ? '已保留' : '暂存内存') + ' · ' + s.retentionDays + ' 天／' + s.limit + ' 条'],
        ]));
      });
      return holder;
    },
    events(signal) {
      const holder = element('section', 'physics-diagnostics');
      const options = element('div');
      const selector = choiceField(options, '分类', Object.entries(categories), filter);
      const intro = element('p', 'physics-placeholder');
      const list = element('div', 'physics-diagnostic-events');
      holder.append(intro, options, list);
      let opened;
      function render() {
        const events = api.snapshot().events;
        const latest = [...events].reverse().find(event => event.severity === 'error');
        intro.textContent = latest ? '最近异常 · ' + label(latest) + ' · ' + time(latest.time) :
          '还没有记录到异常。连接失败的 DNS／TCP／TLS 阶段未知。';
        const groups = new Map();
        for (const event of events.filter(e => filter === 'all' || e.category === filter).slice(-100).reverse()) {
          const key = event.taskId || event.generationId || event.trace || event.id;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(event);
        }
        const expanded = new Set([...list.querySelectorAll('details[open]')].map(group => group.dataset.trace));
        const items = [...groups.entries()].map(([key, entries]) => {
          const group = element('details');
          group.dataset.trace = key;
          group.open = expanded.has(key);
          group.append(element('summary', '', label(entries[0]) + ' · ' + entries.length + ' 项'));
          for (const event of entries.toReversed()) {
            const row = button('physics-action', time(event.time) + ' · ' + label(event));
            row.onclick = () => { opened?.remove(); opened = detail(event, row, holder); };
            group.append(row);
          }
          return group;
        });
        list.replaceChildren(...(items.length ? items : [element('p', 'physics-placeholder', '没有符合条件的记录。')]));
      }
      selector.onchange = () => { filter = selector.value; render(); };
      signal.addEventListener('abort', () => opened?.remove(), { once: true });
      observe(api, signal, render);
      return holder;
    },
    records(signal) {
      const holder = element('section', 'physics-diagnostics');
      const status = element('p', 'physics-placeholder');
      status.setAttribute('role', 'status');
      const storage = element('p', 'physics-placeholder');
      const options = segmented('导出时间范围', rangeOptions, bindValue(() => range, async value => { range = value; }), signal);
      const exportButton = button('physics-action', '导出报告');
      const clear = button('physics-action', '清理本机记录');
      exportButton.onclick = () => {
        try {
          const json = JSON.stringify(api.report(range), null, 2);
          const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
          const download = document.createElement('a');
          download.href = url; download.download = 'yanlan-diagnostics-' + Date.now() + '.json';
          download.click();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
          status.textContent = '已交给浏览器下载。';
        } catch { status.textContent = '导出未完成，记录仍保留在本机。'; }
      };
      clear.onclick = async () => {
        if (!confirm('只清理这台设备的诊断记录？聊天、记忆和云端记录会保留。')) return;
        api.clear(); await api.flush();
        status.textContent = '本机记录已清理。';
      };
      holder.append(storage, options, exportButton, clear, status);
      observe(api, signal, () => { storage.textContent = api.snapshot().persistence === 'saved' ? '记录已持久化' : '记录暂存内存'; });
      return holder;
    },
  };
}

export function mountStandaloneDiagnostics(signal) {
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-diag-open]') || !window.YanlanDiagnostics) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const controls = createDiagnostics(window.YanlanDiagnostics);
    const dialog = element('dialog', 'physics-tech');
    dialog.setAttribute('aria-label', '离线诊断');
    const session = new AbortController();
    const close = button('physics-action', '← 返回');
    close.onclick = () => dialog.close();
    dialog.append(close, element('h2', '', '离线诊断'));
    for (const [name, title] of [['connection', '运行状态'], ['events', '事件记录'], ['records', '记录管理']]) {
      const region = element('details');
      region.open = name === 'connection';
      region.append(element('summary', '', title), controls[name](session.signal));
      dialog.append(region);
    }
    document.body.append(dialog);
    dialog.showModal();
    close.focus();
    dialog.addEventListener('close', () => { session.abort(); dialog.remove(); }, { once: true });
    signal.addEventListener('abort', () => dialog.close(), { once: true, signal: session.signal });
  }, { signal, capture: true });
}
