export function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function button(className, text) {
  const node = element('button', className, text);
  node.type = 'button';
  return node;
}

function status() {
  const note = element('p', 'physics-control-status');
  note.setAttribute('role', 'status');
  return note;
}

function wireControl(box, control, binding, signal, display) {
  const note = status();
  box.append(note);
  binding.observe((value, { writing, error }) => {
    display(value);
    control.setAttribute('aria-busy', String(writing));
    note.textContent = error ? '未保存 · ' + error : writing ? '保存中…' : '';
  }, signal);
  return box;
}

export function toggle(label, binding, signal) {
  const box = element('div', 'physics-control');
  const control = button('physics-switch-row', label);
  control.setAttribute('role', 'switch');
  control.append(element('span', 'physics-switch'));
  control.onclick = () => binding.change(!binding.value());
  box.append(control);
  return wireControl(box, control, binding, signal, value => control.setAttribute('aria-checked', String(value)));
}

export function scrub(label, binding, signal, { min, max, step, unit = '', pixelsPerStep }) {
  const box = element('div', 'physics-control');
  const row = element('div', 'physics-scrub-row', label);
  const control = element('span', 'physics-scrub');
  control.tabIndex = 0;
  control.setAttribute('role', 'slider');
  control.setAttribute('aria-label', label);
  control.setAttribute('aria-valuemin', min);
  control.setAttribute('aria-valuemax', max);
  row.append(control);
  box.append(row);
  let drag;
  const precision = String(step).split('.')[1]?.length ?? 0;
  const clamp = value => Math.max(min, Math.min(max, Number(value.toFixed(precision))));
  control.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    event.preventDefault();
    control.focus({ preventScroll: true });
    control.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, value: binding.value() };
    control.classList.add('dragging');
  };
  const move = event => {
    if (event.pointerId === drag?.id)
      binding.draft(clamp(drag.value + Math.round((event.clientX - drag.x) / pixelsPerStep) * step));
  };
  control.onpointermove = move;
  function finish(id, commit) {
    if (id !== drag?.id) return;
    drag = null;
    control.classList.remove('dragging');
    if (control.hasPointerCapture(id)) control.releasePointerCapture(id);
    if (commit) binding.change(binding.value());
    else binding.cancel();
  }
  control.onpointerup = event => { move(event); finish(event.pointerId, true); };
  control.onpointercancel = control.onlostpointercapture = event => finish(event.pointerId, false);
  signal.addEventListener('abort', () => { if (drag) finish(drag.id, false); }, { once: true });
  control.onkeydown = event => {
    const value = binding.value();
    const keys = { ArrowRight: value + step, ArrowUp: value + step, ArrowLeft: value - step,
      ArrowDown: value - step, PageUp: value + 10 * step, PageDown: value - 10 * step, Home: min, End: max };
    if (event.key === 'Escape' && drag) {
      event.stopPropagation();
      finish(drag.id, false);
    }
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    binding.change(clamp(keys[event.key]));
  };
  return wireControl(box, control, binding, signal, value => {
    control.textContent = unit ? `${value} ${unit}` : String(value);
    control.setAttribute('aria-valuenow', value);
    control.setAttribute('aria-valuetext', control.textContent);
  });
}

function radioKeys(group, activate) {
  group.addEventListener('keydown', event => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (!Object.hasOwn(keys, event.key) && !['Home', 'End'].includes(event.key)) return;
    const radios = [...group.querySelectorAll('[role="radio"]:not(:disabled):not([hidden])')];
    if (!radios.length) return;
    const index = radios.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? radios.length - 1
      : (index + keys[event.key] + radios.length) % radios.length;
    event.preventDefault();
    radios[next].focus();
    if (activate) radios[next].click();
  });
}

function radio(label, id, action, disabled = false) {
  const control = button('physics-option', label);
  control.setAttribute('role', 'radio');
  control.dataset.option = id;
  control.disabled = disabled;
  control.onclick = () => action(id);
  return control;
}
function groupFor(label, className, activate = false) {
  const group = element('div', className);
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', label);
  radioKeys(group, activate);
  return group;
}
function syncRadios(group, current) {
  const selected = [...group.children].find(option => option.dataset.option === current);
  const tabStop = selected && !selected.disabled ? selected : group.querySelector('[role="radio"]:not(:disabled):not([hidden])');
  for (const option of group.children) {
    option.setAttribute('aria-checked', String(option === selected));
    option.tabIndex = option === tabStop ? 0 : -1;
  }
}

export function segmented(label, options, binding, signal) {
  const box = element('div', 'physics-control');
  const group = groupFor(label, 'physics-segments', true);
  for (const [id, text] of options) group.append(radio(text, id, value => binding.change(value)));
  box.append(element('p', 'physics-field-label', label), group);
  return wireControl(box, group, binding, signal, current => syncRadios(group, current));
}

function choiceShell(label, expanded = false) {
  const box = element('div', 'physics-control physics-catalog');
  const header = element('p', 'physics-field-label', label);
  const shell = element('details', 'anchored-choice');
  const summary = element('summary');
  const group = groupFor(label, 'physics-option-list');
  const search = element('input', 'anchored-search');
  search.type = 'search';
  search.placeholder = '搜索选项';
  search.setAttribute('aria-label', label + '搜索选项');
  const empty = element('p', 'physics-control-status');
  empty.hidden = true;
  function filter() {
    const query = search.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const option of group.children) {
      option.hidden = !option.textContent.toLocaleLowerCase().includes(query);
      if (!option.hidden) visible++;
    }
    empty.textContent = '没有符合条件的选项';
    empty.hidden = Boolean(visible) || !group.childElementCount;
    const options = [...group.querySelectorAll('[role="radio"]:not([disabled]):not([hidden])')];
    for (const option of options) option.tabIndex = -1;
    const available = options.find(option => option.getAttribute('aria-checked') === 'true') || options[0];
    if (available) available.tabIndex = 0;
  }
  search.oninput = filter;
  shell.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !shell.open) return;
    event.preventDefault();
    event.stopPropagation();
    shell.open = false;
    summary.focus({ preventScroll: true });
  });
  shell.addEventListener('toggle', () => {
    if (shell.open) return;
    if (search.value) { search.value = ''; filter(); }
  });
  shell.open = expanded;
  shell.append(summary, search, group, empty);
  box.append(header, shell);
  return { box, header, shell, summary, group, filter, search };
}

export function choiceField(root, label, values, initial) {
  const options = values.map(([id, text]) => ({ id, label: text }));
  let value = initial ?? '';
  const { box, header, shell, summary, group, filter } = choiceShell(label);
  if (options.length > 0 && options.length < 4) {
    shell.remove();
    group.className = 'physics-segments';
    box.append(group);
  }
  function paint() {
    summary.textContent = label + ' · ' + (options.find(option => option.id === value)?.label || '未选择');
    syncRadios(group, value);
    if (shell.isConnected) filter();
  }
  for (const option of options) group.append(radio(option.label, option.id, id => {
    const changed = id !== value;
    value = id;
    paint();
    if (shell.open) { shell.open = false; summary.focus({ preventScroll: true }); }
    if (changed) box.dispatchEvent(new Event('change', { bubbles: true }));
  }, option.disabled));
  if (!options.length) group.append(element('p', 'physics-placeholder', '暂无可选项'));
  if (options.length >= 4) header.hidden = true;
  Object.defineProperties(box, {
    value: { get: () => value, set: next => { value = next; paint(); } },
    open: { get: () => shell.open, set: next => { if (shell.parentNode) shell.open = next; } },
  });
  root.append(box);
  paint();
  return box;
}

export function catalog(label, source, signal) {
  const { box, header, shell, summary, group, filter } = choiceShell(label);
  header.hidden = true;
  const note = status();
  const retry = button('physics-action', '重试读取');
  retry.hidden = true;
  box.append(note, retry);
  let data, generation = 0, busy = false;
  function labelCurrent() {
    summary.textContent = label + ' · ' + (data?.options.find(option => option.id === data.current)?.label ?? '未选择');
  }
  function render(result) {
    data = result;
    group.replaceChildren();
    for (const option of data.options) {
      const row = radio(option.label, option.id, choose, option.disabled);
      if (option.detail) row.append(element('small', 'physics-option-detail', option.detail));
      group.append(row);
    }
    syncRadios(group, data.current);
    labelCurrent();
    filter();
    note.textContent = data.options.length ? '' : '暂无可选项';
  }
  async function load(focus = false) {
    const ticket = ++generation;
    group.setAttribute('aria-busy', 'true');
    retry.hidden = true;
    note.textContent = '正在读取…';
    try {
      const result = await source.get(signal);
      if (signal.aborted || ticket !== generation) return;
      render(result);
      if (focus) summary.focus({ preventScroll: true });
    } catch (error) {
      if (signal.aborted || ticket !== generation) return;
      note.textContent = '读取失败 · ' + error.message;
      retry.hidden = false;
      if (focus) retry.focus({ preventScroll: true });
    } finally {
      if (ticket === generation) group.removeAttribute('aria-busy');
    }
  }
  async function choose(id) {
    if (!data || busy) return;
    if (id === data.current) {
      shell.open = false;
      summary.focus({ preventScroll: true });
      return;
    }
    busy = true;
    const original = data;
    data = { ...data, current: id };
    syncRadios(group, id);
    labelCurrent();
    shell.open = false;
    summary.focus({ preventScroll: true });
    group.setAttribute('aria-busy', 'true');
    note.textContent = '保存中…';
    try {
      await source.save(id, original.version);
      if (signal.aborted) return;
      const newer = await source.get(signal);
      if (!signal.aborted) render(newer);
    } catch (error) {
      if (signal.aborted) return;
      render(original);
      note.textContent = '未确认 · ' + error.message;
      retry.hidden = false;
      data = null;
      for (const option of group.children) option.disabled = true;
    } finally {
      busy = false;
      group.removeAttribute('aria-busy');
    }
  }
  retry.onclick = () => { void load(true); };
  labelCurrent();
  void load();
  return box;
}
