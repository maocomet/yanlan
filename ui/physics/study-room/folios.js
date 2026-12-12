import { button, element, flip, heading } from './paper.js';

const path = '/reading';
const labels = { active:'共读中', paused:'已暂停', closing:'正在生成摘要', finished:'已结束', error:'共读异常' };
const message = error => error?.message || '读取失败，请重试';

function stamp(agent, actors) {
  const icon = element('span', 'study-stamp', agent.name.slice(0,1));
  const person = actors.partners.find(person => person.id === agent.id);
  const asset = actors.avatars.find(asset => asset.id === person?.avatar);
  if (asset?.src && /^\/api\/v1\/avatar-assets\/[^/]+\/content$/.test(asset.src)) {
    const img = element('img');
    img.src = asset.src;
    img.alt = '';
    icon.replaceChildren(img);
  }
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

export function createFolio(type, { api, state, openRecord, close, signal }) {
  const controller = new AbortController();
  signal.addEventListener('abort', () => controller.abort(), { once:true });
  const catalogSignal = controller.signal;
  const record = type === 'record';
  const root = element('section', 'study-folio-book');
  root.dataset.folio = type;
  const sheet = element('article', 'study-sheet');
  sheet.setAttribute('aria-label', record ? '共读记录册' : '共读设置册');
  sheet.tabIndex = 0;
  const nav = element('nav', 'study-folio-controls');
  const previous = button('‹ 上一页', () => void turn(-1)), next = button('下一页 ›', () => void turn(1));
  const position = element('span');
  nav.append(previous, button('返回书房', close), position, next);
  root.append(sheet, nav);
  let index = 0, rows = [], data, cursor, pending = false, error = '', expanded = false, choose, drag, muteUntil = 0;
  let viewTitle, foot;

  function current(item) { return (rows[index]?.id ?? null) === (item?.id ?? null); }
  function setFeedback(value) { if (root.isConnected) foot.textContent = value; }
  function entry(label, value) {
    const row = element('div','study-entry');
    row.append(element('span','',label), element('span','',value));
    return row;
  }
  function render() {
    const item = rows[index];
    const { running, block } = heading(record ? '共读档案' : '共读设置', record ? 'RECORD' : 'BINDING',
      record ? '共读记录' : '绑定聊天框', record ? 'READING JOURNAL' : 'READING BINDINGS');
    viewTitle = block;
    const content = element('div','study-folio-content');
    foot = element('p','study-folio-status', error);
    foot.setAttribute('role','status');
    choose = null;
    if (pending && !item) content.append(element('p','','正在读取…'));
    else if (!item && !error) content.append(element('p','',record ? '还没有共读记录' : '还没有可设置的伙伴'));
    if (error) content.append(button('重试', () => void load(false, item?.id), 'study-record-open'));
    if (item) {
      if (record) renderRecord(content, item);
      else renderAgent(content, item);
    }
    content.append(foot);
    sheet.replaceChildren(running, block, content, element('footer', 'study-folio', String(item ? index + 1 : 0).padStart(2,'0')));
    previous.disabled = pending || index === 0;
    next.disabled = pending || (index >= rows.length - 1 && !cursor);
    position.textContent = rows.length ? (index + 1) + ' / ' + rows.length + (cursor ? '+' : '') : '0 / 0';
    root.dataset.folioIndex = String(index);
    if (item) root.dataset.folioId = item.id;
    else delete root.dataset.folioId;
  }
  function renderRecord(content, row) {
    content.append(element('h2','',row.title), entry('伙伴', Array.isArray(row.participants) && row.participants.length ? row.participants.join('、') : '暂无伙伴'),
      entry('日期',row.created_at ? new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium'}).format(new Date(row.created_at)) : '日期未知'),
      entry('状态',labels[row.status] ?? row.status));
    const open = button('进入本次共读　›', async () => {
      if (pending) return;
      open.disabled = pending = true;
      setFeedback('正在读取本次共读…');
      try {
        const detail = await api(path+'/rooms/'+encodeURIComponent(row.id), {signal:catalogSignal});
        if (catalogSignal.aborted || !current(row)) return;
        if (detail.room.id !== row.id || detail.room.book_id !== row.book_id) throw Error('这条记录的书籍发生变化，请刷新');
        row.status = detail.room.status;
        await openRecord({ bid:row.book_id, rid:row.id, showDiscussion:false });
        if (!catalogSignal.aborted) setFeedback('');
      } catch (e) {
        if (!catalogSignal.aborted) setFeedback(message(e));
      } finally { open.disabled = pending = false; }
    }, 'study-record-open');
    content.append(open);
  }
  function renderAgent(content, agent) {
    const options = data.conversations.filter(chat => chat.agent_id === agent.id);
    const selected = options.find(chat => chat.id === agent.conversation_id);
    content.append(stamp(agent,state), element('div','study-binding-name',agent.name), element('p','study-folio-status','当前绑定'));
    const select = button('', () => {
      expanded = !expanded;
      render();
      if (expanded) choose?.querySelector('input').focus({preventScroll:true});
    }, 'study-binding-select');
    select.setAttribute('aria-expanded', String(expanded));
    select.append(element('span','',selected?.title ?? '未绑定'), element('span','',expanded ? '−' : '⌄'));
    content.append(select);
    if (!expanded) return;
    choose = element('div','study-binding-choices');
    const search = element('input','study-binding-search');
    search.type = 'search';
    search.placeholder = '查找聊天框';
    search.setAttribute('aria-label','查找聊天框');
    const list = element('div'), confirmBox = element('div','study-folio-status');
    list.setAttribute('role','radiogroup');
    list.setAttribute('aria-label','绑定聊天框');
    choose.append(search,list,confirmBox);
    content.append(choose);
    function choices(value = '') {
      list.replaceChildren();
      const visible = options.filter(chat => chat.title.toLocaleLowerCase().includes(value));
      if (!visible.length) list.append(element('p','study-folio-status', options.length ? '没有匹配的聊天框' : '这位伙伴暂无可绑定的聊天框'));
      for (const chat of visible) {
        const row = element('label','study-binding-row');
        const option = element('input');
        option.type = 'radio';
        option.name = 'study-binding-choice';
        option.checked = chat.id === agent.conversation_id;
        option.onchange = () => {
          option.checked = false;
          list.querySelectorAll('input').forEach((input, i) => { input.checked = visible[i].id === agent.conversation_id; });
          propose(chat.id);
        };
        row.append(option, element('span','',chat.title));
        list.append(row);
      }
    }
    function propose(id) {
      if (id === (agent.conversation_id ?? null)) return;
      const active = data.active.some(task => task.agent_id === agent.id);
      if (active || id === null) {
        confirmBox.replaceChildren(element('p','',active ? '本轮共读继续使用原聊天框。此更换只影响之后的邀请。' : '解除后，新的共读邀请需要重新设置聊天框。'),
          button(id ? '继续更换' : '确认解除', () => void save(id,true)), button('取消', () => confirmBox.replaceChildren()));
      } else void save(id,false);
    }
    async function save(id, confirm_active) {
      if (pending) return;
      pending = true;
      const controls = [...choose.querySelectorAll('button,input')];
      controls.forEach(el => { el.disabled=true; });
      confirmBox.textContent = '正在保存…';
      try {
        const updated = await api(path+'/bindings/'+encodeURIComponent(agent.id), {method:'PUT',signal:catalogSignal,
          body:{ conversation_id:id, revision:agent.revision ?? 0, confirm_active }});
        if (catalogSignal.aborted || !current(agent)) return;
        Object.assign(agent,updated);
        expanded = false;
        error = '';
        render();
        setFeedback(id ? '已绑定' : '已解除绑定');
      } catch (e) {
        if (catalogSignal.aborted) return;
        let feedback = message(e);
        try {
          const fresh = await api(path+'/settings',{signal:catalogSignal});
          if (catalogSignal.aborted || !current(agent)) return;
          data = fresh;
          rows = fresh.agents;
          index = Math.max(0,rows.findIndex(row => row.id === agent.id));
          feedback += '。已读取当前绑定，确认后可重试。';
          render();
        } catch { /* Keep the last confirmed value if it cannot be refreshed. */ }
        setFeedback(feedback);
      } finally {
        pending = false;
        controls.forEach(el => { el.disabled=false; });
        previous.disabled = index === 0;
        next.disabled = index >= rows.length-1;
      }
    }
    if (agent.conversation_id) {
      const remove = button('解除绑定', () => propose(null), 'study-binding-row');
      remove.insertBefore(element('span','study-binding-spacer'),remove.firstChild);
      remove.firstElementChild.setAttribute('aria-hidden','true');
      choose.insertBefore(remove,confirmBox);
    }
    search.oninput = () => choices(search.value.toLocaleLowerCase().trim());
    choices();
  }
  async function load(more = false, keep) {
    if (pending) return false;
    pending = true;
    error = '';
    if (!more) render();
    try {
      if (record) {
        const result = await api(path+'/rooms'+(more ? '?before='+encodeURIComponent(cursor) : ''),{signal:catalogSignal});
        if (catalogSignal.aborted) return false;
        rows = more ? [...rows, ...result.rooms.filter(row => !rows.some(old => old.id === row.id))] : result.rooms;
        cursor = result.next_cursor;
      } else {
        data = await api(path+'/settings',{signal:catalogSignal});
        if (catalogSignal.aborted) return false;
        rows = data.agents;
      }
      if (keep) index = Math.max(0,rows.findIndex(row => row.id === keep));
      return true;
    } catch (e) {
      if (!catalogSignal.aborted) error = message(e);
      return false;
    } finally {
      pending = false;
      if (!catalogSignal.aborted) render();
    }
  }
  async function turn(delta) {
    if (pending || root.querySelector('.study-turn')) return;
    const target = index + delta;
    if (target < 0) return;
    if (target >= rows.length && (!cursor || !await load(true))) return;
    if (target >= rows.length || catalogSignal.aborted) return;
    flip(root,sheet,delta);
    index = target;
    expanded = false;
    render();
  }
  const control = target => target.closest('button,input,label,.study-binding-choices,.study-turn');
  sheet.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0 && !control(event.target)) drag = { id:event.pointerId, x:event.clientX, y:event.clientY, time:performance.now() };
  },{signal:catalogSignal});
  sheet.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const x=event.clientX-drag.x, y=event.clientY-drag.y, age=performance.now()-drag.time;
    drag=null;
    if (age < 450 && Math.abs(x) > Math.max(28,Math.abs(y)*1.5) && getSelection()?.isCollapsed) {
      muteUntil = performance.now()+420;
      void turn(x<0 ? 1 : -1);
    }
  },{signal:catalogSignal});
  sheet.addEventListener('pointercancel', () => { drag=null; },{signal:catalogSignal});
  sheet.addEventListener('click', event => {
    if (performance.now()<muteUntil || control(event.target) || !getSelection()?.isCollapsed) return;
    const rect=sheet.getBoundingClientRect(), x=(event.clientX-rect.left)/rect.width;
    if (x<.28) void turn(-1);
    else if (x>.72) void turn(1);
  },{signal:catalogSignal});
  sheet.addEventListener('keydown', event => {
    if (event.target!==sheet || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    void turn(event.key==='ArrowLeft' ? -1 : 1);
  },{signal:catalogSignal});
  const viewport = () => {
    root.style.setProperty('--reading-height',(visualViewport?.height ?? innerHeight)+'px');
    root.style.setProperty('--reading-top',(visualViewport?.offsetTop ?? 0)+'px');
  };
  window.visualViewport?.addEventListener('resize',viewport,{signal:catalogSignal});
  window.visualViewport?.addEventListener('scroll',viewport,{signal:catalogSignal});
  viewport();
  render();
  return {
    root, sheet, load, focus:() => sheet.focus({preventScroll:true}),
    back() {
      if (!expanded) return false;
      expanded=false;
      render();
      viewTitle?.scrollIntoView({block:'nearest'});
      return true;
    },
    dispose() { controller.abort(); root.remove(); },
  };
}
