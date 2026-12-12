// One serial writer per reversible field. A drag drafts in memory, and only
// release queues a write. New input can replace a queued value while a write
// is in flight. Failed writes restore the last confirmed value.
export function bindValue(read, save, preview = () => {}) {
  const listeners = new Set();
  let confirmed = read(), requested = confirmed, draft, writing = false, error = '';
  function value() { return draft ?? requested; }
  function publish() {
    preview(value());
    for (const listener of listeners) listener(value(), { writing, error });
  }
  async function write() {
    if (writing || requested === confirmed) return;
    writing = true;
    publish();
    while (requested !== confirmed) {
      const target = requested;
      try {
        await save(target);
        confirmed = target;
        if (requested === target) error = '';
      } catch (failure) {
        error = failure.message || '未保存，请重试';
        if (target === requested) requested = confirmed;
      }
    }
    writing = false;
    publish();
  }
  return {
    value,
    observe(listener, signal) {
      if (!writing && draft === undefined) confirmed = requested = read();
      listeners.add(listener);
      signal.addEventListener('abort', () => listeners.delete(listener), { once: true });
      listener(value(), { writing, error });
    },
    change(next) {
      draft = undefined;
      requested = next;
      error = '';
      publish();
      void write();
    },
    draft(next) { draft = next; publish(); },
    cancel() { draft = undefined; publish(); },
  };
}

const preferenceBindings = new WeakMap();
export function preferences(live) {
  if (!preferenceBindings.has(live)) {
    const bridge = live.inlinePreferences;
    const items = ['sparkEnabled', 'fontSize', 'composerPet', 'inAppNotifications', 'partnerMode'];
    preferenceBindings.set(live, Object.fromEntries(items.map(key => [key, bindValue(
      () => bridge.read(key), value => bridge.save(key, value), value => bridge.preview(key, value),
    )])));
  }
  return preferenceBindings.get(live);
}

const modelKey = (connection, model) => JSON.stringify([connection, model]);
export function toolSearchModels(api) {
  async function get(signal) {
    const data = await api('/function-models', { signal });
    const connections = data.connections ?? [];
    const options = connections.flatMap(connection => (connection.models ?? [])
      .map(model => ({ id: modelKey(connection.id, model.id), label: model.name || model.id, detail: connection.name })));
    const current = data.selection ? modelKey(data.selection.connection_id, data.selection.model) : '';
    if (current && !options.some(option => option.id === current))
      options.unshift({ id: current, label: data.selection.model, detail: '当前模型已不在目录', disabled: true });
    return {
      version: data.version, current,
      options: options.length ? [{ id: '', label: '未选择' }, ...options] : [],
    };
  }
  async function save(id, version) {
    const [connection_id, model] = id ? JSON.parse(id) : [];
    await api('/function-models', { method: 'PUT', body: { selection: id ? { connection_id, model } : null, version } });
  }
  return { get, save };
}
