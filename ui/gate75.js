(function (global) {
  'use strict';
  const gate6 = global.YanlanGate6;
  const host = global.YanlanGate75Host;
  if (!gate6 || !host) return;

  const api = gate6.api;
  const privateBytes = gate6.fetchPrivateBytes;
  const state = { agentId: null, createKey: null, configurationState: 'pending', selectedAvatarId: null, avatarUrls: new Set(), myAvatarUrl: null };
  const slugify = (value) => String(value || '').trim().toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  const key = (prefix) => `${prefix}-${Date.now()}-${global.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`;
  const esc = (value) => String(value ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
  const show = (message) => global.showToast?.(message);

  function install() {
    if (document.getElementById('gate75AgentScreen')) return;
    const style = document.createElement('style');
    style.textContent = `.g75-mask{position:fixed;inset:0;z-index:1200;background:rgba(31,27,35,.35);display:none;align-items:flex-end;justify-content:center}.g75-mask.open{display:flex}.g75-sheet{width:min(680px,100%);max-height:94dvh;overflow:auto;background:var(--bg,#f7f4f7);border-radius:24px 24px 0 0;padding:18px}.g75-head{display:flex;align-items:center;justify-content:space-between}.g75-grid{display:grid;gap:12px}.g75-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}.g75-field{display:grid;gap:5px;font-size:12px;color:var(--t2)}.g75-field input,.g75-field textarea,.g75-field select{width:100%;box-sizing:border-box;border:1px solid #ddd;border-radius:11px;padding:10px;background:#fff;color:var(--t1)}.g75-field textarea{min-height:72px;resize:vertical}.g75-actions{display:flex;gap:10px;position:sticky;bottom:0;padding-top:12px;background:var(--bg,#f7f4f7)}.g75-actions button{flex:1}.g75-help{font-size:11px;color:var(--t2);line-height:1.5}.g75-error{color:#a33;min-height:18px}.g75-checks{display:grid;gap:6px}.g75-avatar-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;padding:10px}.g75-avatar{aspect-ratio:1;border:2px solid transparent;border-radius:14px;overflow:hidden;background:#eee;padding:0}.g75-avatar.selected{border-color:#8e6685}.g75-avatar img{width:100%;height:100%;object-fit:cover}.g75-my-preview{width:64px;height:64px;border-radius:50%;overflow:hidden;background:#eee;display:grid;place-items:center}.g75-my-preview img{width:100%;height:100%;object-fit:cover}@media(max-width:520px){.g75-row{grid-template-columns:1fr}}`;
    document.head.appendChild(style);
    const mask = document.createElement('div'); mask.id = 'gate75AgentScreen'; mask.className = 'g75-mask';
    mask.innerHTML = `<section class="g75-sheet" role="dialog" aria-modal="true" aria-labelledby="g75Title"><div class="g75-head"><h2 id="g75Title">创建助手</h2><button class="ib" type="button" data-close aria-label="关闭">×</button></div><form id="g75Form" class="g75-grid"><div class="g75-row"><label class="g75-field">名称<input name="name" maxlength="100" required></label><label class="g75-field">标识 slug<input name="slug" maxlength="64" pattern="[a-z0-9-]+" required></label></div><label class="g75-field">一句简介<input name="tagline" maxlength="200"></label><label class="g75-field">Persona / 说明<textarea name="about" maxlength="5000"></textarea></label><label class="g75-field">System prompt<textarea name="system_prompt" maxlength="20000"></textarea></label><div class="g75-row"><label class="g75-field">运行方式<select name="runtime" required></select></label><label class="g75-field">模型<select name="model" required></select></label></div><label class="g75-field">旧 OB 召回参数（需在工作台启用旧 OB）<select name="memory"><option value="off" selected>关闭（默认）</option><option value="manual">手动</option><option value="auto">自动</option></select></label><fieldset class="g75-field"><legend>可选只读 MCP</legend><div class="g75-checks" data-mcps></div></fieldset><div class="g75-help">新记忆请在星空工作台中启用并独立管理。保存分步执行；中断后可安全重试。头像由助手从图库选择。</div><div class="g75-error" role="alert"></div><div class="g75-actions"><button class="set-btn" type="button" data-close>取消</button><button class="set-btn" type="submit">保存并开始聊天</button></div></form></section>`;
    document.body.appendChild(mask);
    mask.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
    const form = mask.querySelector('form');
    form.name.addEventListener('input', () => { if (!form.slug.dataset.manual) form.slug.value = slugify(form.name.value) || `assistant-${Date.now().toString(36)}`; });
    form.slug.addEventListener('input', () => { form.slug.dataset.manual = '1'; form.slug.value = slugify(form.slug.value); });
    form.runtime.addEventListener('change', () => fillModels(form).catch(() => { form.querySelector('.g75-error').textContent = '模型列表加载失败，请重试'; }));
    form.addEventListener('submit', saveAgent);
    installAvatarSettings();
    global.addEventListener('pagehide', clearPrivateState);
  }

  async function loadOptions(form) {
    form._optionsReady = false; form._runtimeChoices = []; form._mcpChoices = []; form._modelTools = new Map();
    form.runtime.innerHTML = '<option value="">正在加载 Runtime…</option>'; form.model.innerHTML = '<option value="">正在加载模型…</option>';
    form.querySelector('[data-mcps]').innerHTML = '<span class="g75-help">正在加载 MCP…</span>';
    const [providers, external, mcps] = await Promise.all([api('/provider-connections'), api('/external-runtimes'), api('/mcp-servers')]);
    const choices = [];
    for (const p of providers.provider_connections || []) if (p.enabled && p.endpoint_valid !== false && (p.status === 'ok' || p.status === 'untested')) choices.push({ value: `provider:${p.id}`, label: `${p.provider} · ${p.name}`, type: p.provider, id: p.id, status: p.status, models: null });
    for (const x of external.external_runtimes || []) if (x.enabled && x.status === 'ok') {
      const models = Array.isArray(x.capabilities?.models) ? x.capabilities.models.filter((m) => typeof m === 'string' && m.trim()) : [];
      choices.push({ value: `external:${x.id}`, label: `External · ${x.name}`, type: 'external', id: x.id, models, adapter: x.capabilities?.adapter, tools: x.capabilities?.tools === true });
    }
    form._runtimeChoices = choices;
    form.runtime.innerHTML = choices.length ? choices.map((c) => `<option value="${esc(c.value)}">${esc(c.label)}</option>`).join('') : '<option value="">没有可用 Runtime</option>';
    form._mcpChoices = (mcps.mcp_servers || []).filter((m) => m.enabled && m.status === 'connected' && m.read_only === true);
    form.querySelector('[data-mcps]').innerHTML = form._mcpChoices
      .map((m) => `<label><input type="checkbox" name="mcp" value="${esc(m.id)}"> ${esc(m.name)}</label>`).join('') || '<span class="g75-help">没有可绑定的只读 MCP</span>';
    await fillModels(form);
    form._optionsReady = true;
  }

  async function fillModels(form, selected) {
    form._optionsReady = false; form.model.innerHTML = '<option value="">正在加载模型…</option>';
    const choice = form._runtimeChoices?.find((c) => c.value === form.runtime.value);
    let models = (choice?.models || []).map((id) => ({ id, tools: choice?.tools === true }));
    if(choice?.adapter==='claude-code') models=(await api('/claude-code/models')).models.map(m=>({id:m.id,label:m.display_name+' · 未验证',tools:choice.tools===true}));
    if (choice && choice.type !== 'external') {
      const data = await api(`/provider-connections/${encodeURIComponent(choice.id)}/models`);
      const trustworthy = choice.status === 'ok' || (choice.status === 'untested' && data.stale === false && data.refresh_error === undefined);
      models = trustworthy ? (data.models || []).filter((m) => m.available !== false).map((m) => ({ id: m.model || m.id, tools: m.supports_tools === true || choice.type === 'deepseek' })).filter((m) => Boolean(m.id)) : [];
    }
    if (selected && !models.some((m) => m.id === selected)) models.push({ id: selected, tools: choice?.tools === true || choice?.type === 'deepseek' });
    form._modelTools = new Map(models.map((m) => [m.id, m.tools === true]));
    form.model.innerHTML = models.length ? models.map((m) => `<option value="${esc(m.id)}">${esc(m.label||m.id)}</option>`).join('') : '<option value="">后端未提供可用模型</option>';
    if (selected) form.model.value = selected;
    form._optionsReady = true;
  }

  async function openCreate() {
    const form = document.getElementById('g75Form'); form.reset(); state.agentId = null; state.createKey = key('agent-create'); state.configurationState = 'pending'; delete form.slug.dataset.manual;
    document.getElementById('g75Title').textContent = '创建助手'; form.querySelector('[type=submit]').textContent = '保存并开始聊天'; form.memory.value = 'off'; form.querySelector('.g75-error').textContent = '正在加载后端能力…';
    document.getElementById('gate75AgentScreen').classList.add('open'); form.name.focus();
    try { await loadOptions(form); form.querySelector('.g75-error').textContent = ''; }
    catch { form._optionsReady = false; form.querySelector('.g75-error').textContent = 'Runtime、模型或 MCP 加载失败，请关闭后重试'; }
  }

  async function openEdit(agentId) {
    const form = document.getElementById('g75Form'); form.reset(); form._optionsReady = false;
    state.agentId = agentId; state.createKey = null; document.getElementById('g75Title').textContent = '继续配置助手'; document.getElementById('gate75AgentScreen').classList.add('open'); form.querySelector('.g75-error').textContent = '正在读取助手配置…';
    let detail, links;
    try { [detail, links] = await Promise.all([api(`/agents/${encodeURIComponent(agentId)}`), api(`/agents/${encodeURIComponent(agentId)}/mcp-links`)]); await loadOptions(form); }
    catch { form._optionsReady = false; form.querySelector('.g75-error').textContent = '助手配置、Runtime、模型或 MCP 加载失败，请关闭后重试'; return; }
    const a = detail.agent; const p = detail.profile || {}; const r = detail.runtime_config || {}; state.configurationState = a.configuration_state === 'ready' ? 'ready' : 'pending';
    document.getElementById('g75Title').textContent = state.configurationState === 'ready' ? '编辑助手' : '继续配置助手';
    form.querySelector('[type=submit]').textContent = state.configurationState === 'ready' ? '保存' : '保存并开始聊天';
    form.name.value = a.name; form.slug.value = a.slug; form.slug.dataset.manual = '1'; form.tagline.value = p.tagline || ''; form.about.value = p.about || ''; form.system_prompt.value = p.system_prompt || '';
    if (r.runtime_type) { form.runtime.value = r.runtime_type === 'external' ? `external:${r.external_runtime_config_id}` : `provider:${r.provider_connection_id}`; await fillModels(form, r.model); }
    else await fillModels(form);
    form.memory.value = r.params?.memory_recall?.mode || 'off';
    const active = new Set((links.mcp_links || []).filter((l) => l.enabled).map((l) => l.mcp_server_id)); form.querySelectorAll('[name=mcp]').forEach((x) => { x.checked = active.has(x.value); });
    form.querySelector('.g75-error').textContent = '';
    document.getElementById('gate75AgentScreen').classList.add('open');
  }

  function close() { document.getElementById('gate75AgentScreen')?.classList.remove('open'); }

  async function saveAgent(event) {
    event.preventDefault(); const form = event.currentTarget; const submit = form.querySelector('[type=submit]'); const error = form.querySelector('.g75-error');
    if (submit.disabled) return; submit.disabled = true; error.textContent = '';
    try {
      const creating = !state.agentId; const enteringChat = creating || state.configurationState !== 'ready';
      if (!form._optionsReady) throw new Error('后端配置尚未完整加载，请关闭后重试');
      const basic = { name: form.name.value.trim(), slug: slugify(form.slug.value), tagline: form.tagline.value.trim() || null, about: form.about.value.trim() || null, system_prompt: form.system_prompt.value };
      if (!basic.name || !basic.slug) throw new Error('请填写名称和有效的 slug');
      if (!state.agentId) {
        const created = await api('/agents', { method: 'POST', headers: { 'Idempotency-Key': state.createKey }, body: basic }); state.agentId = created.agent.id;
      } else {
        await api(`/agents/${encodeURIComponent(state.agentId)}`, { method: 'PATCH', body: { name: basic.name, slug: basic.slug } });
        await api(`/agents/${encodeURIComponent(state.agentId)}/profile`, { method: 'PATCH', body: { tagline: basic.tagline, about: basic.about, system_prompt: basic.system_prompt } });
      }
      const choice = form._runtimeChoices.find((c) => c.value === form.runtime.value); if (!choice || !form.model.value) throw new Error('请选择后端提供的 Runtime 与模型');
      const selected = [...form.querySelectorAll('[name=mcp]:checked')].map((x) => x.value);
      // Avatar tools are built into every Agent tool set. Keep them enabled for a model/runtime
      // with tool-call support even when the user did not bind an optional MCP server.
      const runtime = { runtime_type: choice.type, model: form.model.value, params: { memory_recall: { mode: form.memory.value } }, capabilities: { tools: form._modelTools?.get(form.model.value) === true || selected.length > 0 } };
      if (choice.type === 'external') { runtime.external_runtime_config_id = choice.id; if (choice.adapter) runtime.params.adapter = choice.adapter; } else runtime.provider_connection_id = choice.id;
      await api(`/agents/${encodeURIComponent(state.agentId)}/runtime`, { method: 'PUT', body: runtime });
      for (const server of form._mcpChoices) await api(`/agents/${encodeURIComponent(state.agentId)}/mcp-links/${encodeURIComponent(server.id)}`, { method: 'PUT', body: { enabled: selected.includes(server.id) } });
      await api(`/agents/${encodeURIComponent(state.agentId)}/configuration/complete`, { method: 'POST', body: {} });
      const conversation = enteringChat
        ? await api('/conversations', { method: 'POST', headers: { 'Idempotency-Key': `agent-first-conversation-${state.agentId}` }, body: { agent_id: state.agentId, title: '新会话' } })
        : null;
      const id = state.agentId; state.configurationState = 'ready'; close(); await host.reload();
      if (enteringChat) await host.openAgentById(id, conversation?.conversation.id);
      show(enteringChat ? '助手已准备好，可以发第一条消息了' : '助手设置已保存');
    } catch (e) { error.textContent = e.message || '保存失败，请重试'; }
    finally { submit.disabled = false; }
  }

  function revokeAvatarUrls() { for (const url of state.avatarUrls) URL.revokeObjectURL(url); state.avatarUrls.clear(); if (state.myAvatarUrl) URL.revokeObjectURL(state.myAvatarUrl); state.myAvatarUrl = null; }
  async function refreshMyAvatar(snapshot) {
    const data = snapshot === undefined ? await api('/me/avatar') : { avatar: snapshot };
    if (state.myAvatarUrl) { URL.revokeObjectURL(state.myAvatarUrl); state.myAvatarUrl = null; }
    const id = data.avatar?.avatar_asset_id; if (id) { const response = await privateBytes(`/avatar-assets/${encodeURIComponent(id)}/content`); if (!response.ok) throw new Error('头像读取失败'); state.myAvatarUrl = URL.createObjectURL(await response.blob()); host.setMyAvatarUrl(state.myAvatarUrl); }
    else host.clearMyAvatar();
    renderMyPreview();
  }
  function clearPrivateState() { revokeAvatarUrls(); host.clearMyAvatar(); document.querySelector('[data-g75-gallery]')?.replaceChildren(); }
  function renderMyPreview() { const box = document.querySelector('[data-g75-preview]'); if (!box) return; box.replaceChildren(); if (state.myAvatarUrl) { const img = document.createElement('img'); img.src = state.myAvatarUrl; img.alt = '我的头像'; box.appendChild(img); } else box.textContent = '猫'; }
  async function loadGallery() {
    const grid = document.querySelector('[data-g75-gallery]'); grid.innerHTML = ''; for (const url of state.avatarUrls) URL.revokeObjectURL(url); state.avatarUrls.clear(); const data = await api('/avatar-assets?limit=100');
    for (const asset of data.avatar_assets || []) { const response = await privateBytes(`/avatar-assets/${encodeURIComponent(asset.id)}/content`); if (!response.ok) continue; const url = URL.createObjectURL(await response.blob()); state.avatarUrls.add(url); const b = document.createElement('button'); b.type = 'button'; b.className = 'g75-avatar'; b.dataset.id = asset.id; b.innerHTML = `<img src="${esc(url)}" alt="${esc(asset.original_name || '头像')}">`; b.onclick = () => { state.selectedAvatarId = asset.id; grid.querySelectorAll('.selected').forEach((x) => x.classList.remove('selected')); b.classList.add('selected'); }; grid.appendChild(b); }
  }
  function installAvatarSettings() {
    const root = document.querySelector('#scr-settings .settings-scroll'); if (!root || document.getElementById('gate75MyAvatar')) return;
    const section = document.createElement('div'); section.className = 'settings-section'; section.id = 'gate75MyAvatar';
    section.innerHTML = `<div class="settings-section-title">我的头像</div><div class="settings-card"><div style="display:flex;gap:12px;align-items:center;padding:12px"><div class="g75-my-preview" data-g75-preview>猫</div><div class="g75-help">头像字节仅通过认证端点读取，不会写入离线缓存。</div></div><div class="g75-avatar-grid" data-g75-gallery></div><div style="display:flex;gap:8px;padding:12px"><label class="set-btn" style="text-align:center">上传<input type="file" accept="image/png,image/jpeg,image/webp" hidden data-g75-upload></label><button class="set-btn" data-g75-save>保存选择</button><button class="set-btn" data-g75-remove>移除</button></div></div>`; root.appendChild(section);
    section.querySelector('[data-g75-upload]').onchange = async (e) => { const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ''; bytes.forEach((v) => { binary += String.fromCharCode(v); }); const data = await api('/avatar-assets', { method: 'POST', body: { data_base64: btoa(binary), mime_type: file.type, original_name: file.name } }); state.selectedAvatarId = data.avatar_asset.id; await loadGallery(); };
    section.querySelector('[data-g75-save]').onclick = async () => { if (!state.selectedAvatarId) return show('请先选择头像'); await api('/me/avatar', { method: 'PUT', body: { avatar_asset_id: state.selectedAvatarId } }); await refreshMyAvatar(); show('头像已同步'); };
    section.querySelector('[data-g75-remove]').onclick = async () => { await api('/me/avatar', { method: 'DELETE' }); state.selectedAvatarId = null; await refreshMyAvatar({ avatar_asset_id: null }); show('头像已移除'); };
    loadGallery().catch(() => {}); refreshMyAvatar().catch(() => {});
  }

  install();
  global.YanlanGate75 = Object.freeze({ openCreate, openEdit, refreshMyAvatar, clearPrivateState });
}(window));
