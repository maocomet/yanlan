(function initYanlanGate6(global) {
  'use strict';

  const API_BASE = '/api/v1';
  const SHARED_LOCAL_KEYS = ['yl.theme', 'yl.background', 'yl.font', 'yl.bubble', 'yl.providerModels'];
  const LOCAL_MIGRATION_KEY = 'yl.preferencesMigrated.v2';
  const TERMINAL_AUTH_CODES = new Set(['session_invalid', 'session_revoked', 'authentication_error']);
  const state = {
    authenticated: false,
    sessionInvalidated: false,
    sessionInvalidationPromise: null,
    currentDeviceId: null,
    refreshPromise: null,
    refreshAttempted: false,
    syncCursor: null,
    syncPromise: null,
    syncAbort: null,
    syncRetry: 0,
    preferences: null,
    preferencePatch: {},
    preferenceTimer: 0,
    applyingPreferences: false,
    conflict: false,
    online: navigator.onLine,
    broadcast: typeof BroadcastChannel === 'function' ? new BroadcastChannel('yanlan-v02-sync') : null,
    providerConnections: [],
    providerModels: { openrouter: [], glm: [], deepseek: [] },
    providerModalityFilters: { openrouter: '', glm: '', deepseek: '' },
    externalRuntimes: [],
    uploads: [],
    sendAttempt: null,
    attachmentBlobs: new Map(),
    activeGenerations: new Map(),
    pendingSends: new Set(),
    generationStreams: new Map(),
    installPrompt: null,
    waitingWorker: null,
    updateApproved: false,
  };

  class Gate6ApiError extends Error {
    constructor(message, status, code, requestId, retryAfter) {
      super(message);
      this.name = 'Gate6ApiError';
      this.status = status;
      this.code = code || 'request_failed';
      this.requestId = requestId || null;
      this.retryAfter = retryAfter || null;
    }
  }

  function injectStyles() {
    const style = document.createElement('style');
    style.textContent = `
      .session-card{max-height:calc(100vh - 40px);overflow:auto}.auth-fields{display:grid;gap:9px}.auth-actions{display:flex;gap:8px;margin-top:10px}.auth-link{flex:1;padding:8px;color:var(--a);font-size:12px}.auth-recovery{margin:12px 0;padding:12px;border:1px dashed var(--a);border-radius:12px;background:var(--a2);color:var(--t);font:13px/1.6 ui-monospace,monospace;overflow-wrap:anywhere;user-select:text}.auth-error{min-height:18px;margin-top:8px;color:#aa5965;font-size:11px;line-height:1.45}.sync-pill{margin-left:auto;padding:3px 8px;border-radius:12px;background:var(--soft);color:var(--t2);font-size:10px;white-space:nowrap}.sync-pill[data-state="ok"]{color:#56816e}.sync-pill[data-state="offline"],.sync-pill[data-state="stale"]{color:#a67549}.sync-pill[data-state="conflict"],.sync-pill[data-state="error"]{color:#aa5965}.device-row{display:flex;align-items:center;gap:8px;padding:11px 12px;border-bottom:1px solid var(--ln)}.device-row:last-child{border-bottom:0}.device-main{flex:1;min-width:0}.device-name{font-size:13px;color:var(--t);font-weight:600}.device-meta{font-size:10px;color:var(--t2);overflow-wrap:anywhere}.device-revoke{padding:6px 9px;border-radius:9px;background:var(--a2);color:var(--a);font-size:11px}.preference-status{padding:9px 12px;color:var(--t2);font-size:11px}.spark-toggle-row{display:flex;align-items:center;justify-content:space-between;padding:12px}.offline-disabled{opacity:.48;pointer-events:none}.setup-secret-note{margin-top:5px;color:var(--t2);font-size:10px;line-height:1.45}
      .provider-status{min-height:18px;margin-top:8px;color:var(--t2);font-size:10.5px;line-height:1.45}.provider-tools{display:flex;gap:8px;align-items:center;margin-top:9px}.provider-tools .set-input{flex:1}.provider-filter-row{display:flex;gap:8px;margin-top:7px}.provider-modality-filter{width:100%;padding:7px 9px;border:1px solid var(--ln);border-radius:9px;background:var(--sf);color:var(--t);font-size:10.5px}.provider-icon-btn{width:38px;height:38px;border-radius:50%;display:grid;place-items:center;background:transparent;color:var(--a)}.provider-icon-btn:active{transform:scale(.88)}.provider-icon-btn svg{width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:2}.model-catalog{display:grid;gap:6px;max-height:230px;overflow:auto;margin-top:8px}.model-option{display:flex;gap:7px;align-items:flex-start;padding:7px 9px;border:1px solid var(--ln);border-radius:10px;background:var(--sf);text-align:left}.model-option.on{border-color:var(--a);background:var(--a2)}.model-option-main{flex:1;min-width:0}.model-option-name{color:var(--t);font-size:11.5px;overflow-wrap:anywhere}.model-option-meta{color:var(--t2);font-size:9.5px;line-height:1.4}.external-row{padding:10px 12px;border-top:1px solid var(--ln);font-size:11px;color:var(--t)}
      .attachment-tray{display:none;gap:7px;overflow-x:auto;padding:0 2px 7px}.attachment-tray.on{display:flex}.upload-chip{min-width:145px;max-width:220px;padding:7px 8px;border:1px solid var(--ln);border-radius:10px;background:var(--sf);font-size:10px}.upload-preview{display:block;width:100%;height:72px;margin-bottom:6px;border-radius:7px;object-fit:cover;background:var(--soft)}.upload-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--t)}.upload-state{margin-top:3px;color:var(--t2)}.upload-state.error{color:#aa5965}.upload-progress{height:3px;margin-top:4px;border-radius:2px;background:var(--soft);overflow:hidden}.upload-progress span{display:block;height:100%;background:var(--a);transition:width .15s}.upload-actions{display:flex;gap:8px;margin-top:5px}.upload-actions button{color:var(--a);font-size:10px}.attach-btn{width:31px;height:31px;flex-shrink:0;border-radius:50%;display:grid;place-items:center;color:var(--a)}.attach-btn svg{width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:2}.message-attachments{display:grid;gap:7px;margin-top:8px}.message-attachment{max-width:100%;padding:7px;border:1px solid var(--ln);border-radius:10px;background:rgba(255,255,255,.45);font-size:10px;color:var(--t2)}.message-attachment img{display:block;max-width:100%;max-height:230px;border-radius:8px;object-fit:contain}.message-attachment audio{display:block;width:min(280px,100%);margin-top:5px}.attachment-error{color:#aa5965}`;
    document.head.appendChild(style);
  }

  function detachLegacySessionForm() {
    const legacy = document.getElementById('sessionForm');
    if (!legacy) return;
    const clean = legacy.cloneNode(false);
    legacy.replaceWith(clean);
  }

  function deepMerge(base, patch) {
    const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
    Object.entries(patch || {}).forEach(([key, value]) => {
      out[key] = value && typeof value === 'object' && !Array.isArray(value)
        ? deepMerge(out[key], value)
        : value;
    });
    return out;
  }

  async function fetchDetailed(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');
    let body = options.body;
    if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }
    const response = await fetch(API_BASE + path, {
      ...options,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json().catch(() => null) : null;
    if (!response.ok) {
      const error = data?.error || data || {};
      throw new Gate6ApiError(
        error.user_message || error.message || `请求失败（${response.status}）`,
        response.status,
        error.code,
        error.request_id,
        error.retry_after_seconds,
      );
    }
    return { data, response };
  }

  function isAuthPath(path) { return path.startsWith('/auth/'); }

  async function refreshSession() {
    if (state.refreshPromise) return state.refreshPromise;
    if (state.refreshAttempted) return false;
    state.refreshAttempted = true;
    state.refreshPromise = fetchDetailed('/auth/refresh', { method: 'POST', body: {} })
      .then(() => { state.refreshAttempted = false; return true; })
      .catch(() => false)
      .finally(() => { state.refreshPromise = null; });
    return state.refreshPromise;
  }

  async function api(path, options = {}) {
    if (!navigator.onLine && options.method && options.method !== 'GET') {
      throw new Gate6ApiError('当前离线，写操作已禁用', 0, 'offline');
    }
    try {
      return (await fetchDetailed(path, options)).data;
    } catch (error) {
      const mayRefresh = error instanceof Gate6ApiError
        && error.status === 401
        && options.authRetry !== false
        && !isAuthPath(path);
      if (mayRefresh) {
        if (await refreshSession()) {
          try { return (await fetchDetailed(path, { ...options, authRetry: false })).data; }
          catch (retryError) {
            if (retryError instanceof Gate6ApiError && retryError.status === 401) await invalidateSession();
            throw retryError;
          }
        }
        await invalidateSession();
      }
      if (error instanceof Gate6ApiError && error.status === 401 && TERMINAL_AUTH_CODES.has(error.code)) {
        await invalidateSession();
      }
      throw error;
    }
  }

  function invalidateSession(message = '登录已失效，请重新登录。') {
    if (state.sessionInvalidationPromise) return state.sessionInvalidationPromise;
    state.sessionInvalidated = true; state.authenticated = false;
    stopSync(); clearPrivateSessionState();
    state.sessionInvalidationPromise = Promise.resolve().then(() => showAuthMode('login', message));
    return state.sessionInvalidationPromise;
  }

  function authScreen() { return document.getElementById('sessionScreen'); }
  function authCard() { return document.getElementById('sessionForm'); }
  function clearSecretInputs(root = document) {
    root.querySelectorAll('input[type="password"]').forEach((input) => { input.value = ''; });
  }

  function authShell(title, help, fields, actions = '') {
    const previous = authCard(); const card = previous.cloneNode(false); previous.replaceWith(card);
    card.innerHTML = `<div class="session-title"></div><div class="session-help"></div><div class="auth-fields">${fields}</div><div class="auth-error" aria-live="polite"></div>${actions}`;
    card.querySelector('.session-title').textContent = title;
    card.querySelector('.session-help').textContent = help;
    card.querySelectorAll('input').forEach((input) => {
      input.classList.add('session-input');
      input.setAttribute('spellcheck', 'false');
      if (input.type === 'password') ['copy', 'cut', 'contextmenu', 'dragstart'].forEach((type) => input.addEventListener(type, (event) => event.preventDefault()));
    });
    authScreen().classList.add('visible');
    return card;
  }

  function setAuthError(card, message) { card.querySelector('.auth-error').textContent = message || ''; }

  async function showAuthMode(mode, message = '') {
    state.authenticated = false;
    if (mode === 'setup') {
      const card = authShell('首次初始化檐岚', '只在系统尚未创建账号时显示。密码用于所有设备登录。', `
        <input name="username" autocomplete="username" placeholder="用户名" minlength="2" maxlength="64" required>
        <input name="password" type="password" autocomplete="new-password" placeholder="云端密码（至少 10 位）" minlength="10" maxlength="128" required>
        <input name="confirm" type="password" autocomplete="new-password" placeholder="再次输入云端密码" minlength="10" maxlength="128" required>
        <input name="bootstrap" type="password" autocomplete="off" placeholder="管理员初始化凭证" required>
        <div class="setup-secret-note">初始化凭证只随本次 Authorization Bearer 请求发送；不会保存或回显。</div>
        <button class="session-submit" type="submit">创建唯一账号</button>`);
      card.addEventListener('submit', async (event) => {
        event.preventDefault();
        const submit = card.querySelector('[type="submit"]'); if (submit.disabled) return;
        const form = new FormData(card);
        const username = String(form.get('username') || '').trim();
        const password = String(form.get('password') || '');
        const confirm = String(form.get('confirm') || '');
        const bootstrap = String(form.get('bootstrap') || '');
        if (password !== confirm) { setAuthError(card, '两次密码不一致'); clearSecretInputs(card); return; }
        submit.disabled = true;
        try {
          const { data } = await fetchDetailed('/auth/setup', {
            method: 'POST',
            headers: { Authorization: `Bearer ${bootstrap}` },
            body: { username, password },
          });
          clearSecretInputs(card);
          showRecoveryCode(data.recovery_code, username);
        } catch (error) {
          clearSecretInputs(card);
          setAuthError(card, error.message);
        } finally { submit.disabled = false; }
      });
      return;
    }

    if (mode === 'recover') {
      const card = authShell('恢复檐岚账号', '恢复会重设密码并撤销旧设备会话。恢复码仅在本次提交中使用。', `
        <input name="username" autocomplete="username" placeholder="用户名" required>
        <input name="recovery" type="password" autocomplete="off" placeholder="一次性恢复码" required>
        <input name="password" type="password" autocomplete="new-password" placeholder="新密码（至少 10 位）" minlength="10" required>
        <button class="session-submit" type="submit">恢复并登录</button>`, '<div class="auth-actions"><button class="auth-link" type="button" data-auth="login">返回登录</button></div>');
      card.querySelector('[data-auth="login"]').addEventListener('click', () => { clearSecretInputs(card); void showAuthMode('login'); });
      card.addEventListener('submit', async (event) => {
        event.preventDefault(); const submit = card.querySelector('[type="submit"]'); if (submit.disabled) return; const form = new FormData(card); submit.disabled = true;
        try {
          await fetchDetailed('/auth/recover', { method: 'POST', body: { username: String(form.get('username') || '').trim(), recovery_code: String(form.get('recovery') || ''), new_password: String(form.get('password') || '') } });
          clearSecretInputs(card); await onAuthenticated();
        } catch (error) { clearSecretInputs(card); setAuthError(card, error.message); }
        finally { submit.disabled = false; }
      });
      return;
    }

    const card = authShell('登录檐岚', message || '新设备使用同一个云端密码登录，不会重新设置密码。', `
      <input name="username" autocomplete="username" placeholder="用户名" required>
      <input name="password" type="password" autocomplete="current-password" placeholder="云端密码" required>
      <button class="session-submit" type="submit">登录</button>`, '<div class="auth-actions"><button class="auth-link" type="button" data-auth="recover">使用恢复码</button></div>');
    card.querySelector('[data-auth="recover"]').addEventListener('click', () => { clearSecretInputs(card); void showAuthMode('recover'); });
    card.addEventListener('submit', async (event) => {
      event.preventDefault(); const submit = card.querySelector('[type="submit"]'); if (submit.disabled) return; const form = new FormData(card); submit.disabled = true;
      try {
        const { data } = await fetchDetailed('/auth/login', { method: 'POST', body: { username: String(form.get('username') || '').trim(), password: String(form.get('password') || '') } });
        state.currentDeviceId = data.device?.id || null; clearSecretInputs(card); await onAuthenticated();
      } catch (error) { clearSecretInputs(card); setAuthError(card, error.message); }
      finally { submit.disabled = false; }
    });
  }

  function showRecoveryCode(code, username) {
    const card = authShell('请保存恢复码', '恢复码只显示这一次。离开此页后不会保留。', '<div class="auth-recovery" role="status"></div><button class="session-submit" type="button">我已安全保存，去登录</button>');
    card.querySelector('.auth-recovery').textContent = String(code || '');
    const clear = () => { card.querySelector('.auth-recovery').textContent = ''; };
    const timer = setTimeout(clear, 5 * 60 * 1000);
    card.querySelector('button').addEventListener('click', () => { clearTimeout(timer); clear(); void showAuthMode('login', `账号 ${username} 已创建，请登录。`); }, { once: true });
  }

  async function ensureBackendSession() {
    if (location.protocol === 'file:') { await showAuthMode('login', '请通过同源 /app/ 地址打开檐岚。'); return; }
    try {
      const { data } = await fetchDetailed('/auth/status', { authRetry: false });
      if (data.setup_required === true) { await showAuthMode('setup'); return; }
      try {
        const session = (await fetchDetailed('/auth/session', { authRetry: false })).data;
        state.currentDeviceId = session.device_id || null;
        await onAuthenticated();
      } catch {
        state.refreshAttempted = false;
        if (await refreshSession()) await onAuthenticated();
        else await showAuthMode('login');
      }
    } catch (error) { await showAuthMode('login', error.message || '暂时无法连接后端。'); }
  }

  async function onAuthenticated() {
    state.authenticated = true; state.sessionInvalidated = false; state.sessionInvalidationPromise = null; state.refreshAttempted = false;
    authScreen().classList.remove('visible'); clearSecretInputs(authCard());
    await Promise.allSettled([
      global.bootstrapBackend?.(true),
      loadPreferences(),
      pullSync(true),
      loadDevices(),
      loadProviderUi(),
    ]);
    startSync(); updateOnlineUi();
  }

  function installAccountSettings() {
    const host = document.querySelector('#scr-settings .settings-scroll');
    if (!host || document.getElementById('gate6AccountSettings')) return;
    const section = document.createElement('div'); section.className = 'settings-section'; section.id = 'gate6AccountSettings';
    section.innerHTML = `<div class="settings-section-title">账号与同步</div><div class="settings-card"><div class="preference-status" id="preferenceStatus">等待登录</div><div id="deviceList"></div><div class="spark-toggle-row"><span>显示 Spark</span><div class="mini-toggle" id="sparkEnabledToggle" role="switch" aria-checked="true"></div></div><button class="set-btn" id="retryPreferencesBtn" style="display:none;margin:12px;width:calc(100% - 24px)">重试同步设置</button><button class="set-btn" id="logoutBtn" style="margin:12px;width:calc(100% - 24px)">退出当前设备</button></div>`;
    host.appendChild(section);
    section.querySelector('#logoutBtn').addEventListener('click', async () => {
      const button = section.querySelector('#logoutBtn'); if (button.disabled) return; button.disabled = true;
      try {
        await fetchDetailed('/auth/logout', { method: 'POST', body: {} });
        state.authenticated = false; stopSync(); clearPrivateSessionState(); await showAuthMode('login', '已退出当前设备。');
      } catch (error) {
        const status = section.querySelector('#preferenceStatus'); if (status) status.textContent = `退出失败：${error.message}，请重试。`;
        global.showToast?.(`退出失败：${error.message}`);
      } finally { button.disabled = false; }
    });
    section.querySelector('#retryPreferencesBtn').addEventListener('click', () => savePreferences());
    section.querySelector('#sparkEnabledToggle').addEventListener('click', function () {
      const enabled = this.classList.contains('off'); setSparkEnabled(enabled); queuePreferencePatch({ spark: { enabled } });
    });
  }

  async function loadDevices() {
    if (!state.authenticated) return;
    const host = document.getElementById('deviceList'); if (!host) return;
    try {
      const data = await api('/auth/devices'); host.innerHTML = '';
      (data.devices || []).filter((device) => !device.revoked_at).forEach((device) => {
        const row = document.createElement('div'); row.className = 'device-row';
        const main = document.createElement('div'); main.className = 'device-main';
        const name = document.createElement('div'); name.className = 'device-name'; name.textContent = `${device.label || '设备'}${device.is_current ? '（当前）' : ''}`;
        const meta = document.createElement('div'); meta.className = 'device-meta'; meta.textContent = `${device.user_agent || '未知浏览器'} · ${global.formatTime?.(device.last_seen_at) || device.last_seen_at}`;
        main.append(name, meta); row.appendChild(main);
        if (!device.is_current) {
          const revoke = document.createElement('button'); revoke.className = 'device-revoke'; revoke.textContent = '撤销';
          revoke.addEventListener('click', async () => {
            if (!global.confirm(`撤销设备“${device.label || '设备'}”？`)) return;
            try { await api(`/auth/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' }); await loadDevices(); global.showToast?.('设备已撤销'); }
            catch (error) { global.showToast?.(error.message); }
          }); row.appendChild(revoke);
        }
        host.appendChild(row);
      });
    } catch (error) { host.textContent = error.message; }
  }

  function installSyncPill() {
    const topbar = document.querySelector('#tab-main .topbar'); if (!topbar || document.getElementById('syncPill')) return;
    const pill = document.createElement('button'); pill.id = 'syncPill'; pill.className = 'sync-pill'; pill.type = 'button'; pill.textContent = '等待登录'; pill.dataset.state = 'stale';
    pill.addEventListener('click', () => { if (state.authenticated) void pullSync(false); }); topbar.appendChild(pill);
  }

  function setSyncStatus(kind, text) {
    const pill = document.getElementById('syncPill'); if (pill) { pill.dataset.state = kind; pill.textContent = text; }
    const pref = document.getElementById('preferenceStatus'); if (pref) pref.textContent = `同步：${text}`;
  }

  function syncHasChanges(sync) {
    return ['agents', 'conversations', 'providers', 'mcps', 'deleted'].some((key) => Array.isArray(sync?.[key]) && sync[key].length > 0)
      || sync?.preferences != null || sync?.user_avatar != null;
  }

  async function pullSync(full = false) {
    if (!state.authenticated || !navigator.onLine) { setSyncStatus('offline', '离线'); return; }
    if (state.syncPromise) return state.syncPromise;
    state.syncPromise = (async () => {
      setSyncStatus('stale', '同步中…');
      try {
        let sync;
        if (full || !state.syncCursor) sync = (await api('/sync/bootstrap')).sync;
        else sync = (await api(`/sync/changes?since=${encodeURIComponent(state.syncCursor)}`)).sync;
        if (sync.reset === true) {
          sync = (await api('/sync/bootstrap')).sync;
          await global.bootstrapBackend?.(true);
        } else if (syncHasChanges(sync) && !full) await global.bootstrapBackend?.(true);
        if (Array.isArray(sync.providers) && sync.providers.length) await loadProviderUi();
        state.syncCursor = sync.next_since || sync.wall || state.syncCursor;
        if (sync.preferences) applyPreferencesRecord(sync.preferences);
        if (sync.user_avatar) await global.YanlanGate75?.refreshMyAvatar(sync.user_avatar);
        setSyncStatus('ok', '已同步'); state.syncRetry = 0;
      } catch (error) { setSyncStatus('error', error.code === 'offline' ? '离线' : '同步失败，点此重试'); throw error; }
      finally { state.syncPromise = null; }
    })();
    return state.syncPromise;
  }

  function parseSseChunk(buffer, onFrame) {
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
      let event = 'message'; const lines = [];
      raw.split('\n').forEach((line) => { if (line.startsWith('event:')) event = line.slice(6).trim(); else if (line.startsWith('data:')) lines.push(line.slice(5).trimStart()); });
      let data = {}; try { data = JSON.parse(lines.join('\n') || '{}'); } catch {}
      onFrame(event, data);
    }
    return buffer;
  }

  async function syncEventLoop(signal) {
    let authRetried = false;
    while (!signal.aborted && state.authenticated) {
      if (!navigator.onLine) { await new Promise((resolve) => global.addEventListener('online', resolve, { once: true })); continue; }
      try {
        const response = await fetch(`${API_BASE}/sync/events`, { credentials: 'same-origin', headers: { Accept: 'text/event-stream' }, cache: 'no-store', signal });
        if (response.status === 401) {
          if (authRetried) { await invalidateSession(); return; }
          authRetried = true;
          if (!await refreshSession()) { await invalidateSession(); return; }
          continue;
        }
        if (!response.ok || !response.body) throw new Error('sync stream unavailable');
        authRetried = false;
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          buffer += decoder.decode(value || new Uint8Array(), { stream: !done }).replace(/\r\n/g, '\n');
          buffer = parseSseChunk(buffer, (event, data) => {
            if (event === 'sync.updated' && data.wall !== state.syncCursor) void pullSync(false).catch(() => {});
          });
          if (done) break;
        }
      } catch { if (signal.aborted) return; }
      state.syncRetry += 1; setSyncStatus('stale', '连接中断，正在补拉');
      await pullSync(false).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, Math.min(15000, 500 * (2 ** Math.min(state.syncRetry, 5)))));
    }
  }

  function startSync() { stopSync(); state.syncAbort = new AbortController(); void syncEventLoop(state.syncAbort.signal); }
  function stopSync() { state.syncAbort?.abort(); state.syncAbort = null; }

  function readLocalPreferencePatch() {
    const appearance = {};
    const mapping = { 'yl.theme': 'theme', 'yl.background': 'background', 'yl.font': 'font', 'yl.bubble': 'bubble' };
    Object.entries(mapping).forEach(([key, field]) => { const value = localStorage.getItem(key); if (value) appearance[field] = value; });
    let visible = null; try { visible = JSON.parse(localStorage.getItem('yl.providerModels') || 'null'); } catch {}
    return {
      appearance,
      ...(visible && typeof visible === 'object' ? { models: { visible } } : {}),
      spark: { enabled: true },
    };
  }

  function applyPreferencesRecord(record) {
    if (!record) return;
    state.preferences = { version: record.version, etag: record.etag || `v${record.version}`, data: record.data || {} };
    const data = state.preferences.data; state.applyingPreferences = true;
    try {
      if (data.appearance?.theme) global.applyTheme?.(data.appearance.theme);
      if (data.appearance?.background) global.applyBackground?.(data.appearance.background);
      if (data.appearance?.font) global.applyFont?.(data.appearance.font);
      if (data.appearance?.bubble) global.applyBubble?.(data.appearance.bubble);
      setSparkEnabled(data.spark?.enabled !== false);
    } finally {
      state.applyingPreferences = false;
      if (localStorage.getItem(LOCAL_MIGRATION_KEY) === '1') SHARED_LOCAL_KEYS.forEach((key) => localStorage.removeItem(key));
    }
  }

  async function loadPreferences() {
    if (!state.authenticated) return;
    try {
      const { data } = await fetchDetailed('/me/preferences');
      if (data.preferences) applyPreferencesRecord(data.preferences);
      const migrated = localStorage.getItem(LOCAL_MIGRATION_KEY) === '1';
      if (!migrated) {
        const patch = readLocalPreferencePatch();
        const headers = state.preferences ? { 'If-Match': `"${state.preferences.etag}"` } : {};
        const saved = (await fetchDetailed('/me/preferences', { method: 'PUT', headers, body: { data: patch, merge: true } })).data.preferences;
        applyPreferencesRecord(saved);
        localStorage.setItem(LOCAL_MIGRATION_KEY, '1');
        SHARED_LOCAL_KEYS.forEach((key) => localStorage.removeItem(key));
      }
      setSyncStatus('ok', '设置已同步');
    } catch (error) {
      setSyncStatus(error.code === 'version_conflict' ? 'conflict' : 'error', error.code === 'version_conflict' ? '设置冲突，点此重试' : '设置待重试');
      const retry = document.getElementById('retryPreferencesBtn'); if (retry) retry.style.display = '';
    }
  }

  function queuePreferencePatch(patch) {
    if (state.applyingPreferences) return;
    state.preferencePatch = deepMerge(state.preferencePatch, patch);
    clearTimeout(state.preferenceTimer);
    state.preferenceTimer = setTimeout(() => void savePreferences(), 350);
  }

  async function savePreferences() {
    if (!state.authenticated || !Object.keys(state.preferencePatch).length) return;
    const patch = state.preferencePatch;
    try {
      if (!state.preferences) await loadPreferences();
      const headers = state.preferences ? { 'If-Match': `"${state.preferences.etag}"` } : {};
      const saved = (await fetchDetailed('/me/preferences', { method: 'PUT', headers, body: { data: patch, merge: true } })).data.preferences;
      state.preferencePatch = {}; state.conflict = false; applyPreferencesRecord(saved);
      SHARED_LOCAL_KEYS.forEach((key) => localStorage.removeItem(key));
      const retry = document.getElementById('retryPreferencesBtn'); if (retry) retry.style.display = 'none';
      setSyncStatus('ok', '设置已同步'); state.broadcast?.postMessage({ type: 'preferences', version: saved.version });
    } catch (error) {
      state.preferencePatch = deepMerge(patch, state.preferencePatch);
      if (error.code === 'version_conflict') {
        state.conflict = true;
        try { const fresh = (await fetchDetailed('/me/preferences')).data.preferences; if (fresh) applyPreferencesRecord(fresh); } catch {}
        setSyncStatus('conflict', '设置冲突，点此重试');
      } else setSyncStatus('error', '设置保存失败，点此重试');
      const retry = document.getElementById('retryPreferencesBtn'); if (retry) retry.style.display = '';
    }
  }

  function providerErrorText(error) {
    if (error.status === 401 || error.status === 403) return '凭据无效或权限不足（401/403）';
    if (error.status === 429 || error.code === 'rate_limit') return '上游限流（429），请稍后重试';
    if (error.code === 'timeout' || error.status === 504) return '模型刷新超时';
    return error.message || 'Provider 操作失败';
  }

  function visibleModelsFor(provider) {
    const configured = state.preferences?.data?.models?.visible?.[provider];
    if (Array.isArray(configured)) return configured;
    return state.providerModels[provider].filter((model) => model.available !== false).map((model) => model.id);
  }

  function modelMeta(model) {
    const input = Array.isArray(model.input_modalities) && model.input_modalities.length ? model.input_modalities.join('/') : '模态未知';
    const context = Number.isFinite(model.context_length) ? `${Number(model.context_length).toLocaleString()} ctx` : '上下文未知';
    const tools = model.supports_tools == null ? '工具未知' : model.supports_tools ? '工具' : '无工具';
    const stream = model.supports_streaming == null ? '流式未知' : model.supports_streaming ? '流式' : '非流式';
    return `${input} · ${context} · ${tools} · ${stream}`;
  }

  function renderModalityOptions(provider, host) {
    const select = host.closest('[data-provider-v2]')?.querySelector('.provider-modality-filter'); if (!select) return;
    const modalities = [...new Set(state.providerModels[provider].flatMap((model) => Array.isArray(model.input_modalities) ? model.input_modalities.filter((value) => typeof value === 'string' && value) : []))].sort();
    let selected = state.providerModalityFilters[provider] || '';
    if (selected && !modalities.includes(selected)) { selected = ''; state.providerModalityFilters[provider] = ''; }
    select.replaceChildren();
    const all = document.createElement('option'); all.value = ''; all.textContent = '全部输入模态'; select.appendChild(all);
    modalities.forEach((modality) => { const option = document.createElement('option'); option.value = modality; option.textContent = modality; select.appendChild(option); });
    select.value = selected;
    select.disabled = modalities.length === 0;
  }

  function renderModelCatalog(provider, host, query = '') {
    renderModalityOptions(provider, host);
    const selected = new Set(visibleModelsFor(provider)); host.innerHTML = '';
    const modality = state.providerModalityFilters[provider] || '';
    const models = state.providerModels[provider].filter((model) => `${model.id} ${model.display_name || ''}`.toLowerCase().includes(query.toLowerCase())
      && (!modality || (Array.isArray(model.input_modalities) && model.input_modalities.includes(modality))));
    if (!models.length) { host.innerHTML = `<div class="set-help">${state.providerModels[provider].length ? '没有匹配的模型。' : '尚未获取模型，点击刷新。'}</div>`; return; }
    models.forEach((model) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = `model-option${selected.has(model.id) ? ' on' : ''}`;
      const main = document.createElement('span'); main.className = 'model-option-main';
      const name = document.createElement('span'); name.className = 'model-option-name'; name.textContent = model.display_name || model.id;
      const meta = document.createElement('span'); meta.className = 'model-option-meta'; meta.textContent = modelMeta(model); main.append(name, document.createElement('br'), meta); button.appendChild(main);
      button.disabled = model.available === false;
      button.addEventListener('click', () => {
        const next = new Set(visibleModelsFor(provider)); if (next.has(model.id)) next.delete(model.id); else next.add(model.id);
        queuePreferencePatch({ models: { visible: { [provider]: [...next] } } });
        state.preferences = state.preferences || { version: 0, etag: 'v0', data: {} };
        state.preferences.data = deepMerge(state.preferences.data, { models: { visible: { [provider]: [...next] } } });
        renderModelCatalog(provider, host, query); global.renderContacts?.();
      }); host.appendChild(button);
    });
  }

  async function refreshProviderModels(provider, connectionId, ui, explicit = true) {
    if (!connectionId) { ui.status.textContent = '请先保存 Provider 连接'; return; }
    ui.status.textContent = '正在刷新模型…'; ui.refresh.disabled = true;
    try {
      const path = `/provider-connections/${encodeURIComponent(connectionId)}/models${explicit ? ':refresh' : ''}`;
      const data = await api(path, { method: explicit ? 'POST' : 'GET', ...(explicit ? { body: {} } : {}) });
      state.providerModels[provider] = data.models || [];
      const fetched = data.refreshed_at || data.fetched_at;
      ui.status.textContent = `${data.stale ? '缓存已过期 · ' : ''}${state.providerModels[provider].length} 个模型${fetched ? ` · ${global.formatTime?.(fetched) || fetched}` : ''}`;
      renderModelCatalog(provider, ui.catalog, ui.search.value);
      global.renderContacts?.();
    } catch (error) { ui.status.textContent = providerErrorText(error); }
    finally { ui.refresh.disabled = false; }
  }

  function providerPanel(provider, label) {
    const item = document.createElement('div'); item.className = 'accordion-item'; item.dataset.providerV2 = provider;
    item.innerHTML = `<div class="accordion-head"><span class="accordion-label"></span><span class="accordion-status off">未配置</span><div class="accordion-chev"><i data-lucide="chevron-down"></i></div></div><div class="accordion-body"><div class="accordion-inner"><div class="set-lbl">API Key</div><input type="password" class="set-input provider-key protected-key" autocomplete="off" placeholder="仅写入，不会回显"><div class="provider-tools"><input class="set-input provider-search" type="search" placeholder="搜索模型"><button class="provider-icon-btn provider-refresh" type="button" aria-label="刷新模型" title="刷新模型"><svg viewBox="0 0 24 24"><path d="M20 7v5h-5M4 17v-5h5M6.1 8.2A7 7 0 0 1 18.6 7M17.9 15.8A7 7 0 0 1 5.4 17"/></svg></button><button class="provider-icon-btn provider-add" type="button" aria-label="新增连接" title="新增连接"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button></div><div class="provider-filter-row"><select class="provider-modality-filter" aria-label="按输入模态筛选模型"><option value="">全部输入模态</option></select></div><div class="provider-status" aria-live="polite">尚未获取模型</div><div class="model-catalog"></div></div></div>`;
    item.querySelector('.accordion-label').textContent = label;
    const ui = { status: item.querySelector('.provider-status'), refresh: item.querySelector('.provider-refresh'), search: item.querySelector('.provider-search'), catalog: item.querySelector('.model-catalog') };
    item.querySelector('.accordion-head').addEventListener('click', () => global.toggleAccordion?.(item));
    ui.search.addEventListener('input', () => renderModelCatalog(provider, ui.catalog, ui.search.value));
    item.querySelector('.provider-modality-filter').addEventListener('change', (event) => { state.providerModalityFilters[provider] = event.target.value; renderModelCatalog(provider, ui.catalog, ui.search.value); });
    ui.refresh.addEventListener('click', () => { const connection = state.providerConnections.filter((value) => value.provider === provider && value.enabled !== false && value.endpoint_valid !== false).at(-1); void refreshProviderModels(provider, connection?.id, ui, true); });
    item.querySelector('.provider-add').addEventListener('click', async () => {
      const key = item.querySelector('.provider-key').value; if (!key) { ui.status.textContent = '请输入 API Key'; return; }
      const add = item.querySelector('.provider-add'); add.disabled = true;
      try {
        const created = await api('/provider-connections', { method: 'POST', body: { provider, name: `${label} · ${new Date().toLocaleDateString('zh-CN')}`, api_key: key } });
        item.querySelector('.provider-key').value = '';
        state.providerConnections.push(created.provider_connection);
        item.querySelector('.accordion-status').textContent = '已配置'; item.querySelector('.accordion-status').classList.remove('off');
        await refreshProviderModels(provider, created.provider_connection.id, ui, true);
      } catch (error) { ui.status.textContent = providerErrorText(error); }
      finally { item.querySelector('.provider-key').value = ''; add.disabled = false; }
    });
    return { item, ui };
  }

  async function loadProviderUi() {
    const host = document.getElementById('gate6ProviderCard'); if (!host || !state.authenticated) return;
    try {
      const [connections, external] = await Promise.all([api('/provider-connections'), api('/external-runtimes')]);
      state.providerConnections = connections.provider_connections || []; state.externalRuntimes = external.external_runtimes || [];
      host.querySelectorAll('[data-provider-v2]').forEach((item) => {
        const provider = item.dataset.providerV2; const connection = state.providerConnections.filter((value) => value.provider === provider && value.enabled !== false && value.endpoint_valid !== false).at(-1);
        const badge = item.querySelector('.accordion-status'); badge.textContent = connection ? (connection.status === 'error' ? '连接异常' : '已配置') : '未配置'; badge.classList.toggle('off', !connection || connection.status === 'error');
        if (connection) {
          const ui = item.__providerUi; void refreshProviderModels(provider, connection.id, ui, false);
        }
      });
      renderExternalRows();
      void global.YanlanProviders?.refresh();
    } catch (error) { global.showToast?.(error.message); }
  }

  function renderExternalRows() {
    const list = document.getElementById('externalRuntimeList'); if (!list) return; list.innerHTML = '';
    state.externalRuntimes.forEach((runtime) => { const row = document.createElement('div'); row.className = 'external-row'; row.textContent = `${runtime.name} · ${runtime.status || 'unknown'} · ${runtime.enabled === false ? '已停用' : '已启用'}`; list.appendChild(row); });
  }

  function installProviderUi() {
    const section = document.querySelector('#scr-settings .settings-scroll > .settings-section'); if (!section) return;
    section.querySelector('.settings-section-title').textContent = 'Provider 与模型';
    const card = section.querySelector('.settings-card'); card.id = 'gate6ProviderCard'; card.innerHTML = '';
    [['openrouter', 'OpenRouter'], ['glm', 'GLM'], ['deepseek', 'DeepSeek']].forEach(([provider, label]) => { const built = providerPanel(provider, label); built.item.__providerUi = built.ui; card.appendChild(built.item); });
    const external = document.createElement('div'); external.className = 'accordion-item'; external.innerHTML = `<div class="accordion-head"><span class="accordion-label">External Runtime</span><span class="accordion-status off">配置状态</span><div class="accordion-chev"><i data-lucide="chevron-down"></i></div></div><div class="accordion-body"><div class="accordion-inner"><div class="set-lbl">名称</div><input class="set-input" id="externalName" placeholder="本地运行时"><div class="set-lbl">Base URL</div><input class="set-input" id="externalUrl" type="url" placeholder="https://runtime.example"><div class="set-lbl">认证 Token</div><input class="set-input protected-key" id="externalToken" type="password" autocomplete="off" placeholder="仅写入，不会回显"><div class="provider-tools"><button class="provider-icon-btn" id="externalAdd" type="button" aria-label="新增 External Runtime" title="新增"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button></div><div class="provider-status" id="externalStatus"></div><div id="externalRuntimeList"></div></div></div>`;
    external.querySelector('.accordion-head').addEventListener('click', () => global.toggleAccordion?.(external));
    external.querySelector('#externalAdd').addEventListener('click', async () => {
      const name = external.querySelector('#externalName').value.trim(), base_url = external.querySelector('#externalUrl').value.trim(), auth_token = external.querySelector('#externalToken').value;
      if (!name || !base_url || !auth_token) { external.querySelector('#externalStatus').textContent = '请完整填写名称、地址和 Token'; return; }
      try {
        const created = await api('/external-runtimes', { method: 'POST', body: { name, base_url, auth_token, enabled: true } });
        external.querySelector('#externalToken').value = '';
        const tested = await api(`/external-runtimes/${encodeURIComponent(created.external_runtime.id)}/test`, { method: 'POST', body: {} });
        state.externalRuntimes.push(tested.external_runtime); renderExternalRows(); external.querySelector('#externalStatus').textContent = tested.test?.status === 'ok' ? '连接正常' : '已保存，测试未通过';
      } catch (error) { external.querySelector('#externalStatus').textContent = error.message; }
      finally { external.querySelector('#externalToken').value = ''; }
    });
    card.appendChild(external); if (global.lucide) global.lucide.createIcons({ nodes: [section] });
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '大小未知';
    if (bytes < 1024) return `${bytes} B`; if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  function uploadStateText(upload) {
    if (upload.status === 'uploading') return `上传中 ${upload.progress}%`;
    if (upload.status === 'ready') return '已上传';
    if (upload.status === 'cancelled') return '已取消';
    return upload.error || '上传失败';
  }

  function renderUploadTray() {
    const tray = document.getElementById('attachmentTray'); if (!tray) return; tray.innerHTML = ''; tray.classList.toggle('on', state.uploads.length > 0);
    state.uploads.forEach((upload) => {
      const chip = document.createElement('div'); chip.className = 'upload-chip';
      if (upload.previewUrl) { const preview = document.createElement('img'); preview.className = 'upload-preview'; preview.src = upload.previewUrl; preview.alt = ''; chip.appendChild(preview); }
      const name = document.createElement('div'); name.className = 'upload-name'; name.textContent = upload.file.name;
      const status = document.createElement('div'); status.className = `upload-state${upload.status === 'error' ? ' error' : ''}`; status.textContent = uploadStateText(upload);
      const progress = document.createElement('div'); progress.className = 'upload-progress'; progress.innerHTML = `<span style="width:${upload.progress}%"></span>`;
      const actions = document.createElement('div'); actions.className = 'upload-actions';
      if (upload.status === 'error' || upload.status === 'cancelled') { const retry = document.createElement('button'); retry.textContent = '重试'; retry.addEventListener('click', () => startUpload(upload)); actions.appendChild(retry); }
      const remove = document.createElement('button'); remove.textContent = upload.status === 'uploading' ? '取消' : '移除'; remove.addEventListener('click', () => removeUpload(upload)); actions.appendChild(remove);
      chip.append(name, status, progress, actions); tray.appendChild(chip);
    });
  }

  function uploadAttachment(upload) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest(); upload.xhr = xhr; xhr.open('POST', `${API_BASE}/attachments`); xhr.withCredentials = true; xhr.setRequestHeader('Accept', 'application/json'); xhr.setRequestHeader('Idempotency-Key', upload.idempotencyKey);
      xhr.upload.addEventListener('progress', (event) => { if (event.lengthComputable) { upload.progress = Math.round(event.loaded / event.total * 100); renderUploadTray(); } });
      xhr.addEventListener('load', () => {
        let data = null; try { data = JSON.parse(xhr.responseText || 'null'); } catch {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(data); else { const error = data?.error || {}; reject(new Gate6ApiError(error.user_message || error.message || `上传失败（${xhr.status}）`, xhr.status, error.code, error.request_id)); }
      });
      xhr.addEventListener('error', () => reject(new Gate6ApiError('上传网络中断，可重试', 0, 'network')));
      xhr.addEventListener('abort', () => reject(new Gate6ApiError('上传已取消', 0, 'cancelled')));
      const form = new FormData(); form.append('file', upload.file, upload.file.name); xhr.send(form);
    });
  }

  async function startUpload(upload, authRetried = false) {
    if (!navigator.onLine) { upload.status = 'error'; upload.error = '当前离线，无法上传'; renderUploadTray(); return; }
    upload.status = 'uploading'; upload.progress = 0; upload.error = ''; renderUploadTray();
    try { const data = await uploadAttachment(upload); upload.asset = data.attachment; upload.status = 'ready'; upload.progress = 100; }
    catch (error) {
      if (error.status === 401) {
        if (!authRetried && await refreshSession()) { await startUpload(upload, true); return; }
        await invalidateSession(); return;
      }
      upload.status = error.code === 'cancelled' ? 'cancelled' : 'error'; upload.error = error.message;
    }
    finally { upload.xhr = null; renderUploadTray(); }
  }

  async function removeUpload(upload) {
    if (upload.status === 'uploading') upload.xhr?.abort();
    if (upload.previewUrl) { URL.revokeObjectURL(upload.previewUrl); upload.previewUrl = null; }
    upload.file = null;
    state.uploads = state.uploads.filter((item) => item !== upload); renderUploadTray();
    if (upload.asset?.id) {
      try { await api(`/attachments/${encodeURIComponent(upload.asset.id)}`, { method: 'DELETE' }); }
      catch (error) { global.showToast?.(`附件已从草稿移除，但服务器清理失败：${error.message}`); }
    }
  }

  function addFiles(files) {
    const remaining = Math.max(0, 20 - state.uploads.length); const selected = [...files];
    if (selected.length > remaining) global.showToast?.('单条消息最多添加 20 个附件');
    selected.slice(0, remaining).forEach((file) => {
      if (file.size === 0) { global.showToast?.(`「${file.name}」是空文件，未上传`); return; }
      if (file.size > 20 * 1024 * 1024) { global.showToast?.(`「${file.name}」超过 20 MB，未上传`); return; }
      const lower = file.name.toLowerCase();
      const allowed = file.type.startsWith('image/') || file.type.startsWith('audio/') || file.type === 'application/pdf'
        || (file.type === '' && /\.(png|jpe?g|webp|gif|pdf|mp3|wav|m4a|ogg)$/i.test(lower));
      if (!allowed) { global.showToast?.(`「${file.name}」的类型不受支持`); return; }
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
      const upload = { file, previewUrl, status: 'pending', progress: 0, error: '', asset: null, xhr: null, idempotencyKey: `attachment-${crypto.randomUUID()}` };
      state.uploads.push(upload); void startUpload(upload);
    }); renderUploadTray();
  }

  function revokeAttachmentBlobs() { state.attachmentBlobs.forEach((url) => URL.revokeObjectURL(url)); state.attachmentBlobs.clear(); }

  async function fetchPrivateBytes(path, retried = false) {
    const response = await fetch(`${API_BASE}${path}`, { credentials: 'same-origin', cache: 'no-store' });
    if (response.status !== 401) return response;
    if (!retried && await refreshSession()) return fetchPrivateBytes(path, true);
    await invalidateSession();
    throw new Gate6ApiError('登录已失效，请重新登录。', 401, 'session_invalid');
  }

  async function fetchAttachmentBlob(attachment, kind, element) {
    const key = `${attachment.id}:${kind}`;
    try {
      const response = await fetchPrivateBytes(`/attachments/${encodeURIComponent(attachment.id)}/${kind}`);
      if (!response.ok) throw new Gate6ApiError(`附件读取失败（${response.status}）`, response.status, response.status === 416 ? 'range_not_satisfiable' : 'attachment_read_failed');
      const url = URL.createObjectURL(await response.blob()); const old = state.attachmentBlobs.get(key); if (old) URL.revokeObjectURL(old); state.attachmentBlobs.set(key, url); element.src = url;
    } catch (error) { const text = document.createElement('div'); text.className = 'attachment-error'; text.textContent = error.message; element.replaceWith(text); }
  }

  async function fetchAttachmentImage(attachment, image) {
    try {
      const response = await fetchPrivateBytes(`/attachments/${encodeURIComponent(attachment.id)}/thumbnail`);
      if (!response.ok) throw new Error('thumbnail unavailable');
      const key = `${attachment.id}:thumbnail`; const url = URL.createObjectURL(await response.blob()); state.attachmentBlobs.set(key, url); image.src = url;
    } catch (error) { if (error.status !== 401) await fetchAttachmentBlob(attachment, 'content', image); }
  }

  async function renderMessageAttachments(article, attachments) {
    if (!attachments?.length) return;
    const stack = article.querySelector('.msg-stack'); const host = document.createElement('div'); host.className = 'message-attachments';
    for (const attachment of attachments) {
      const item = document.createElement('div'); item.className = 'message-attachment';
      const label = document.createElement('div'); label.textContent = `${attachment.original_name || '附件'} · ${formatBytes(attachment.size_bytes)}`; item.appendChild(label);
      if (attachment.kind === 'image' || attachment.mime_type?.startsWith('image/')) { const image = document.createElement('img'); image.alt = attachment.original_name || '图片附件'; item.appendChild(image); void fetchAttachmentImage(attachment, image); }
      else if (attachment.kind === 'audio' || attachment.mime_type?.startsWith('audio/')) { const audio = document.createElement('audio'); audio.controls = true; audio.preload = 'metadata'; item.appendChild(audio); void fetchAttachmentBlob(attachment, 'content', audio); }
      else if (attachment.kind === 'pdf' || attachment.mime_type === 'application/pdf') {
        const detail = document.createElement('div'); detail.textContent = 'PDF · 页数读取中…'; item.appendChild(detail);
        void api(`/attachments/${encodeURIComponent(attachment.id)}`).then((data) => { const pages = data.attachment?.metadata?.page_count; detail.textContent = `PDF · ${Number.isFinite(pages) ? `${pages} 页` : '页数未知'}`; }).catch((error) => { detail.textContent = `PDF 元数据失败：${error.message}`; });
      }
      host.appendChild(item);
    }
    stack.insertBefore(host, stack.querySelector('.msg-meta'));
  }

  function setActiveGeneration(conversationId, generationId) {
    if (!conversationId || !generationId) return;
    state.activeGenerations.set(conversationId, generationId);
    if (global.curConversation?.id === conversationId) {
      global.activeGeneration = generationId;
      global.showGenerationUi?.(true);
    }
  }

  function clearActiveGeneration(conversationId, generationId) {
    if (state.activeGenerations.get(conversationId) === generationId) state.activeGenerations.delete(conversationId);
    if (global.curConversation?.id === conversationId && global.activeGeneration === generationId) {
      global.activeGeneration = null;
      global.showGenerationUi?.(false);
    }
  }

  function followGeneration(conversationId, generationId, announceTerminal = false) {
    const existing = state.generationStreams.get(generationId); if (existing) return existing.promise;
    setActiveGeneration(conversationId, generationId);
    const controller = new AbortController();
    const stream = (async () => {
      try { await original.streamGeneration?.(generationId, controller.signal); }
      finally {
        clearActiveGeneration(conversationId, generationId);
        state.generationStreams.delete(generationId);
        if (announceTerminal && !controller.signal.aborted) state.broadcast?.postMessage({ type: 'generation.terminal', conversationId, generationId });
      }
    })();
    state.generationStreams.set(generationId, { promise: stream, controller });
    return stream;
  }

  async function sendWithAttachments(lockHeld = false) {
    const input = document.getElementById('msgInput'); const content = input.value.trim();
    const ready = state.uploads.filter((upload) => upload.status === 'ready');
    if (state.uploads.some((upload) => upload.status === 'uploading' || upload.status === 'pending')) { global.showToast?.('请等待附件上传完成'); return; }
    if (!content && !ready.length) return;
    if (!global.curConversation || global.activeGeneration || state.pendingSends.has(global.curConversation.id)) return;
    if (!lockHeld && navigator.locks?.request) {
      const lockedConversationId=global.curConversation.id;
      return navigator.locks.request(`yanlan-send-${lockedConversationId}`, { ifAvailable: true }, (lock) => {
        if (!lock) { global.showToast?.('另一窗口正在发送这段会话'); return undefined; }
        if(global.curConversation?.id!==lockedConversationId)return undefined;
        return sendWithAttachments(true);
      });
    }
    const conversationId = global.curConversation.id;
    state.pendingSends.add(conversationId);
    const ids = ready.map((upload) => upload.asset.id);
    let attempt = state.sendAttempt;
    if (!attempt || attempt.conversationId!==conversationId || attempt.content !== content || JSON.stringify(attempt.attachmentIds) !== JSON.stringify(ids)) {
      attempt = { conversationId, content, attachmentIds: ids, messageKey: `message-${crypto.randomUUID()}`, generationKey: `generation-${crypto.randomUUID()}`, message: null };
      state.sendAttempt = attempt;
    }
    global.showGenerationUi?.(true);
    try {
      if (!attempt.message) {
        const sent = await api(`/conversations/${encodeURIComponent(conversationId)}/messages`, { method: 'POST', headers: { 'Idempotency-Key': attempt.messageKey }, body: { content, attachment_ids: ids } });
        attempt.message = sent.message; if(global.curConversation?.id===conversationId){document.getElementById('msgList').appendChild(global.createMessageElement(sent.message)); global.scrollChat?.(true);}
      }
      const created = await api(`/conversations/${encodeURIComponent(conversationId)}/generations`, { method: 'POST', headers: { 'Idempotency-Key': attempt.generationKey }, body: { message_ids: [attempt.message.id] } });
      const generationId = created.generation.generation_id;
      setActiveGeneration(conversationId, generationId); state.broadcast?.postMessage({ type: 'generation.started', conversationId, generationId });
      if(global.curConversation?.id===conversationId){input.value = ''; input.style.height = '';} localStorage.removeItem(`yl.draft.${conversationId}`); state.uploads.forEach((upload) => { if (upload.previewUrl) URL.revokeObjectURL(upload.previewUrl); upload.previewUrl = null; upload.file = null; }); state.uploads = []; state.sendAttempt = null; renderUploadTray();
      await followGeneration(conversationId, generationId, true);
    } catch (error) { if(global.curConversation?.id===conversationId){global.showGenerationUi?.(false); input.value = content; global.showToast?.(error.status === 422 ? `附件或上下文不受支持：${error.message}` : error.message);} }
    finally { state.pendingSends.delete(conversationId); }
  }

  function installAttachments() {
    const composer = document.querySelector('#scr-chat .composer'); const line = composer?.querySelector('.write-line'); if (!composer || !line || document.getElementById('attachmentTray')) return;
    const tray = document.createElement('div'); tray.id = 'attachmentTray'; tray.className = 'attachment-tray'; composer.insertBefore(tray, line);
    const input = document.createElement('input'); input.type = 'file'; input.multiple = true; input.accept = 'image/*,application/pdf,audio/*'; input.hidden = true; input.id = 'attachmentInput';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'attach-btn'; button.setAttribute('aria-label', '添加附件'); button.title = '添加附件'; button.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21.4 11.6 12 21a6 6 0 0 1-8.5-8.5l10-10a4 4 0 0 1 5.7 5.7l-10 10a2 2 0 1 1-2.8-2.8l9.3-9.3"/></svg>';
    button.addEventListener('click', () => input.click()); input.addEventListener('change', () => { addFiles(input.files || []); input.value = ''; }); line.insertBefore(button, line.firstChild); line.appendChild(input);
    const send = document.getElementById('sendBtn'); send.addEventListener('click', (event) => { event.preventDefault(); event.stopImmediatePropagation(); if(global.activeGeneration)void global.stopChatGeneration();else void sendWithAttachments(); }, true);
    document.getElementById('msgInput').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); event.stopImmediatePropagation(); if(!global.activeGeneration)void sendWithAttachments(); } }, true);
    document.getElementById('msgInput').addEventListener('input', () => { if (global.curConversation) localStorage.setItem(`yl.draft.${global.curConversation.id}`, document.getElementById('msgInput').value); });
  }

  const original = {
    applyTheme: global.applyTheme,
    applyBackground: global.applyBackground,
    applyFont: global.applyFont,
    applyBubble: global.applyBubble,
    showSparkPet: global.showSparkPet,
    createMessageElement: global.createMessageElement,
    disposeMessageElements: global.disposeMessageElements,
    openChat: global.openChat,
    closeScreen: global.closeScreen,
    streamGeneration: global.streamGeneration,
  };
  if (original.applyTheme) global.applyTheme = (id) => { original.applyTheme(id); queuePreferencePatch({ appearance: { theme: id } }); };
  if (original.applyBackground) global.applyBackground = (id) => { original.applyBackground(id); queuePreferencePatch({ appearance: { background: id } }); };
  if (original.applyFont) global.applyFont = (id) => { original.applyFont(id); queuePreferencePatch({ appearance: { font: id } }); };
  if (original.applyBubble) global.applyBubble = (id) => { original.applyBubble(id); queuePreferencePatch({ appearance: { bubble: id } }); };
  let sparkEnabled = true;
  function setSparkEnabled(enabled) {
    sparkEnabled = enabled;
    const toggle = document.getElementById('sparkEnabledToggle'); if (toggle) { toggle.classList.toggle('off', !enabled); toggle.setAttribute('aria-checked', String(enabled)); }
    const spark = document.getElementById('sparkPet'); if (spark) spark.classList.toggle('visible', enabled && state.authenticated);
  }
  if (original.showSparkPet) global.showSparkPet = () => { if (sparkEnabled) original.showSparkPet(); };
  if (original.createMessageElement) global.createMessageElement = (message, streaming = false) => {
    const article = original.createMessageElement(message, streaming);
    void renderMessageAttachments(article, message.attachments || []);
    return article;
  };
  if (original.disposeMessageElements) global.disposeMessageElements = () => { revokeAttachmentBlobs(); original.disposeMessageElements(); };
  if (original.openChat) global.openChat = async (...args) => { document.getElementById('app')?.classList.add('chat-active'); global.updateChatSparkDock?.();global.activeGeneration=null;global.showGenerationUi?.(false); const result = await original.openChat(...args); const conversationId = global.curConversation?.id; const active = conversationId ? state.activeGenerations.get(conversationId) : null; if (active) {global.activeGeneration=active;global.showGenerationUi?.(true);void followGeneration(conversationId, active, false);}else if(state.pendingSends.has(conversationId))global.showGenerationUi?.(true); const draft = global.curConversation ? localStorage.getItem(`yl.draft.${global.curConversation.id}`) : null; if (draft) { const input = document.getElementById('msgInput'); input.value = draft; input.dispatchEvent(new Event('input')); } return result; };
  if (original.closeScreen) global.closeScreen = (id) => { if (id === 'scr-chat') {document.getElementById('app')?.classList.remove('chat-active');global.updateChatSparkDock?.();} return original.closeScreen(id); };
  global.modelsForAgent = (agent) => {
    const provider = String(agent.runtimeType ?? agent.runtime_type ?? agent.runtime_config?.runtime_type ?? '').toLowerCase();
    if (provider === 'external') return [agent.model].filter(Boolean);
    const selected = visibleModelsFor(provider);
    return selected.length ? selected : [agent.model].filter(Boolean);
  };
  global.isApiBackedAgent = (agent) => ['openrouter', 'glm', 'deepseek', 'external'].includes(String(agent.runtimeType ?? agent.runtime_type ?? agent.runtime_config?.runtime_type ?? '').toLowerCase());

  function clearPrivateSessionState() {
    document.querySelectorAll('#newMcpToken,#newMcpHeaders [name="header-value"]').forEach(input=>{input.value='';});
    state.uploads.forEach((upload) => { try { upload.xhr?.abort(); } catch {} if (upload.previewUrl) URL.revokeObjectURL(upload.previewUrl); upload.previewUrl = null; upload.xhr = null; upload.file = null; });
    state.uploads = []; state.sendAttempt = null; renderUploadTray();
    revokeAttachmentBlobs();
    if (global.AVATAR_URLS instanceof Map) { global.AVATAR_URLS.forEach((url) => URL.revokeObjectURL(url)); global.AVATAR_URLS.clear(); }
    if (Array.isArray(global.GALLERY_URLS)) { global.GALLERY_URLS.forEach((url) => URL.revokeObjectURL(url)); global.GALLERY_URLS.length = 0; }
    global.YanlanGate75?.clearPrivateState();
    global.YanlanV03?.clearPrivateState();
    global.YanlanContacts?.clearPrivateState();
    global.YanlanMemoryScene?.clearPrivateState();
    global.YanlanProviders?.clearPrivateState();
    global.YanlanToolApprovals?.clear();
    original.disposeMessageElements?.();
    document.getElementById('msgList')?.replaceChildren();
    state.pendingSends.clear();state.activeGenerations.clear(); state.generationStreams.forEach((entry) => entry.controller.abort()); state.generationStreams.clear(); global.activeGeneration = null; global.showGenerationUi?.(false);
    state.currentDeviceId = null; state.syncCursor = null; state.preferences = null; state.preferencePatch = {}; state.conflict = false;
    state.providerConnections = []; state.providerModels = { openrouter: [], glm: [], deepseek: [] }; state.externalRuntimes = [];
    global.curAgent = null; global.curConversation = null;
  }

  function updateOnlineUi() {
    state.online = navigator.onLine;
    document.querySelectorAll('#sendBtn,#abortBtn,.api-save-btn,.refresh-models,#saveMcpBtn,[data-mcp-action],.provider-icon-btn,.device-revoke,.attach-btn').forEach((element) => element.classList.toggle('offline-disabled', !state.online));
    if (!state.online) setSyncStatus('offline', '离线，只读');
    else if (state.authenticated) { void pullSync(false).catch(() => {}); if (!state.syncAbort) startSync(); }
  }

  function hasUnsafeReloadState() {
    return Boolean(document.getElementById('msgInput')?.value.trim()) || Boolean(global.activeGeneration) || Boolean(document.querySelector('.contact-editor,.memory-scene,.provider-custom [data-provider]:not([hidden]),.provider-custom details[open]'));
  }

  function installPwaUi() {
    const host = document.querySelector('#scr-settings .settings-scroll'); if (!host || document.getElementById('gate6PwaSettings')) return;
    const section = document.createElement('div'); section.className = 'settings-section'; section.id = 'gate6PwaSettings';
    section.innerHTML = `<div class="settings-section-title">安装与更新</div><div class="settings-card"><div class="preference-status" id="pwaStatus">网页模式</div><button class="set-btn" id="installPwaBtn" style="display:none;margin:12px;width:calc(100% - 24px)">安装檐岚</button><button class="set-btn" id="updatePwaBtn" style="display:none;margin:12px;width:calc(100% - 24px)">应用新版本</button><div class="preference-status" id="iosInstallHelp" style="display:none">iPhone/iPad：点 Safari 的“分享”，再选“添加到主屏幕”。</div></div>`;
    host.appendChild(section);
    section.querySelector('#installPwaBtn').addEventListener('click', async () => {
      if (!state.installPrompt) return; await state.installPrompt.prompt(); await state.installPrompt.userChoice; state.installPrompt = null; section.querySelector('#installPwaBtn').style.display = 'none';
    });
    section.querySelector('#updatePwaBtn').addEventListener('click', () => {
      if (!state.waitingWorker) return;
      if (hasUnsafeReloadState()) { section.querySelector('#pwaStatus').textContent = '已有新版本；请先保存输入或等待回复完成'; return; }
      state.updateApproved = true; state.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    });
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
    section.querySelector('#iosInstallHelp').style.display = ios ? '' : 'none';
  }

  function showWaitingWorker(worker) {
    state.waitingWorker = worker;
    const button = document.getElementById('updatePwaBtn'); if (button) button.style.display = '';
    const status = document.getElementById('pwaStatus'); if (status) status.textContent = hasUnsafeReloadState() ? '新版本已就绪；当前输入/回复完成后再更新' : '新版本已就绪';
  }

  async function registerPwa() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    try {
      const registration = await navigator.serviceWorker.register('/app/sw.js', { scope: '/app/', updateViaCache: 'none' });
      if (registration.waiting) showWaitingWorker(registration.waiting);
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing; worker?.addEventListener('statechange', () => { if (worker.state === 'installed' && navigator.serviceWorker.controller) showWaitingWorker(worker); });
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (state.updateApproved && !hasUnsafeReloadState()) location.reload(); });
      const status = document.getElementById('pwaStatus'); if (status) status.textContent = matchMedia('(display-mode: standalone)').matches ? '已安装运行' : '可安装网页应用';
    } catch { const status = document.getElementById('pwaStatus'); if (status) status.textContent = 'Service Worker 注册失败'; }
  }

  global.addEventListener('online', updateOnlineUi);
  global.addEventListener('offline', updateOnlineUi);
  global.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); state.installPrompt = event; const button = document.getElementById('installPwaBtn'); if (button) button.style.display = ''; });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.authenticated) { void pullSync(false).catch(() => {}); if (!state.syncAbort) startSync(); } });
  state.broadcast?.addEventListener('message', (event) => {
    const message = event.data || {};
    if (message.type === 'preferences' && state.authenticated) { void loadPreferences(); return; }
    if (message.type === 'generation.started' && state.authenticated && message.conversationId && message.generationId) {
      setActiveGeneration(message.conversationId, message.generationId);
      if (global.curConversation?.id === message.conversationId) void followGeneration(message.conversationId, message.generationId, false);
      return;
    }
    if (message.type === 'generation.terminal' && message.conversationId && message.generationId) clearActiveGeneration(message.conversationId, message.generationId);
  });

  detachLegacySessionForm(); injectStyles(); installSyncPill(); installAccountSettings(); installProviderUi(); installAttachments(); installPwaUi(); void registerPwa();
  global.api = api;
  global.ensureBackendSession = ensureBackendSession;
  global.showSessionScreen = (message) => { void showAuthMode('login', message); };
  global.YanlanGate6 = Object.freeze({ state, api, fetchDetailed, fetchPrivateBytes, ensureBackendSession, showAuthMode, invalidateSession, pullSync, parseSseChunk, startSync, stopSync, queuePreferencePatch, savePreferences, loadDevices, loadProviderUi, refreshProviderModels, startUpload, sendWithAttachments, revokeAttachmentBlobs, clearPrivateSessionState, followGeneration, showWaitingWorker });
}(window));
