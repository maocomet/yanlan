import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const testDir = dirname(fileURLToPath(import.meta.url));
const uiRoot = resolve(testDir, '..');
const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.woff2', 'font/woff2'], ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'], ['.png', 'image/png'], ['.webmanifest', 'application/manifest+json'],
]);
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    if (pathname === '/app/navigation-503') { response.writeHead(503, { 'content-type': 'text/html; charset=utf-8' }); response.end('<title>broken upstream</title>'); return; }
    const relative = pathname === '/app/' || pathname === '/app' ? 'v6.html' : pathname.startsWith('/app/') ? pathname.slice(5) : '';
    const file = resolve(uiRoot, relative);
    if (!relative || (file !== uiRoot && !file.startsWith(`${uiRoot}${sep}`))) throw new Error('not found');
    const body = await readFile(file);
    const headers = { 'content-type': mime.get(extname(file)) || 'application/octet-stream', 'x-content-type-options': 'nosniff' };
    if (relative === 'sw.js') { headers['cache-control'] = 'no-cache'; headers['service-worker-allowed'] = '/app/'; }
    response.writeHead(200, headers); response.end(body);
  } catch { response.writeHead(404); response.end('not found'); }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const executablePath = [
  process.env.YANLAN_TEST_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean).find(existsSync);
assert.ok(executablePath, '需要本机 Edge/Chrome，或设置 YANLAN_TEST_BROWSER');

const results = [];
function passed(name) { results.push(name); console.log(`PASS ${name}`); }
function json(route, status, body, headers = {}) { return route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) }); }
async function waitFor(check, label, timeoutMs = 5000) { const started = Date.now(); while (!check()) { if (Date.now() - started > timeoutMs) throw new Error(`timeout: ${label}`); await new Promise((resolveWait) => setTimeout(resolveWait, 20)); } }

let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const mock = {
    setupRequired: true, loggedIn: false, refreshStatus: 401, refreshCalls: 0, force401Calls: 0,
    setupFailures: 0, loginFailures: 0, recoverFailures: 0, logoutStatus: 200,
    setupAuthorization: '', preferences: null, preferencePut: null, preferencePuts: [],
    connections: [], connectionLoadFailures: 0, modelRefreshCalls: 0, uploadCalls: 0, messageCalls: 0,
    messageKeys: [], failFirstMessage: true, syncBootstrapCalls: 0, syncReset: false,
    modelRefreshError: 0, preferenceConflict: false, generationCalls: 0, streamCalls: 0,
    abortCalls: 0, abortFailures: 0, holdAbort: false, abortResolvers: [], holdMessage: false, messageResolvers: [],
    holdGenerationStreams: false, generationStreamEvent: 'generation.completed', streamResolvers: [],
    syncEventStatus: 200, syncEventCalls: 0, uploadStatus: 201, holdUpload: false, uploadResolvers: [],
    attachmentByteStatus: { thumbnail: 404, content: 200 }, attachmentByteCalls: { thumbnail: 0, content: 0 },
    agents: [], agentCreateCalls: 0, agentUpdateCalls: 0, agentCreateKeys: [], runtimePuts: [], runtimePutFailures: 0, profilePatches: [], configurationCompletes: 0, conversations: [], avatarId: null, firstMessageCalls: 0,
    avatarAssets: [{ id: 'avatar1', original_name: 'me.png', mime_type: 'image/png', status: 'active' }],
    approvalStatus: 'pending', approvalDecisions: [], approvalExpiresAt: Date.now() + 60_000,
  };

  await context.route('**/api/v1/**', async (route) => {
    const request = route.request(); const url = new URL(request.url()); const path = url.pathname.slice('/api/v1'.length); const method = request.method();
    if (path === '/auth/status') return json(route, 200, { setup_required: mock.setupRequired });
    if (path === '/auth/setup' && method === 'POST') { mock.setupAuthorization = request.headers().authorization || ''; if (mock.setupFailures-- > 0) return json(route, 401, { error: { code: 'authentication_error', user_message: '初始化凭证错误' } }); mock.setupRequired = false; return json(route, 201, { account: { id: 'u1', username: 'cat' }, recovery_code: 'RECOVERY-CODE-ONLY-ONCE' }); }
    if (path === '/auth/login' && method === 'POST') { if (mock.loginFailures-- > 0) return json(route, 401, { error: { code: 'authentication_error', user_message: '登录失败' } }); mock.loggedIn = true; return json(route, 200, { authenticated: true, user: { id: 'u1', username: 'cat' }, device: { id: 'd1' } }); }
    if (path === '/auth/recover' && method === 'POST') { if (mock.recoverFailures-- > 0) return json(route, 401, { error: { code: 'authentication_error', user_message: '恢复码错误' } }); mock.loggedIn = true; return json(route, 200, { authenticated: true, device: { id: 'd1' } }); }
    if (path === '/auth/session') return mock.loggedIn ? json(route, 200, { authenticated: true, device_id: 'd1' }) : json(route, 401, { error: { code: 'session_invalid', message: 'login' } });
    if (path === '/auth/refresh') { mock.refreshCalls += 1; return json(route, mock.refreshStatus, mock.refreshStatus === 200 ? { authenticated: true } : { error: { code: 'session_revoked', message: 'revoked' } }); }
    if (path === '/force-401') { mock.force401Calls += 1; return json(route, 401, { error: { code: 'session_invalid', message: 'revoked' } }); }
    if (path === '/auth/devices') return json(route, 200, { devices: [{ id: 'd1', label: '当前设备', user_agent: 'Edge', last_seen_at: new Date().toISOString(), revoked_at: null, is_current: true }, { id: 'd2', label: '手机', user_agent: 'Android', last_seen_at: new Date().toISOString(), revoked_at: null, is_current: false }] });
    if (path === '/auth/devices/d2' && method === 'DELETE') return json(route, 200, { device: { id: 'd2', revoked: true } });
    if (path === '/auth/logout') { if (mock.logoutStatus !== 200) return json(route, mock.logoutStatus, { error: { code: 'provider_error', user_message: '服务暂不可用' } }); mock.loggedIn = false; return json(route, 200, { authenticated: false }); }
    if (path === '/sync/bootstrap') { mock.syncBootstrapCalls += 1; return json(route, 200, { sync: { wall: `2026-08-24T00:00:0${mock.syncBootstrapCalls}Z`, agents: [], conversations: [], providers: [], mcps: [], devices: [], preferences: mock.preferences } }); }
    if (path === '/sync/changes') { if (mock.syncReset) { mock.syncReset = false; return json(route, 200, { sync: { reset: true, wall: '2026-08-24T00:00:09Z' } }); } return json(route, 200, { sync: { reset: false, wall: '2026-08-24T00:00:02Z', next_since: '2026-08-24T00:00:02Z', agents: [], conversations: [], providers: [], mcps: [], deleted: [] } }); }
    if (path === '/sync/events') { mock.syncEventCalls += 1; if (mock.syncEventStatus === 401) return json(route, 401, { error: { code: 'session_invalid', message: 'revoked' } }); return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: ping\ndata: {"t":1}\n\n' }); }
    if (path === '/me/preferences' && method === 'GET') return json(route, 200, { preferences: mock.preferences }, mock.preferences ? { ETag: `"v${mock.preferences.version}"` } : {});
    if (path === '/me/preferences' && method === 'PUT') { if (mock.preferenceConflict) { mock.preferenceConflict = false; return json(route, 409, { error: { code: 'version_conflict', user_message: '另一设备已更新' } }, { ETag: '"v9"' }); } mock.preferencePut = request.postDataJSON(); mock.preferencePuts.push(mock.preferencePut); const version = (mock.preferences?.version || 0) + 1; mock.preferences = { version, etag: `v${version}`, data: { ...mock.preferences?.data, ...mock.preferencePut.data }, updated_at: new Date().toISOString() }; return json(route, 200, { preferences: mock.preferences }, { ETag: `"v${version}"` }); }
    if (path === '/provider-connections' && method === 'GET') { if (mock.connectionLoadFailures-- > 0) return json(route, 503, { error: { code: 'provider_unavailable' } }); return json(route, 200, { provider_connections: mock.connections }); }
    if (path === '/provider-connections' && method === 'POST') { const body = request.postDataJSON(); const connection = { id: `pc${mock.connections.length + 1}`, provider: body.provider, name: body.name, status: 'untested', enabled: true }; mock.connections.push(connection); return json(route, 201, { provider_connection: connection }); }
    if (/\/provider-connections\/[^/]+\/models:refresh$/.test(path)) { mock.modelRefreshCalls += 1; if (mock.modelRefreshError) return json(route, mock.modelRefreshError, { error: { code: mock.modelRefreshError === 429 ? 'rate_limit' : 'timeout', message: 'refresh failed' } }); return json(route, 200, { models: [{ id: 'deepseek-chat', display_name: 'DeepSeek Chat', context_length: 64000, input_modalities: ['text'], output_modalities: ['text'], supports_streaming: true, supports_tools: true, available: true }, { id: 'deepseek-vision', display_name: 'DeepSeek Vision', context_length: null, input_modalities: ['text', 'image'], output_modalities: ['text'], supports_streaming: null, supports_tools: false, available: true }], refreshed_at: new Date().toISOString(), stale: false }); }
    if (/\/provider-connections\/[^/]+\/models$/.test(path)) return json(route, 200, { models: [{ id: 'deepseek-chat', model: 'deepseek-chat', supports_tools: false, available: true }], fetched_at: new Date().toISOString(), stale: false, next_cursor: null });
    if (path === '/claude-code/models') return json(route,200,{models:[{id:'claude-sonnet-4-5-20250929',display_name:'Claude Sonnet 4.5',availability:'unverified'},{id:'claude-sonnet-4-6',display_name:'Claude Sonnet 4.6',availability:'unverified'}]});
    if (path === '/external-runtimes') return json(route, method === 'GET' ? 200 : 201, method === 'GET' ? { external_runtimes: [{ id: 'cc1', name: 'Claude Code', status: 'ok', enabled: true, capabilities: { adapter: 'claude-code', models: ['sonnet'], tools: true } }] } : { external_runtime: { id: 'e1', name: 'runtime', status: 'unknown', enabled: true } });
    if (path === '/mcp-servers') return json(route, 200, { mcp_servers: [{ id: 'mcp-ro', name: '只读记忆', enabled: true, status: 'connected', read_only: true }] });
    if (path === '/agents' && method === 'POST') { mock.agentCreateCalls += 1; mock.agentCreateKeys.push(request.headers()['idempotency-key']); const body = request.postDataJSON(); const agent = { id: `a${mock.agents.length + 1}`, slug: body.slug, name: body.name, kind: 'ai', status: 'active', configuration_state: 'pending' }; mock.agents.push(agent); return json(route, 201, { agent, profile: { agent_id: agent.id, tagline: body.tagline, about: body.about, system_prompt: body.system_prompt, user_managed: { configuration_state: 'pending' } }, configuration: { state: 'pending' } }); }
    if (path === '/agents') return json(route, 200, { agents: mock.agents, next_cursor: null });
    if (/^\/agents\/a\d+$/.test(path) && method === 'PATCH') { mock.agentUpdateCalls += 1; const body = request.postDataJSON(); const agent = mock.agents.find((a) => path.endsWith(a.id)); Object.assign(agent, body); return json(route, 200, { agent }); }
    if (/^\/agents\/a\d+$/.test(path) && method === 'GET') { const agent = mock.agents.find((a) => path.endsWith(a.id)); return json(route, 200, { agent, profile: { tagline: '温柔', about: '测试助手', system_prompt: '安全回复', user_managed: { configuration_state: agent.configuration_state } }, runtime_config: mock.runtimePuts.at(-1)?.body || null }); }
    if (/^\/agents\/a\d+\/runtime$/.test(path) && method === 'PUT') { if (mock.runtimePutFailures-- > 0) return json(route, 503, { error: { code: 'provider_error', user_message: 'Runtime 保存失败' } }); const body = request.postDataJSON(); mock.runtimePuts.push({ path, body }); return json(route, 200, { runtime_config: { id: 'r1', agent_id: path.split('/')[2], ...body } }); }
    if (/^\/agents\/a\d+\/profile$/.test(path) && method === 'PATCH') { mock.profilePatches.push(request.postDataJSON()); return json(route, 200, { profile: { agent_id: path.split('/')[2], ...request.postDataJSON() } }); }
    if (/^\/agents\/a\d+\/configuration\/complete$/.test(path) && method === 'POST') { mock.configurationCompletes += 1; const agent = mock.agents.find((a) => path.includes(`/${a.id}/`)); agent.configuration_state = 'ready'; return json(route, 200, { agent, configuration: { state: 'ready' } }); }
    if (/^\/agents\/a\d+\/mcp-links$/.test(path)) return json(route, 200, { mcp_links: [] });
    if (/^\/agents\/a\d+\/mcp-links\/mcp-ro$/.test(path) && method === 'PUT') return json(route, 200, { mcp_link: { agent_id: path.split('/')[2], mcp_server_id: 'mcp-ro', enabled: request.postDataJSON().enabled } });
    if (path === '/conversations' && method === 'POST') { const body = request.postDataJSON(); const conversation = { id: `first-${mock.conversations.length + 1}`, agent_id: body.agent_id, title: body.title, status: 'active' }; mock.conversations.push(conversation); return json(route, 201, { conversation }); }
    if (path === '/conversations') return json(route, 200, { conversations: mock.conversations, next_cursor: null });
    if (/^\/conversations\/first-\d+$/.test(path)) return json(route, 200, { conversation: mock.conversations.find((c) => path.endsWith(c.id)), recent_messages: [] });
    if (path === '/me/avatar' && method === 'GET') return json(route, 200, { avatar: mock.avatarId ? { avatar_asset_id: mock.avatarId, updated_at: new Date().toISOString() } : null });
    if (path === '/me/avatar' && method === 'PUT') { mock.avatarId = request.postDataJSON().avatar_asset_id; return json(route, 200, { avatar: { avatar_asset_id: mock.avatarId, updated_at: new Date().toISOString() } }); }
    if (path === '/me/avatar' && method === 'DELETE') { mock.avatarId = null; return route.fulfill({ status: 204, body: '' }); }
    if (path === '/avatar-assets') return json(route, 200, { avatar_assets: mock.avatarAssets, next_cursor: null });
    if (path === '/avatar-assets/avatar1/content') return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'cache-control': 'private, no-store' }, body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64') });
    if (path === '/tool-approvals/approve1' && method === 'GET') return json(route, 200, { approval: { id: 'approve1', generation_id: 'g-approval', agent_id: 'a1', tool_name: 'set_my_avatar', status: mock.approvalStatus, expires_at: new Date(mock.approvalExpiresAt).toISOString(), avatar: { avatar_asset_id: 'avatar1', original_name: 'me.png', content_url: '/api/v1/avatar-assets/avatar1/content' } } });
    if (path === '/tool-approvals/approve1/decision' && method === 'POST') { const body = request.postDataJSON(); if (mock.approvalStatus !== 'pending') return json(route, 409, { error: { code: 'approval_conflict', user_message: '这次确认已经处理' } }); mock.approvalStatus = body.decision === 'allow_once' ? 'approved' : 'denied'; mock.approvalDecisions.push(body); return json(route, 200, { approval: { id: 'approve1', status: mock.approvalStatus } }); }
    if (path.startsWith('/tool-approvals?') || path === '/tool-approvals') return json(route, 200, { approvals: [] });
    if (path === '/attachments' && method === 'POST') { mock.uploadCalls += 1; if (mock.holdUpload) await new Promise((resolveUpload) => mock.uploadResolvers.push(resolveUpload)); if (mock.uploadStatus === 401) return json(route, 401, { error: { code: 'session_invalid', user_message: '上传会话失效' } }); return json(route, 201, { attachment: { id: 'att1', original_name: 'tiny.png', mime_type: 'image/png', size_bytes: 68, kind: 'image', status: 'ready', processing_status: 'ready' } }); }
    if (path === '/attachments/att1' && method === 'DELETE') return route.fulfill({ status: 204, body: '' });
    if (path === '/attachments/att1/thumbnail') { mock.attachmentByteCalls.thumbnail += 1; if (mock.attachmentByteStatus.thumbnail === 401) return json(route, 401, { error: { code: 'session_invalid' } }); return json(route, 404, { error: { code: 'not_found' } }); }
    if (path === '/attachments/att1/content') { mock.attachmentByteCalls.content += 1; if (mock.attachmentByteStatus.content === 401) return json(route, 401, { error: { code: 'session_invalid' } }); return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64') }); }
    if (path === '/attachments/pdf1') return json(route, 200, { attachment: { id: 'pdf1', metadata: { page_count: 7 } } });
    if (path === '/attachments/audio1/content') return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: Buffer.from([0x49, 0x44, 0x33, 0x04]) });
    if (path === '/conversations/c1/messages' && method === 'POST') { mock.messageCalls += 1; if(mock.holdMessage)await new Promise(resolveMessage=>mock.messageResolvers.push(resolveMessage)); mock.messageKeys.push(request.headers()['idempotency-key']); if (mock.failFirstMessage) { mock.failFirstMessage = false; return json(route, 500, { error: { code: 'internal_error', user_message: '暂时失败' } }); } const body = request.postDataJSON(); return json(route, 201, { message: { id: 'm1', conversation_id: 'c1', role: 'user', author_kind: 'user', content: body.content, attachments: [{ id: 'att1', original_name: 'tiny.png', mime_type: 'image/png', size_bytes: 68, kind: 'image', status: 'ready' }], created_at: new Date().toISOString(), deleted_at: null } }); }
    if (/^\/conversations\/first-\d+\/messages$/.test(path) && method === 'POST') { mock.firstMessageCalls += 1; const body = request.postDataJSON(); return json(route, 201, { message: { id: 'first-message', conversation_id: path.split('/')[2], role: 'user', author_kind: 'user', content: body.content, attachments: [], created_at: new Date().toISOString(), deleted_at: null } }); }
    if (path === '/conversations/c1/generations' && method === 'POST') { mock.generationCalls += 1; return json(route, 202, { generation: { generation_id: `g${mock.generationCalls}` } }); }
    if (/^\/conversations\/first-\d+\/generations$/.test(path) && method === 'POST') { mock.generationCalls += 1; return json(route, 202, { generation: { generation_id: `g${mock.generationCalls}` } }); }
    if (/^\/generations\/g\d+\/abort$/.test(path) && method === 'POST') {
      mock.abortCalls++; if(mock.abortFailures-- > 0)return json(route,503,{error:{code:'provider_error',user_message:'模拟停止失败'}});
      if(mock.holdAbort)await new Promise(resolveAbort=>mock.abortResolvers.push(resolveAbort));
      mock.generationStreamEvent='generation.aborted';mock.streamResolvers.splice(0).forEach(resolveStream=>resolveStream());
      return json(route,200,{generation:{generation_id:path.split('/')[2],status:'aborted'}});
    }
    if (/^\/generations\/g\d+\/stream$/.test(path)) { mock.streamCalls += 1; if (mock.holdGenerationStreams) await new Promise((resolveStream) => mock.streamResolvers.push(resolveStream)); const generationId = path.split('/')[2]; const event = mock.generationStreamEvent; return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `id: 1\nevent: ${event}\ndata: {"generation_id":"${generationId}","status":"${event.split('.')[1]}","message_ids":[]}\n\n` }); }
    if (/^\/generations\/g\d+$/.test(path)) { const generationId = path.split('/')[2]; return json(route, 200, { generation: { generation_id: generationId, status: mock.generationStreamEvent.split('.')[1], output_messages: [] } }); }
    return json(route, 404, { error: { code: 'not_found', message: path } });
  });

  await page.goto(`${origin}/app/`, { waitUntil: 'load' });
  await page.evaluate(() => { document.getElementById('lockScreen').classList.add('hidden'); localStorage.setItem('yl.theme', 'sky'); localStorage.setItem('yl.font', 'wenkai'); });
  await page.evaluate(() => YanlanGate6.ensureBackendSession());
  assert.equal(await page.locator('.session-title').textContent(), '首次初始化檐岚');
  assert.equal(await page.locator('input[name="bootstrap"]').getAttribute('type'), 'password');
  await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890x'); await page.fill('input[name="confirm"]', 'mismatch-value'); await page.fill('input[name="bootstrap"]', 'temporary-bootstrap');
  await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => document.querySelector('.auth-error')?.textContent.includes('不一致'));
  await page.fill('input[name="password"]', '1234567890x'); await page.fill('input[name="confirm"]', '1234567890x'); await page.fill('input[name="bootstrap"]', 'temporary-bootstrap');
  await page.click('#sessionForm button[type="submit"]'); await page.waitForSelector('.auth-recovery');
  assert.equal(mock.setupAuthorization, 'Bearer temporary-bootstrap');
  assert.equal(await page.locator('.auth-recovery').textContent(), 'RECOVERY-CODE-ONLY-ONCE');
  assert.equal(await page.locator('#sessionForm input[type="password"]').count(), 0);
  passed('setup form retries after validation failure; bootstrap/password are transient and recovery code is one-screen only');

  mock.loginFailures = 1;
  await page.click('#sessionForm button'); await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', 'wrong-password'); await page.click('#sessionForm button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('.auth-error')?.textContent.includes('登录失败'));
  await page.fill('input[name="password"]', '1234567890x'); await page.click('#sessionForm button[type="submit"]');
  await page.waitForFunction(() => window.YanlanGate6.state.authenticated && document.getElementById('syncPill')?.textContent.includes('同步'));
  await page.waitForFunction(() => localStorage.getItem('yl.preferencesMigrated.v2') === '1' && localStorage.getItem('yl.theme') === null);
  const migrationPut = mock.preferencePuts.find((value) => value.data?.appearance?.theme === 'sky');
  assert.equal(migrationPut.data.appearance.theme, 'sky'); assert.equal(migrationPut.data.appearance.font, 'wenkai');
  assert.equal(await page.evaluate(() => localStorage.getItem('yl.theme')), null);
  assert.equal(await page.locator('#deviceList .device-row').count(), 2);
  passed('login retries on the same form, then loads devices/sync and migrates preferences');

  mock.recoverFailures = 1; await page.evaluate(() => YanlanGate6.showAuthMode('recover'));
  await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="recovery"]', 'wrong-code'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('.auth-error')?.textContent.includes('恢复码错误'));
  await page.fill('input[name="recovery"]', 'RECOVERY-CODE-ONLY-ONCE'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]');
  await page.waitForFunction(() => YanlanGate6.state.authenticated);
  passed('recover retries after 401 on the same form and succeeds without persisting recovery input');

  await page.evaluate(() => YanlanGate6.stopSync()); await page.waitForFunction(() => YanlanGate6.state.syncPromise === null); mock.syncReset = true; const beforeBootstrap = mock.syncBootstrapCalls;
  await page.evaluate(async () => { YanlanGate6.state.syncCursor = '2026-08-24T00:00:01Z'; await YanlanGate6.pullSync(false); });
  assert.ok(mock.syncBootstrapCalls > beforeBootstrap);
  const frames = await page.evaluate(() => { const out = []; const rest = YanlanGate6.parseSseChunk('event: sync.updated\ndata: {"wall":"w2"}\n\n', (event, data) => out.push([event, data.wall])); return { out, rest }; });
  assert.deepEqual(frames, { out: [['sync.updated', 'w2']], rest: '' });
  passed('sync changes cursor, expired reset full bootstrap and SSE parsing');

  await page.evaluate(() => openScreen('scr-settings'));
  await page.click('[data-provider-v2="deepseek"] .accordion-head'); await page.fill('[data-provider-v2="deepseek"] .provider-key', 'secret-key'); await page.click('[data-provider-v2="deepseek"] .provider-add');
  await page.waitForFunction(() => document.querySelector('[data-provider-v2="deepseek"] .model-option-name')?.textContent === 'DeepSeek Chat');
  assert.equal(mock.modelRefreshCalls, 1); assert.equal(await page.inputValue('[data-provider-v2="deepseek"] .provider-key'), '');
  assert.match(await page.locator('[data-provider-v2="deepseek"] .model-option-meta').first().textContent(), /64,000 ctx.*工具.*流式/);
  passed('DeepSeek key is write-only; save invokes real models:refresh and renders backend capabilities');

  assert.equal(mock.connections[0].status, 'untested'); await page.evaluate(() => bootstrapBackend(true));
  // Keep the fixture unavailable until the failed wizard is closed; background sync must not consume a one-request fault.
  mock.connectionLoadFailures = Infinity; await page.evaluate(() => document.querySelector('[data-create-agent]').click());
  await page.waitForFunction(() => document.querySelector('#g75Form .g75-error')?.textContent.includes('加载失败'));
  await page.fill('#g75Form [name=name]', '陈旧选项不得提交'); await page.click('#g75Form [type=submit]');
  assert.equal(mock.agentCreateCalls, 0); await page.click('#gate75AgentScreen [data-close]'); mock.connectionLoadFailures=0;
  passed('assistant wizard clears stale options and refuses submit after backend capability loading failure');
  mock.connections.push({ id: 'pc-dirty', provider: 'openrouter', name: '历史非法地址', status: 'ok', enabled: true, base_url: null, endpoint_valid: false });
  await page.waitForSelector('[data-create-agent]', { state: 'attached' }); await page.evaluate(() => document.querySelector('[data-create-agent]').click()); await page.waitForSelector('#gate75AgentScreen.open');
  await page.waitForFunction(() => document.querySelector('#g75Form [name=runtime]')?.value === 'provider:pc1' && document.querySelector('#g75Form [name=model]')?.value === 'deepseek-chat');
  assert.equal(await page.inputValue('#g75Form [name=runtime]'), 'provider:pc1');
  assert.equal(await page.inputValue('#g75Form [name=model]'), 'deepseek-chat');
  assert.equal(await page.locator('#g75Form [name=runtime] option[value="provider:pc-dirty"]').count(), 0);
  passed('fresh model discovery makes a newly saved untested provider available to the assistant wizard');
  passed('historical invalid Provider endpoints are not selectable in the assistant wizard');
  await page.fill('#g75Form [name=name]', '小岚');
  assert.match(await page.inputValue('#g75Form [name=slug]'), /^[a-z0-9-]+$/);
  await page.fill('#g75Form [name=tagline]', '温柔的测试助手');
  await page.fill('#g75Form [name=about]', '用于空账号首轮验证');
  await page.fill('#g75Form [name=system_prompt]', '只做安全回复');
  assert.equal(await page.locator('#g75Form [name=memory]').inputValue(),'off');
  mock.runtimePutFailures = 1;
  await page.evaluate(() => { const button = document.querySelector('#g75Form [type=submit]'); button.click(); button.click(); });
  await waitFor(() => mock.agentCreateCalls === 1, 'agent create');
  await page.waitForFunction(() => document.querySelector('#g75Form .g75-error')?.textContent.includes('Runtime 保存失败'));
  assert.equal(mock.conversations.length, 0); assert.equal(mock.agents[0].configuration_state, 'pending');
  await page.click('#gate75AgentScreen [data-close]'); await page.evaluate(() => bootstrapBackend(true));
  await page.waitForFunction(() => document.querySelector('.chat-item.pending')?.textContent.includes('待配置'));
  await page.evaluate(() => document.querySelector('.chat-item.pending').click()); await page.waitForFunction(() => document.querySelector('#gate75AgentScreen.open #g75Title')?.textContent.includes('继续配置'));
  await page.click('#g75Form [type=submit]');
  await page.waitForFunction(() => window.curConversation?.id?.startsWith('first-') && document.getElementById('scr-chat').classList.contains('open'), null, { timeout: 5000 });
  assert.equal(mock.agentCreateCalls, 1); assert.equal(new Set(mock.agentCreateKeys).size, 1);
  assert.deepEqual(mock.runtimePuts.at(-1).body, { runtime_type: 'deepseek', model: 'deepseek-chat', params: { memory_recall: { mode: 'off' } }, capabilities: { tools: true }, provider_connection_id: mock.connections[0].id });
  assert.equal(mock.configurationCompletes, 1); assert.equal(mock.agents[0].configuration_state, 'ready');
  await page.fill('#msgInput', '第一条消息'); mock.failFirstMessage = false; await page.evaluate(() => document.getElementById('sendBtn').dispatchEvent(new MouseEvent('click', { bubbles: true }))); await waitFor(() => mock.firstMessageCalls === 1, 'first assistant message');
  mock.failFirstMessage = true;
  passed('DeepSeek API assistant keeps built-in avatar tools enabled without an optional MCP');
  passed('mid-wizard failure survives reload, pending resumes without duplicate agent/session, then ready enters chat');

  mock.conversations.splice(0);
  const agentUpdatesBeforeEdit = mock.agentUpdateCalls;
  const openScreensBeforeEdit = await page.evaluate(() => [...document.querySelectorAll('.slide-screen.open')].map((node) => node.id));
  await page.evaluate(() => { openScreen('scr-contacts'); void YanlanGate75.openEdit(AGENTS[0].id); });
  await page.waitForSelector('#gate75AgentScreen.open');
  await page.waitForFunction(() => document.querySelector('#g75Title')?.textContent === '编辑助手');
  assert.equal(await page.locator('#g75Title').textContent(), '编辑助手');
  assert.equal(await page.locator('#g75Form [type=submit]').textContent(), '保存');
  await page.fill('#g75Form [name=name]', '小岚（已编辑）'); await page.click('#g75Form [type=submit]');
  await waitFor(() => mock.agentUpdateCalls === agentUpdatesBeforeEdit + 1, 'agent edit');
  await page.waitForSelector('#gate75AgentScreen', { state: 'hidden' });
  assert.equal(mock.conversations.length, 0);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.slide-screen.open')].map((node) => node.id)), openScreensBeforeEdit);
  passed('editing a ready assistant with zero conversations saves in place and creates no conversation');

  await page.evaluate(() => YanlanGate75.openEdit('a1'));
  await page.waitForFunction(() => document.querySelector('#g75Title')?.textContent === '编辑助手');
  await page.selectOption('#g75Form [name=runtime]', 'external:cc1');
  await page.waitForFunction(() => document.querySelector('#g75Form [name=model]')?.value === 'claude-sonnet-4-5-20250929');
  await page.uncheck('#g75Form [name=mcp][value="mcp-ro"]');
  await page.click('#g75Form [type=submit]');
  await page.waitForSelector('#gate75AgentScreen', { state: 'hidden' });
  assert.deepEqual(mock.runtimePuts.at(-1).body, { runtime_type: 'external', model: 'claude-sonnet-4-5-20250929', params: { memory_recall: { mode: 'off' }, adapter: 'claude-code' }, capabilities: { tools: true }, external_runtime_config_id: 'cc1' });
  assert.equal(mock.conversations.length, 0);
  passed('tools-capable Claude runtime keeps built-in avatar tools enabled without an optional MCP');

  await page.evaluate(() => openScreen('scr-settings')); await page.waitForSelector('[data-g75-gallery] .g75-avatar');
  await page.click('[data-g75-gallery] .g75-avatar'); await page.click('[data-g75-save]');
  await page.waitForFunction(() => document.querySelector('.av-tb img')?.src.startsWith('blob:'));
  assert.equal(mock.avatarId, 'avatar1');
  const avatarLayout = await page.evaluate(() => ['[data-g75-preview]', '.panel-av'].map((selector) => {
    const container = document.querySelector(selector);
    const image = container?.querySelector('img');
    const containerRect = container?.getBoundingClientRect();
    const imageRect = image?.getBoundingClientRect();
    return {
      selector,
      hasImage: Boolean(image),
      overflow: container ? getComputedStyle(container).overflow : null,
      objectFit: image ? getComputedStyle(image).objectFit : null,
      dimensions: containerRect && imageRect ? [containerRect.width, containerRect.height, imageRect.width, imageRect.height] : null,
      contained: Boolean(containerRect && imageRect && imageRect.width <= containerRect.width && imageRect.height <= containerRect.height),
    };
  }));
  assert.deepEqual(avatarLayout, [
    { selector: '[data-g75-preview]', hasImage: true, overflow: 'hidden', objectFit: 'cover', dimensions: [64, 64, 64, 64], contained: true },
    { selector: '.panel-av', hasImage: true, overflow: 'hidden', objectFit: 'cover', dimensions: [60, 60, 60, 60], contained: true },
  ]);
  assert.equal(await page.evaluate(() => Object.values({ ...localStorage }).some((value) => String(value).startsWith('blob:'))), false);
  const avatarRevoked = await page.evaluate(() => { let count = 0; const original = URL.revokeObjectURL; URL.revokeObjectURL = (...args) => { count += 1; return original.apply(URL, args); }; YanlanGate75.clearPrivateState(); URL.revokeObjectURL = original; return count; });
  assert.ok(avatarRevoked >= 1); assert.equal(await page.locator('.av-tb img').count(), 0);
  passed('user avatar stays clipped to its UI containers and uses revocable authenticated Blob URLs without local persistence');

  await page.evaluate(() => YanlanToolApprovals.show({ approval_id: 'approve1' }));
  await page.waitForSelector('.tool-approval-card');
  await page.waitForFunction(() => document.querySelector('.tool-approval-target img')?.src.startsWith('blob:'));
  assert.match(await page.locator('.tool-approval-card').textContent(), /允许一次头像修改.*小岚（已编辑）.*me\.png/s);
  assert.equal(await page.locator('.tool-approval-allow').textContent(), '允许一次');
  assert.equal(await page.locator('.tool-approval-card').getByText('永久允许').count(), 0);
  await page.click('.tool-approval-allow');
  await page.waitForFunction(() => YanlanToolApprovals.size() === 0);
  assert.deepEqual(mock.approvalDecisions, [{ decision: 'allow_once' }]);
  assert.equal(await page.evaluate(() => Object.values({ ...localStorage }).some((value) => String(value).startsWith('blob:'))), false);
  mock.approvalStatus = 'pending'; mock.approvalExpiresAt = Date.now() + 500;
  await page.evaluate(() => YanlanToolApprovals.show({ approval_id: 'approve1' }));
  await page.waitForSelector('.tool-approval-card');
  await page.waitForFunction(() => YanlanToolApprovals.size() === 0);
  assert.match(await page.locator('#toast').textContent(), /确认已过期/);
  passed('one-shot avatar approval card shows safe target metadata, uses a revocable Blob URL, and submits no replaceable fields');

  await page.click('[data-provider-v2="deepseek"] .provider-refresh');
  await page.waitForFunction(() => document.querySelectorAll('[data-provider-v2="deepseek"] .provider-modality-filter option').length === 3);
  assert.deepEqual(await page.locator('[data-provider-v2="deepseek"] .provider-modality-filter option').allTextContents(), ['全部输入模态', 'image', 'text']);
  await page.selectOption('[data-provider-v2="deepseek"] .provider-modality-filter', 'image');
  assert.deepEqual(await page.locator('[data-provider-v2="deepseek"] .model-option-name').allTextContents(), ['DeepSeek Vision']);
  await page.selectOption('[data-provider-v2="deepseek"] .provider-modality-filter', '');
  passed('model modality filters are generated from backend input_modalities and actually filter the catalog');

  mock.modelRefreshError = 429; await page.click('[data-provider-v2="deepseek"] .provider-refresh'); await page.waitForFunction(() => document.querySelector('[data-provider-v2="deepseek"] .provider-status')?.textContent.includes('429')); mock.modelRefreshError = 0;
  assert.match(await page.locator('[data-provider-v2="deepseek"] .provider-status').textContent(), /429/);
  passed('Provider refresh surfaces stale/error-class details including 429');

  mock.preferenceConflict = true;
  await page.evaluate(async () => { YanlanGate6.queuePreferencePatch({ appearance: { theme: 'mint' } }); await YanlanGate6.savePreferences(); });
  assert.equal(await page.evaluate(() => YanlanGate6.state.conflict && YanlanGate6.state.preferencePatch.appearance.theme), 'mint');
  await page.evaluate(() => YanlanGate6.savePreferences()); await page.waitForFunction(() => Object.keys(YanlanGate6.state.preferencePatch).length === 0);
  passed('preferences If-Match conflict keeps local value and explicit retry converges');

  await page.evaluate(() => { closeScreen('scr-settings'); openScreen('scr-chat'); window.curConversation = { id: 'c1' }; window.activeGeneration = null; });
  await page.setInputFiles('#attachmentInput', { name: 'tiny.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64') });
  await page.waitForFunction(() => YanlanGate6.state.uploads[0]?.status === 'ready');
  await page.fill('#msgInput', '带图消息'); await page.click('#sendBtn'); await page.waitForFunction(() => document.getElementById('msgInput').value === '带图消息');
  assert.equal(mock.uploadCalls, 1); assert.equal(await page.locator('#attachmentTray .upload-chip').count(), 1);
  await page.click('#sendBtn'); await page.waitForFunction(() => YanlanGate6.state.uploads.length === 0);
  assert.equal(mock.uploadCalls, 1); assert.equal(mock.messageCalls, 2); assert.equal(mock.messageKeys[0], mock.messageKeys[1]);
  assert.ok(await page.locator('.message-attachment img').count());
  passed('attachment upload progress state, failed-send retention and idempotent retry without duplicate upload/message');

  const revoked = await page.evaluate(async () => { let count = 0; const original = URL.revokeObjectURL; URL.revokeObjectURL = (...args) => { count += 1; return original.apply(URL, args); }; disposeMessageElements(); await new Promise((resolve) => setTimeout(resolve, 0)); URL.revokeObjectURL = original; return count; });
  assert.ok(revoked >= 1);
  passed('authenticated attachment blob URLs are revoked when message elements are disposed');

  await page.evaluate(() => renderMessages([{ id: 'history1', role: 'assistant', content: '历史附件', created_at: new Date().toISOString(), attachments: [{ id: 'pdf1', original_name: 'manual.pdf', mime_type: 'application/pdf', size_bytes: 2000, kind: 'pdf' }, { id: 'audio1', original_name: 'voice.mp3', mime_type: 'audio/mpeg', size_bytes: 4000, kind: 'audio' }] }]));
  await page.waitForFunction(() => document.querySelector('.message-attachment')?.parentElement?.textContent.includes('7 页') && document.querySelector('.message-attachment audio')?.src.startsWith('blob:'));
  assert.equal(await page.locator('.message-attachment').count(), 2);
  passed('history restores PDF page metadata and authenticated playable audio blobs');

  const page2 = await context.newPage(); page2.on('pageerror', (error) => errors.push(`page2: ${error.message}`));
  await page2.goto(`${origin}/app/`, { waitUntil: 'load' });
  await page2.evaluate(async () => { document.getElementById('lockScreen').classList.add('hidden'); await YanlanGate6.ensureBackendSession(); openScreen('scr-chat'); window.curConversation = { id: 'c1' }; window.activeGeneration = null; YanlanGate6.state.sendAttempt = null; YanlanGate6.state.uploads = []; });
  await page.evaluate(() => { openScreen('scr-chat'); window.curConversation = { id: 'c1' }; window.activeGeneration = null; YanlanGate6.state.sendAttempt = null; YanlanGate6.state.uploads = []; document.getElementById('msgInput').value = ''; });
  mock.messageCalls = 0; mock.messageKeys = []; mock.generationCalls = 0; mock.streamCalls = 0; mock.failFirstMessage = false; mock.holdGenerationStreams = true; mock.generationStreamEvent = 'generation.completed';
  await Promise.all([page.fill('#msgInput', '双窗口只发一次'), page2.fill('#msgInput', '双窗口只发一次')]);
  await Promise.all([page.evaluate(() => document.getElementById('sendBtn').dispatchEvent(new MouseEvent('click', { bubbles: true }))), page2.evaluate(() => document.getElementById('sendBtn').dispatchEvent(new MouseEvent('click', { bubbles: true })))]);
  await waitFor(() => mock.messageCalls === 1 && mock.generationCalls === 1 && mock.streamCalls === 2, 'two-window generation start');
  assert.equal(await page.evaluate(() => activeGeneration), 'g1'); assert.equal(await page2.evaluate(() => activeGeneration), 'g1');
  assert.equal(await page.locator('#sendBtn').isDisabled(), false); assert.equal(await page2.locator('#sendBtn').isDisabled(), false);
  assert.equal(await page.locator('#sendBtn').getAttribute('aria-label'), '停止生成');assert.equal(await page.locator('#abortBtn').count(),0);
  mock.streamResolvers.splice(0).forEach((resolveStream) => resolveStream());
  await Promise.all([page.waitForFunction(() => activeGeneration === null), page2.waitForFunction(() => activeGeneration === null)]);

  mock.holdGenerationStreams = true; mock.generationStreamEvent = 'generation.aborted';
  await page.fill('#msgInput', '中止后应解锁'); await page.click('#sendBtn');
  await waitFor(() => mock.generationCalls === 2 && mock.streamCalls === 4, 'aborted generation followers');
  assert.equal(await page2.evaluate(() => activeGeneration), 'g2');
  const actionBox=await page.locator('#sendBtn').boundingBox();
  mock.abortFailures=1;await page.click('#sendBtn');
  await waitFor(()=>mock.abortCalls===1,'abort failure submitted');await page.waitForFunction(()=>document.getElementById('sendBtn').dataset.state==='generating');
  mock.holdAbort=true;await page.click('#sendBtn');await waitFor(()=>mock.abortCalls===2,'abort retry submitted');
  assert.equal(await page.locator('#sendBtn').getAttribute('data-state'),'stopping');assert.equal(await page.locator('#sendBtn').isDisabled(),true);
  assert.deepEqual(await page.locator('#sendBtn').boundingBox(),actionBox);
  await page.evaluate(()=>document.getElementById('sendBtn').dispatchEvent(new MouseEvent('click',{bubbles:true})));
  assert.equal(mock.abortCalls,2);mock.abortResolvers.splice(0).forEach(resolveAbort=>resolveAbort());mock.holdAbort=false;
  await Promise.all([page.waitForFunction(() => activeGeneration === null), page2.waitForFunction(() => activeGeneration === null)]);
  mock.holdGenerationStreams = false; mock.generationStreamEvent = 'generation.completed';
  await page2.fill('#msgInput', '中止后再次发送'); await page2.click('#sendBtn');
  await waitFor(() => mock.messageCalls === 3 && mock.generationCalls === 3 && mock.streamCalls === 6, 'send unlocked after abort');
  await Promise.all([page.waitForFunction(() => activeGeneration === null), page2.waitForFunction(() => activeGeneration === null)]);
  assert.equal(mock.streamCalls, 6);
  passed('two real pages coordinate one message/generation, follow one SSE each, share terminal state and unlock after abort');
  await page2.close();
  const previousCalls=mock.messageCalls;mock.holdMessage=true;mock.generationStreamEvent='generation.error';
  await page.fill('#msgInput','检查发送中与错误恢复');await page.click('#sendBtn');
  await waitFor(()=>mock.messageCalls===previousCalls+1,'pending message');
  assert.equal(await page.locator('#sendBtn').getAttribute('data-state'),'sending');assert.equal(await page.locator('#sendBtn').isDisabled(),true);
  await page.evaluate(()=>{document.getElementById('sendBtn').dispatchEvent(new MouseEvent('click',{bubbles:true}));document.getElementById('msgInput').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
  assert.equal(mock.messageCalls,previousCalls+1);mock.holdMessage=false;mock.messageResolvers.splice(0).forEach(resolveMessage=>resolveMessage());
  await page.waitForFunction(()=>document.getElementById('sendBtn').dataset.state==='idle');assert.equal(await page.locator('#sendBtn').getAttribute('aria-label'),'发送消息');
  passed('fixed composer action handles sending, stop failure/retry, duplicate stop, terminal abort/error and restores send without moving');
  mock.holdGenerationStreams=true;mock.generationStreamEvent='generation.completed';
  await page.evaluate(()=>{window.curConversation={id:'c1'};window.__oldChatStream=YanlanGate6.followGeneration('c1','g777');});
  await waitFor(()=>mock.streamResolvers.length===1,'old conversation stream');
  await page.evaluate(()=>{window.curConversation={id:'c2'};window.activeGeneration='g888';showGenerationUi(true);});
  mock.streamResolvers.splice(0).forEach(resolveStream=>resolveStream());await page.evaluate(()=>window.__oldChatStream);
  assert.equal(await page.evaluate(()=>activeGeneration),'g888');assert.equal(await page.locator('#sendBtn').getAttribute('data-state'),'generating');
  await page.evaluate(()=>{window.curConversation={id:'c1'};window.activeGeneration=null;showGenerationUi(false);});mock.holdGenerationStreams=false;
  passed('an old conversation stream completing cannot reset the active conversation stop button');


  await page.evaluate(()=>renderMessages([
    {id:'public-thought',role:'assistant',content:'正文仍然显示',reasoning:'已有公开摘要',created_at:new Date().toISOString()},
    {id:'no-thought',role:'assistant',content:'没有公开思考的回复',created_at:new Date().toISOString()},
    {id:'user-thought',role:'user',content:'用户消息',reasoning:'不应显示为助手思考',created_at:new Date().toISOString()},
  ]));
  assert.equal(await page.locator('.v03-thinking').count(),1);assert.equal(await page.locator('.v03-thinking').textContent(),'它在想…');
  const thought=page.locator('.v03-reasoning');assert.equal(await thought.getAttribute('data-open'),'false');
  assert.equal(await thought.evaluate(el=>el.getBoundingClientRect().height),0);
  await page.locator('.v03-thinking').click();await page.waitForFunction(()=>document.querySelector('.v03-reasoning').getBoundingClientRect().height>0);
  await page.evaluate(()=>handleGenerationEvent('reasoning.delta',{message_id:'public-thought',delta:'，流式更新 <img src=x onerror=alert(1)>'}));
  assert.equal(await page.locator('.v03-reasoning pre').textContent(),'已有公开摘要，流式更新 <img src=x onerror=alert(1)>');assert.equal(await thought.locator('img').count(),0);
  assert.equal(await page.locator('.v03-thinking').getAttribute('aria-expanded'),'true');await page.locator('.v03-thinking').click();
  await page.waitForFunction(()=>document.querySelector('.v03-reasoning').getBoundingClientRect().height<1);
  await page.emulateMedia({reducedMotion:'reduce'});assert.equal(await thought.evaluate(el=>getComputedStyle(el).transitionDuration),'0s');
  await page.emulateMedia({reducedMotion:'no-preference'});
  passed('public reasoning is beside the assistant avatar, initially collapsed, safely streams while expanded and collapses with reduced-motion support');

  await page.evaluate(async()=>{await openChat({id:'a1',configuration_state:'ready',name:'聊天布局检查',emoji:'✧'},{id:'c1'});document.getElementById('sparkPet').classList.add('visible');window.__chatSparkPlays=0;const original=sparkPlayer.play.bind(sparkPlayer);sparkPlayer.play=(...args)=>{window.__chatSparkPlays++;return original(...args);};});
  assert.equal(await page.locator('#sparkPet').count(),1);assert.equal(await page.locator('#chatSparkDock #sparkPet').count(),1);
  await page.locator('#sparkPet').click();await page.locator('#sparkPet').press('Enter');assert.equal(await page.evaluate(()=>window.__chatSparkPlays),2);
  for(const size of [{width:320,height:568},{width:390,height:844},{width:1280,height:900}]){
    await page.setViewportSize(size);const rects=await page.evaluate(()=>{const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};return {spark:rect(document.getElementById('sparkPet')),header:rect(document.querySelector('.chat-topbar')),input:rect(document.querySelector('.composer')),back:rect(document.querySelector('.chat-topbar .ib')),name:rect(document.getElementById('chatName'))};});
    assert.ok(rects.spark.x>=rects.name.x+rects.name.width-1);assert.ok(rects.spark.y+rects.spark.height<=rects.header.y+rects.header.height+1);assert.ok(rects.spark.y+rects.spark.height<rects.input.y);assert.ok(rects.spark.x>=rects.back.x+rects.back.width);
  }
  assert.equal(await page.locator('.v03-motion').count(),0);await page.evaluate(()=>closeScreen('scr-chat'));assert.equal(await page.locator('#chatSparkDock #sparkPet').count(),0);await page.setViewportSize({width:1280,height:900});
  passed('one existing Spark docks in chat, responds to pointer/keyboard and avoids text/composer controls at 320/390/1280 widths; motion button removed');


  await page.evaluate(() => YanlanGate6.state.syncAbort?.abort());
  await page.waitForFunction(() => navigator.serviceWorker?.ready);
  const manifest = await page.evaluate(async () => (await fetch('/app/manifest.webmanifest')).json());
  assert.equal(manifest.scope, '/app/'); assert.equal(manifest.display, 'standalone'); assert.deepEqual(manifest.icons.map((icon) => icon.sizes), ['192x192', '512x512']);
  const cacheBoundary = await page.evaluate(async () => { await fetch('/api/v1/auth/status'); const keys = await caches.keys(); const urls = (await Promise.all(keys.map(async (key) => (await caches.open(key)).keys()))).flat().map((request) => request.url); return { keys, urls }; });
  assert.ok(cacheBoundary.keys.some((key) => key.startsWith('yanlan-app-shell-'))); assert.ok(cacheBoundary.urls.every((url) => !url.includes('/api/')));
  passed('manifest completeness and Service Worker app-shell cache excludes all API responses');

  const swPage = await context.newPage(); swPage.on('pageerror', (error) => errors.push(`swPage: ${error.message}`));
  await swPage.goto(`${origin}/app/`); await swPage.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const fallbackResponse = await swPage.goto(`${origin}/app/navigation-503`, { waitUntil: 'domcontentloaded' });
  assert.equal(fallbackResponse.status(), 200); assert.equal(await swPage.title(), '檐岚 · 星空');
  await swPage.close();
  passed('Service Worker treats app navigation HTTP 5xx as network failure and returns cached shell');

  const updateMessages = await page.evaluate(() => { const sent = []; YanlanGate6.showWaitingWorker({ postMessage: (value) => sent.push(value) }); document.getElementById('msgInput').value = '未发送草稿'; document.getElementById('updatePwaBtn').click(); const deferred = sent.length === 0; document.getElementById('msgInput').value = ''; document.getElementById('updatePwaBtn').click(); return { deferred, sent }; });
  assert.deepEqual(updateMessages, { deferred: true, sent: [{ type: 'SKIP_WAITING' }] });
  passed('waiting worker never forces reload while draft/stream state is active');

  await page.evaluate(() => openScreen('scr-settings')); mock.logoutStatus = 503;
  await page.click('#logoutBtn'); await page.waitForFunction(() => document.getElementById('preferenceStatus')?.textContent.includes('退出失败'));
  assert.equal(await page.evaluate(() => YanlanGate6.state.authenticated), true); assert.equal(await page.locator('#sessionScreen').evaluate((element) => element.classList.contains('visible')), false);
  passed('failed logout remains authenticated, reports failure and can be retried');

  await page.evaluate(() => {
    window.__logoutAborts = 0; window.__logoutRevokes = []; window.__originalRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => { window.__logoutRevokes.push(url); return window.__originalRevoke.call(URL, url); };
    YanlanGate6.state.attachmentBlobs.set('private', 'blob:private-attachment');
    YanlanGate6.state.uploads = [{ file: new File(['secret'], 'private.txt'), status: 'uploading', xhr: { abort: () => { window.__logoutAborts += 1; } } }];
    YanlanGate6.state.sendAttempt = { content: 'private', file: new File(['secret'], 'attempt.txt') };
    document.getElementById('msgList').innerHTML = '<article><img src="blob:private-attachment"></article>';
    localStorage.setItem('yl.draft.c1', '允许保留的本地草稿');
  });
  mock.logoutStatus = 200; await page.click('#logoutBtn'); await page.waitForFunction(() => document.getElementById('sessionScreen').classList.contains('visible'));
  const logoutCleanup = await page.evaluate(() => { const result = { authenticated: YanlanGate6.state.authenticated, uploads: YanlanGate6.state.uploads.length, blobs: YanlanGate6.state.attachmentBlobs.size, sendAttempt: YanlanGate6.state.sendAttempt, messageNodes: document.getElementById('msgList').childElementCount, aborts: window.__logoutAborts, revokes: window.__logoutRevokes, draft: localStorage.getItem('yl.draft.c1') }; URL.revokeObjectURL = window.__originalRevoke; return result; });
  assert.deepEqual({ ...logoutCleanup, revokes: undefined }, { authenticated: false, uploads: 0, blobs: 0, sendAttempt: null, messageNodes: 0, aborts: 1, revokes: undefined, draft: '允许保留的本地草稿' });
  assert.ok(logoutCleanup.revokes.includes('blob:private-attachment')); assert.ok(logoutCleanup.revokes.length >= 1);
  passed('successful logout aborts uploads, revokes attachment blobs and clears private memory/DOM while retaining local draft contract');

  await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);

  mock.syncEventStatus = 401; mock.refreshCalls = 0; mock.refreshStatus = 401;
  await page.evaluate(() => {
    YanlanGate6.stopSync(); YanlanGate6.state.refreshAttempted = false;
    window.__syncInvalidUpload = { file: new File(['private'], 'sync-private.txt'), xhr: { abort() {} } };
    YanlanGate6.state.uploads = [window.__syncInvalidUpload]; YanlanGate6.state.attachmentBlobs.set('sync-private', 'blob:sync-private');
    document.getElementById('msgList').innerHTML = '<article>sync private message</article>'; YanlanGate6.startSync();
  });
  await page.waitForFunction(() => !YanlanGate6.state.authenticated && document.getElementById('sessionScreen').classList.contains('visible'));
  assert.equal(mock.refreshCalls, 1);
  assert.deepEqual(await page.evaluate(() => ({ syncStopped: YanlanGate6.state.syncAbort === null, uploads: YanlanGate6.state.uploads.length, fileCleared: window.__syncInvalidUpload.file === null, blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { syncStopped: true, uploads: 0, fileCleared: true, blobs: 0, messages: 0 });
  passed('sync SSE 401 uses one refresh then the shared terminal-auth cleanup without looping');

  mock.syncEventStatus = 200; await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);
  mock.uploadStatus = 401; mock.holdUpload = true; mock.refreshCalls = 0; mock.refreshStatus = 401;
  await page.setInputFiles('#attachmentInput', { name: 'expired.png', mimeType: 'image/png', buffer: Buffer.from('private-upload') });
  await page.waitForFunction(() => YanlanGate6.state.uploads.length === 1);
  await page.evaluate(() => { YanlanGate6.state.refreshAttempted = false; window.__xhrInvalidUpload = YanlanGate6.state.uploads[0]; YanlanGate6.state.attachmentBlobs.set('xhr-private', 'blob:xhr-private'); document.getElementById('msgList').innerHTML = '<article>xhr private message</article>'; });
  await waitFor(() => mock.uploadResolvers.length === 1, 'held attachment 401');
  mock.uploadResolvers.splice(0).forEach((resolveUpload) => resolveUpload());
  await page.waitForFunction(() => !YanlanGate6.state.authenticated && document.getElementById('sessionScreen').classList.contains('visible'));
  assert.equal(mock.refreshCalls, 1);
  assert.deepEqual(await page.evaluate(() => ({ uploads: YanlanGate6.state.uploads.length, fileCleared: window.__xhrInvalidUpload.file === null, xhrCleared: window.__xhrInvalidUpload.xhr === null, blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { uploads: 0, fileCleared: true, xhrCleared: true, blobs: 0, messages: 0 });
  passed('attachment XHR 401 uses one refresh and cannot restore the cleared upload after terminal auth');

  mock.uploadStatus = 201; mock.holdUpload = false; await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);
  mock.attachmentByteStatus.thumbnail = 401; mock.attachmentByteCalls = { thumbnail: 0, content: 0 }; mock.refreshCalls = 0; mock.refreshStatus = 401;
  await page.evaluate(() => { YanlanGate6.stopSync(); YanlanGate6.state.refreshAttempted = false; YanlanGate6.state.attachmentBlobs.set('raw-private', 'blob:raw-private'); renderMessages([{ id: 'raw401', role: 'assistant', content: 'private bytes', created_at: new Date().toISOString(), attachments: [{ id: 'att1', original_name: 'private.png', mime_type: 'image/png', size_bytes: 8, kind: 'image' }] }]); });
  await page.waitForFunction(() => !YanlanGate6.state.authenticated && document.getElementById('sessionScreen').classList.contains('visible'));
  assert.equal(mock.refreshCalls, 1); assert.deepEqual(mock.attachmentByteCalls, { thumbnail: 1, content: 0 });
  assert.deepEqual(await page.evaluate(() => ({ blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { blobs: 0, messages: 0 });
  passed('authenticated attachment bytes retry 401 once, never fall through to content and share terminal cleanup');

  mock.attachmentByteStatus.thumbnail = 404; await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);

  // Finish the login bootstrap before starting a distinct SSE retry scenario.
  await page.waitForFunction(()=>YanlanGate6.state.syncAbort!==null);
  await page.evaluate(() => YanlanGate6.stopSync()); await page.waitForTimeout(50);
  mock.syncEventStatus = 401; mock.syncEventCalls = 0; mock.refreshCalls = 0; mock.refreshStatus = 200;
  await page.evaluate(() => { YanlanGate6.state.refreshAttempted = false; YanlanGate6.state.attachmentBlobs.set('sync-retry-private', 'blob:sync-retry-private'); document.getElementById('msgList').innerHTML = '<article>sync retry private</article>'; YanlanGate6.startSync(); });
  await page.waitForFunction(() => !YanlanGate6.state.authenticated && document.getElementById('sessionScreen').classList.contains('visible'));
  assert.equal(mock.refreshCalls, 1); assert.equal(mock.syncEventCalls, 2);
  assert.deepEqual(await page.evaluate(() => ({ syncStopped: YanlanGate6.state.syncAbort === null, blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { syncStopped: true, blobs: 0, messages: 0 });
  passed('sync SSE refresh succeeds once but second 401 invalidates with two finite connection attempts');

  mock.syncEventStatus = 200; await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);
  mock.uploadStatus = 401; mock.holdUpload = true; mock.uploadCalls = 0; mock.refreshCalls = 0; mock.refreshStatus = 200;
  await page.setInputFiles('#attachmentInput', { name: 'retry401.png', mimeType: 'image/png', buffer: Buffer.from('private-retry-upload') });
  await waitFor(() => mock.uploadResolvers.length === 1, 'first held upload 401');
  await page.evaluate(() => { window.__xhrRetryUpload = YanlanGate6.state.uploads[0]; YanlanGate6.state.attachmentBlobs.set('xhr-retry-private', 'blob:xhr-retry-private'); document.getElementById('msgList').innerHTML = '<article>xhr retry private</article>'; YanlanGate6.state.refreshAttempted = false; });
  mock.uploadResolvers.shift()(); await waitFor(() => mock.uploadCalls === 2 && mock.uploadResolvers.length === 1, 'second held upload 401'); mock.uploadResolvers.shift()();
  await page.waitForFunction(() => !YanlanGate6.state.authenticated && document.getElementById('sessionScreen').classList.contains('visible'));
  assert.equal(mock.refreshCalls, 1); assert.equal(mock.uploadCalls, 2);
  assert.deepEqual(await page.evaluate(() => ({ uploads: YanlanGate6.state.uploads.length, fileCleared: window.__xhrRetryUpload.file === null, xhrCleared: window.__xhrRetryUpload.xhr === null, blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { uploads: 0, fileCleared: true, xhrCleared: true, blobs: 0, messages: 0 });
  passed('attachment refresh succeeds once but second XHR 401 invalidates without reviving upload/file');

  mock.uploadStatus = 201; mock.holdUpload = false; await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);
  mock.force401Calls = 0; mock.refreshCalls = 0; mock.refreshStatus = 200;
  await page.evaluate(() => { YanlanGate6.stopSync(); YanlanGate6.state.refreshAttempted = false; YanlanGate6.state.attachmentBlobs.set('api-retry-private', 'blob:api-retry-private'); document.getElementById('msgList').innerHTML = '<article>api retry private</article>'; });
  const retry401Result = await page.evaluate(async () => { try { await YanlanGate6.api('/force-401'); } catch (error) { return error.code; } return 'unexpected'; });
  assert.equal(retry401Result, 'session_invalid'); assert.equal(mock.refreshCalls, 1); assert.equal(mock.force401Calls, 2);
  assert.deepEqual(await page.evaluate(() => ({ blobs: YanlanGate6.state.attachmentBlobs.size, messages: document.getElementById('msgList').childElementCount })), { blobs: 0, messages: 0 });
  passed('ordinary API refresh succeeds once but retry 401 invalidates and rethrows with two finite requests');

  await page.fill('input[name="username"]', 'cat'); await page.fill('input[name="password"]', '1234567890y'); await page.click('#sessionForm button[type="submit"]'); await page.waitForFunction(() => YanlanGate6.state.authenticated);
  mock.refreshCalls = 0; mock.refreshStatus = 401;
  await page.evaluate(() => { YanlanGate6.state.attachmentBlobs.set('revoked', 'blob:revoked-session'); YanlanGate6.state.uploads = [{ file: new File(['private'], 'revoked.txt'), xhr: { abort() {} } }]; document.getElementById('msgList').innerHTML = '<article>private session message</article>'; });
  const refreshResult = await page.evaluate(async () => { YanlanGate6.state.refreshAttempted = false; try { await YanlanGate6.api('/force-401'); } catch (error) { return error.code; } return 'unexpected'; });
  assert.equal(refreshResult, 'session_invalid'); assert.equal(mock.refreshCalls, 1);
  assert.deepEqual(await page.evaluate(() => ({ uploads: YanlanGate6.state.uploads.length, blobs: YanlanGate6.state.attachmentBlobs.size, messageNodes: document.getElementById('msgList').childElementCount })), { uploads: 0, blobs: 0, messageNodes: 0 });
  passed('revoked 401 performs one refresh, clears private session state and returns to login without a loop');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await context.setOffline(true); await page.waitForFunction(() => document.getElementById('sendBtn').classList.contains('offline-disabled'));
  assert.match(await page.locator('#syncPill').textContent(), /离线/);
  assert.equal(await page.locator('[data-provider-v2="deepseek"] .provider-add').evaluate((element) => element.classList.contains('offline-disabled')), true);
  passed('390x844 layout and offline write controls');

  assert.deepEqual(errors, []);
  console.log(`\n${results.length} Gate 6 browser checks passed with ${executablePath}`);
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
