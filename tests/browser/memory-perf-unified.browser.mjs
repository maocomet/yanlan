// Same real isolated backend/database, three frontend trees, sequential samples.
// No real Provider/Embedding/Inspector, production credentials or private data.
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomBytes, createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, mkdir, writeFile, readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {chromium} from '@playwright/test';
import {createDb} from '../../dist/db/db.js';
import {buildApp} from '../../dist/server/app.js';
import {loadConfig} from '../../dist/config/load.js';
import {InMemorySecretStore} from '../../dist/secret/SecretStore.js';
import {ActorRepository, AgentProfileRepository, ConversationRepository, RuntimeConfigRepository, UserAccountRepository, DeviceSessionRepository, ProviderConnectionRepository, ProviderModelRepository, AttachmentAssetRepository, MessageAttachmentRepository} from '../../dist/repository/index.js';
import {DeviceSessionService} from '../../dist/auth/device-session.js';
import {ManagedMemoryService} from '../../dist/managed-memory/service.js';
import {RuntimeRegistry} from '../../dist/runtime/registry.js';
import {OpenRouterRuntime} from '../../dist/runtime/openrouter/runtime.js';
import {ulid} from '../../dist/types/ulid.js';

const source = new URL(process.env.TEST_DATABASE_URL || '');
assert.equal(source.hostname, '127.0.0.1'); assert.match(source.pathname, /yanlan_memory[a-z0-9_]*_test$/);
const admin = new pg.Pool({connectionString: source.href});
const name = 'yanlan_memory_unified_browser_' + randomBytes(4).toString('hex') + '_test';
await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(name) + " TEMPLATE template0 ENCODING 'UTF8'");
source.pathname = '/' + name;
const pool = new pg.Pool({connectionString: source.href}), db = createDb(pool);
const dir = await mkdtemp('/tmp/yanlan-unified-browser-');
const out = process.env.UNIFIED_BROWSER_OUTPUT || '/tmp/yanlan-unified-browser-evidence';
const own = path.resolve('.');
const targets = [
  {name: 'memory16', root: process.env.UNIFIED_BASE_ROOT, expected: '09a737d6aee8772acef6128a880ffb767330c5d0'},
  {name: 'gemini', root: process.env.UNIFIED_PERF_ROOT, expected: 'e3f0225091447cb9a913a5c18b4e967d6459bd2b'},
  {name: 'unified', root: own},
];
if(process.env.ANDROID_PREVIEW3_WWW) targets.push({name:'preview3',root:path.resolve(process.env.ANDROID_PREVIEW3_WWW),legacyAssets:true});
const report = {environment: {database: 'isolated UTF8 PG16; 41 migrations', browser: 'Chromium 390x844 touch emulation', network: 'loopback, no artificial RTT; mocked Provider first delta 100ms, each response completion 2000ms', sample_order: 'rotated across three trees; one browser context at a time', physical_phone: false, paid_calls: 0}, samples: [], assertions: []};
const pass = (label, ok) => {assert.ok(ok, label); report.assertions.push(label);};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let app, browser; const servers = []; let sentModelInput, firstUpstreamDeltaAt;
try {
  await mkdir(out, {recursive: true}); await migrate(drizzle(pool), {migrationsFolder: 'drizzle'});
  const registry = new RuntimeRegistry().register('openai-compatible', () => {
    let round = 0;
    return new OpenRouterRuntime({apiKey: 'fictional', model: 'fictional-chat', params: {stream: true}, fetchImpl: async (_url, init) => {
      const wire = JSON.parse(String(init.body)); sentModelInput = wire; const first = round++ === 0;
      const frames = first ? [
        {choices: [{delta: {reasoning_content: '虚构公开思考'}, finish_reason: null}]},
        {choices: [{delta: {content: '联合首字 $x^2$ '}, finish_reason: null}]},
        {choices: [{delta: {tool_calls: [{index: 0, id: 'fictional-search', type: 'function', function: {name: 'memory_search', arguments: '{"query":"不存在的虚构主题"}'}}]}, finish_reason: 'tool_calls'}]},
      ] : [{choices: [{delta: {content: '联合后段 $E=mc^2$ <script>window.__bad=true</script>'}, finish_reason: 'stop'}], usage: {prompt_tokens: 12000, completion_tokens: 30}}];
      const stream = new ReadableStream({async start(controller) {await sleep(100); if (first) firstUpstreamDeltaAt = Date.now(); for (const f of frames) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(f) + '\n\n')); await sleep(1900); controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); controller.close();}});
      return new Response(stream, {headers: {'content-type': 'text/event-stream'}});
    }});
  });
  app = buildApp({db, logger: false, secretStore: new InMemorySecretStore(Buffer.alloc(32, 12).toString('base64')), runtimeRegistry: registry, memoryEmbeddingFetch: async () => {throw Error('forbidden real embedding');}, config: loadConfig({NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/avatars'})});
  await app.listen({host: '127.0.0.1', port: 0});
  for (const target of targets) {
    if(target.legacyAssets){
      target.sha='52fc6f77b0803fdd3f9bd257e84b9e05d9d4d9bd';
      const backendPort=app.server.address().port;
      const server=http.createServer(async(req,res)=>{
        if(req.url.startsWith('/api/v1/')){const upstream=http.request({hostname:'127.0.0.1',port:backendPort,path:req.url,method:req.method,headers:req.headers},response=>{res.writeHead(response.statusCode,response.headers);response.pipe(res);});upstream.on('error',()=>{res.statusCode=502;res.end();});req.pipe(upstream);return;}
        try{const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);const file=path.resolve(target.root,'.'+(pathname==='/'?'/index.html':pathname));if(!file.startsWith(target.root+'/'))throw Error('path');const body=await readFile(file);res.setHeader('content-type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':file.endsWith('.woff2')?'font/woff2':'text/html');res.end(body);}catch{res.statusCode=404;res.end();}
      });
      await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push(server);target.origin='http://127.0.0.1:'+server.address().port;continue;
    }
    assert.ok(target.root); target.sha = execFileSync('git', ['-C', target.root, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    if (target.expected) assert.equal(target.sha, target.expected);
    const {makeConnectedServer} = await import(pathToFileURL(path.join(target.root, 'ui/diary/serve.mjs')));
    const server = makeConnectedServer({backendPort: app.server.address().port});
    await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
    target.origin = 'http://127.0.0.1:' + server.address().port;
  }
  browser = await chromium.launch({headless: true, args: ['--no-sandbox']});
  const tables = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rows.map(x => pg.escapeIdentifier(x.tablename));
  const samples = Number(process.env.UNIFIED_BROWSER_SAMPLES || 5);
  for (let n = 0; n < samples; n++) for (let k = 0; k < targets.length; k++) {
    const target = targets[(k + n) % targets.length];
    await pool.query('TRUNCATE ' + tables.join(',') + ' CASCADE');
    const user = await new UserAccountRepository(db).create({username: 'fictional-unified-owner', passwordHash: 'unused'});
    const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
    const provider = await new ProviderConnectionRepository(db).create({provider: 'openai-compatible', name: '虚构模型', baseUrl: 'https://fictional.example/v1', keyRef: 'fixture', apiKeyCiphertext: Buffer.from('fixture')});
    await new ProviderModelRepository(db).upsertMany(provider.id, [{modelId: 'fictional-chat', supportsStreaming: true, contextLength: 131072}], new Date());
    let agent, runtime;
    for (let i = 0; i < 4; i++) {
      const a = await new ActorRepository(db).create({slug: 'fictional-unified-' + i, name: '虚构伙伴' + i});
      await new AgentProfileRepository(db).upsert({agentId: a.id, systemPrompt: 'Fictional stable persona', userManaged: {configuration_state: 'ready'}});
      const r = await new RuntimeConfigRepository(db).create({agentId: a.id, runtimeType: 'openai-compatible', providerConnectionId: provider.id, model: 'fictional-chat', params: {context_window_tokens: 131072}, capabilities: {tools: true}});
      await new ManagedMemoryService(db).saveSettings(a.id, {memory: 'managed', tools: {}});
      if (!i) {agent = a.id; runtime = r.id;}
    }
    const conv = await new ConversationRepository(db).create({agentId: agent, title: '虚构320条会话'}), base = ulid();
    await pool.query(`INSERT INTO message(id,conversation_id,conversation_seq,author_kind,role,content,reasoning,status,created_at)
      SELECT $1||'-m-'||n,$2,n,CASE WHEN n%2=1 THEN 'user' ELSE 'ai' END,CASE WHEN n%2=1 THEN 'user' ELSE 'assistant' END,
      '虚构历史消息 #'||n,CASE WHEN n%2=0 THEN '虚构公开思考' ELSE '' END,'complete',timestamp '2026-01-01'+n*interval '1 second' FROM generate_series(1,320)n`, [base, conv.id]);
    await pool.query(`INSERT INTO generation(id,conversation_id,agent_id,runtime_config_id,runtime_snapshot,system_prompt_snapshot,status,finished_at,created_at)
      SELECT $1||'-g-'||n,$2,$3,$4,'{"runtime_type":"openai-compatible"}','fictional','completed',timestamp '2026-01-01'+n*interval '2 seconds',timestamp '2026-01-01'+n*interval '2 seconds' FROM generate_series(1,160)n`, [base, conv.id, agent, runtime]);
    await pool.query(`INSERT INTO generation_message_link(id,generation_id,message_id,direction,seq_in_generation,is_trigger,role_snapshot,content_snapshot)
      SELECT $1||'-l-'||m.conversation_seq,$1||'-g-'||((m.conversation_seq+1)/2),m.id,CASE WHEN m.role='user' THEN 'input' ELSE 'output' END,1,m.role='user',m.role,m.content FROM message m WHERE conversation_id=$2`, [base, conv.id]);
    await pool.query(`INSERT INTO chat_turn_selection(message_id,generation_id,version) SELECT $1||'-m-'||(n*2-1),$1||'-g-'||n,1 FROM generate_series(1,160)n`, [base]);
    await pool.query('INSERT INTO user_preferences(user_id,data,updated_at) VALUES($1,$2,now())', [user.id, JSON.stringify({last: conv.id, reduced: true})]);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlN0AAAAASUVORK5CYII=', 'base64');
    const key = ulid() + '.png'; await writeFile(path.join(dir, key), png);
    const asset = await new AttachmentAssetRepository(db).create({ownerUserId: user.id, storageKey: key, originalName: '虚构图片.png', mimeType: 'image/png', sizeBytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), kind: 'image', status: 'ready'});
    for (const seq of [251, 319]) await new MessageAttachmentRepository(db).create({messageId: base + '-m-' + seq, attachmentId: asset.id, ordinal: 0, role: 'user'});
    const ctx = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, reducedMotion: 'reduce'});
    await ctx.addCookies([{name: 'yanlan_session', value: session.token, url: target.origin, httpOnly: true, sameSite: 'Strict'}]);
    const page = await ctx.newPage(), requests = [], errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {const p = new URL(r.url()).pathname; if (p.startsWith('/api/v1')) requests.push({path: p, method: r.method(), time: Date.now()});});
    await page.addInitScript(() => {
      window.__measure = {gaps: [], longTasks: 0, firstText: null};
      let previous = performance.now(); const frame = now => {if (window.__measuring) window.__measure.gaps.push(now - previous); previous = now; requestAnimationFrame(frame);}; requestAnimationFrame(frame);
      new MutationObserver(() => {if (!window.__measure.firstText && [...document.querySelectorAll('.message-text')].some(x => x.textContent.includes('联合首字'))) window.__measure.firstText = Date.now();}).observe(document, {subtree: true, childList: true, characterData: true});
      if (window.PerformanceObserver?.supportedEntryTypes.includes('longtask')) new PerformanceObserver(list => {if (window.__measuring) window.__measure.longTasks += list.getEntries().length;}).observe({type: 'longtask'});
    });
    const start = Date.now(); await page.goto(target.origin); await page.locator('.chat-layout').waitFor(); await page.locator('#yl-splash').waitFor({state: 'detached'}); await page.locator('article.message').first().waitFor();
    const row = {target: target.name, source_sha: target.sha, sample: n + 1, boot_ms: Date.now() - start, boot_message_requests: requests.filter(r => r.method === 'GET' && r.path.endsWith('/messages')).length, function_model_requests: requests.filter(r => r.path === '/api/v1/function-models').length, initial_articles: await page.locator('article.message').count()};
    let anchorShift = null;
    if (target.name !== 'memory16'&&!target.legacyAssets) {
      pass('first screen is 50, not all history ' + target.name + n, row.initial_articles === 50 && row.boot_message_requests === 1);
      // Keep the viewport away from the <=40px auto-fetch threshold. DOM click
      // measures prepend itself, excluding Playwright's scroll-into-view side effect.
      await page.locator('#messages').evaluate(el => {el.scrollTop = 300;});
      const anchor = base + '-m-281'; await page.locator(`[data-message="${anchor}"]`).evaluate(el => {window.__anchor = el; window.__anchorY = el.getBoundingClientRect().y;});
      await page.locator('[data-action=load-older]').evaluate(button => button.click()); await page.waitForFunction(() => document.querySelectorAll('article.message').length === 100);
      await page.locator('#messages img').evaluateAll(images => Promise.all(images.map(i => i.decode().catch(() => {}))));
      anchorShift = await page.evaluate(() => Math.abs(window.__anchor.getBoundingClientRect().y - window.__anchorY));
      pass('older prepend keeps existing image nodes ' + target.name + n, await page.locator(`[data-message="${base}-m-319"] img`).count() === 1 && await page.locator(`[data-message="${base}-m-251"] img`).count() === 1);
      while (await page.locator('[data-action=load-older]').count()) {const count = await page.locator('article.message').count(); await page.locator('[data-action=load-older]').evaluate(button => button.click()); await page.waitForFunction(old => document.querySelectorAll('article.message').length > old, count);}
    }
    pass('all 320 historical messages remain readable ' + target.name + n, await page.locator('article.message').count() === 320);
    pass('historical message IDs remain unique and in causal order ' + target.name + n, JSON.stringify(await page.locator('article.message').evaluateAll(nodes => nodes.map(n => n.dataset.message))) === JSON.stringify(Array.from({length: 320}, (_, i) => base + '-m-' + (i + 1))));
    row.anchor_shift_px = anchorShift;
    if (target.name === 'unified') pass('older prepend preserves visual anchor ' + n, anchorShift < 2);
    await page.locator('#messages').evaluate(el => {el.scrollTop = el.scrollHeight;});
    await page.evaluate(() => {window.__measuring = true;});
    await page.locator('.composer textarea').fill('联合测试：请读取现有记忆工具并回复。');
    const before = requests.length, cpuStart = process.cpuUsage(); firstUpstreamDeltaAt = null; await page.locator('.composer button.send').click();
    await page.waitForFunction(() => !!window.__measure.firstText, {timeout: 20000});
    await page.waitForFunction(() => document.querySelector('.composer button.send')?.dataset.action === 'send', {timeout: 20000});
    const post = requests.slice(before).find(r => r.method === 'POST' && r.path.endsWith('/messages'));
    const stream = requests.slice(before).find(r => r.path.endsWith('/stream'));
    const measure = await page.evaluate(() => {window.__measuring = false; return window.__measure;});
    row.post_to_stream_ms = stream ? stream.time - post.time : null; row.stream_observation = stream ? 'opened' : 'completed_before_subscription'; row.post_to_visible_text_ms = measure.firstText - post.time;
    const latest = (await pool.query('SELECT status,finished_at FROM generation WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1', [conv.id])).rows[0];
    pass('server generation actually completed ' + target.name + n, latest?.status === 'completed' && latest.finished_at);
    row.post_to_generation_complete_ms = new Date(latest.finished_at).getTime() - post.time;
    row.post_to_ui_idle_ms = Date.now() - post.time;
    row.post_to_mock_first_delta_ms = firstUpstreamDeltaAt - post.time;
    row.backend_node_rss_bytes = process.memoryUsage().rss;
    const cpu = process.cpuUsage(cpuStart); row.backend_node_cpu_ms = (cpu.user + cpu.system) / 1000;
    row.pre_stream_history_reads = requests.slice(before).filter(r => r.time < (stream?.time ?? measure.firstText) && r.method === 'GET' && r.path.endsWith('/messages')).length;
    row.frame_gap_max_ms = Math.max(0, ...measure.gaps); row.frames_over_50ms = measure.gaps.filter(n => n > 50).length; row.long_tasks = measure.longTasks;
    pass('model still sees first history despite frontend pagination ' + target.name + n, /虚构历史消息 #1(?!\d)/.test(JSON.stringify(sentModelInput)));
    pass('multiple assistant segments and final math survive ' + target.name + n, await page.locator('.message-text').filter({hasText: '联合首字'}).count() === 1 && await page.locator('.message-text').filter({hasText: '联合后段'}).count() === 1);
    if (target.name !== 'memory16'&&!target.legacyAssets) pass('completion really typesets both math segments ' + target.name + n, await page.locator('.message-text .katex').count() >= 2);
    pass('sanitizer preserved ' + target.name + n, !await page.evaluate(() => window.__bad) && await page.locator('.message-text script').count() === 0);
    if (target.name !== 'memory16'&&!target.legacyAssets) pass('zero blocking history reads before stream ' + target.name + n, row.pre_stream_history_reads === 0);
    pass('no browser exception ' + target.name + n, errors.length === 0);
    if (target.name === 'unified' && n === 0) {await page.screenshot({path: out + '/chat-390.png'}); for (const width of [360, 430, 1024]) {await page.setViewportSize({width, height: 844}); pass('no horizontal overflow ' + width, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await page.screenshot({path: out + '/chat-' + width + '.png'});}}
    report.samples.push(row); console.log(JSON.stringify(row));
    if (target.name === 'unified' && n === 0) {
      // Actual browser API adapter + real saved configuration, not a copied cache function.
      const changed = await page.evaluate(async ({provider, agent}) => {
        const live = window.YanlanDiaryLive; let settings = await live.api('/function-models');
        settings = await live.api('/function-models', {method: 'PUT', body: {selection: {connection_id: provider, model: 'fictional-chat'}, version: settings.version}});
        await live.beforeNavigate('local-tools', {pid: agent});
        const enabled = live.state.partners.find(p => p.id === agent)._toolboxReady;
        await live.api('/function-models', {method: 'PUT', body: {selection: null, version: settings.version}});
        await live.beforeNavigate('local-tools', {pid: agent});
        return {enabled, disabled: !live.state.partners.find(p => p.id === agent)._toolboxReady, todos: live.state.partners.find(p => p.id === agent)._catalog.filter(t => ['list_memory_todos','get_memory_todo','resolve_memory_todo'].includes(t.name)).length};
      }, {provider: provider.id, agent});
      pass('actual saved function-model changes reach partner without reload', changed.enabled && changed.disabled && changed.todos === 3);
      const soft = await new ConversationRepository(db).create({agentId: agent, title: '虚构软删除空页'});
      await pool.query(`INSERT INTO message(id,conversation_id,conversation_seq,author_kind,role,content,status,created_at,deleted_at)
        SELECT $1||'-soft-'||n,$2,n,'user','user','虚构空页 #'||n,'complete',now(),CASE WHEN n>70 THEN now() ELSE NULL END FROM generate_series(1,120)n`, [base, soft.id]);
      await page.evaluate(event => window.YanlanDiaryLive.nativeOpenNotification(event), {conversation_id: soft.id, agent_id: agent});
      await page.waitForFunction(cid => window.YanlanDiaryLive.state.conversations.find(c => c.id === cid)?.messages.length === 50, soft.id);
      pass('real soft-deleted latest page advances to older visible messages', await page.locator('article.message').last().innerText().then(t => t.includes('虚构空页 #70')));
      await page.evaluate(cid => window.YanlanDiaryLive.loadOlderMessages(cid), soft.id);
      pass('soft-delete pagination keeps all visible messages once', await page.locator('article.message').count() === 70 && await page.locator('article.message').first().innerText().then(t => t.includes('虚构空页 #1')));
    }
    await ctx.close();
  }
  const percentile = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1];
  report.summary = targets.map(t => ({target: t.name, samples: report.samples.filter(x => x.target === t.name).length, metrics: Object.fromEntries(['boot_ms', 'post_to_stream_ms', 'post_to_visible_text_ms', 'post_to_generation_complete_ms', 'post_to_ui_idle_ms', 'post_to_mock_first_delta_ms', 'backend_node_rss_bytes', 'backend_node_cpu_ms', 'boot_message_requests', 'initial_articles', 'frame_gap_max_ms', 'frames_over_50ms'].map(key => {const values = report.samples.filter(x => x.target === t.name).map(x => x[key]).filter(Number.isFinite); return [key, {observed: values.length, p50: values.length ? percentile(values, .5) : null, p95: values.length ? percentile(values, .95) : null}];}))}));
  await writeFile(out + '/comparison.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  await browser?.close(); for (const server of servers) {server.closeAllConnections(); await new Promise(r => server.close(r));}
  await app?.close(); await pool.end(); await admin.query('DROP DATABASE ' + pg.escapeIdentifier(name)); await admin.end(); await rm(dir, {recursive: true, force: true});
}
