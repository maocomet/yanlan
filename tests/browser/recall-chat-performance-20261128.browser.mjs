import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { chromium } from '@playwright/test';
import { createDb } from '../../dist/db/db.js';
import { buildApp } from '../../dist/server/app.js';
import { loadConfig } from '../../dist/config/load.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../../dist/secret/index.js';
import {
  UserAccountRepository,
  DeviceSessionRepository,
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  RuntimeConfigRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
} from '../../dist/repository/index.js';
import { DeviceSessionService } from '../../dist/auth/device-session.js';
import { ManagedMemoryService } from '../../dist/managed-memory/service.js';
import { SkillService } from '../../dist/skills/service.js';
import { packageFiles } from '../../dist/skills/package.js';
import { RotationService } from '../../dist/rotation/service.js';
import { RuntimeRegistry } from '../../dist/runtime/registry.js';
import { OpenRouterRuntime } from '../../dist/runtime/openrouter/runtime.js';
import { makeConnectedServer } from '../../ui/diary/serve.mjs';
import { ulid } from '../../dist/types/ulid.js';

const seed = new URL(process.env.TEST_DATABASE_URL || '');
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, '127.0.0.1');

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = 'yanlan_perf_20261128_' + randomBytes(4).toString('hex') + '_test';
await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(dbName));
seed.pathname = '/' + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp('/tmp/yanlan-perf-20261128-');
const out = process.env.EVIDENCE_DIR || '/tmp/yanlan-perf-20261128-evidence';
await mkdir(out, { recursive: true });

function percentile(xs, q) {
  const s = [...xs].sort((a, b) => a - b);
  return Number((s[Math.min(s.length - 1, Math.floor((s.length - 1) * q))] ?? 0).toFixed(2));
}
function summarize(xs) {
  return { n: xs.length, median: percentile(xs, 0.5), p95: percentile(xs, 0.95), min: Number(Math.min(...xs).toFixed(2)), max: Number(Math.max(...xs).toFixed(2)) };
}

let app, server, browser, page;
const report = { shortChat: null, mediumChat: null, longChat: null, recallChecks: [], rotationUiChecks: [], pageErrors: [] };

try {
  await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
  const user = await new UserAccountRepository(db).create({ username: 'fictional-recall-perf-owner', passwordHash: 'unused' });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString('base64'));
  const actor = await new ActorRepository(db).create({ name: '虚构性能基准伙伴', slug: 'fictional-perf-20261128' });
  await new AgentProfileRepository(db).upsert({ agentId: actor.id, systemPrompt: '虚构基准伙伴', userManaged: { configuration_state: 'ready' } });

  const connService = new ProviderConnectionSecretService(new ProviderConnectionRepository(db), secret);
  const llmConn = await connService.create({ provider: 'openai-compatible', name: '虚构基准连接', baseUrl: 'https://fixture.example/v1', apiKey: 'fictional-key', enabled: true });
  await new ProviderModelRepository(db).upsertMany(llmConn.id, [{ modelId: 'fixture-model', contextLength: 32768, supportsTools: true }], new Date());
  await new RuntimeConfigRepository(db).create({ agentId: actor.id, runtimeType: 'openai-compatible', providerConnectionId: llmConn.id, model: 'fixture-model', params: {}, capabilities: { tools: true } });

  const memService = new ManagedMemoryService(db);
  await memService.saveSettings(actor.id, { memory: 'managed', tools: {} });
  const recallCard = await memService.mutate(actor.id, 'create', { section: 'DAILY', title: '虚构回忆灯塔卡', content: '灯塔边的虚构回忆正文', keywords: ['灯塔'], read_policy: 'RECALL' }, 'user:fixture');
  const skills = new SkillService(db);
  const installed = await skills.install(user.id, packageFiles([{ path: 'SKILL.md', data: Buffer.from('---\nname: bench-skill\ndescription: fictional\n---\nbenchmark skill') }]), {}, 'fixture', '127.0.0.1');
  await skills.grant(user.id, actor.id, installed.skill.id, true, 'fixture', '127.0.0.1');

  const convRepo = new ConversationRepository(db);
  const shortConv = await convRepo.create({ agentId: actor.id, title: '虚构短对话(10条)' });
  const medConv = await convRepo.create({ agentId: actor.id, title: '虚构中对话(100条)' });
  const longConv = await convRepo.create({ agentId: actor.id, title: '虚构长对话(1200条)' });
  await new RotationService(db, skills, memService).save(actor.id, { conversation_id: longConv.id, skill_id: installed.skill.id, auto_enabled: false });

  async function seedMessages(cid, totalMessages) {
    const rounds = Math.floor(totalMessages / 2);
    const snap = JSON.stringify({
      runtime_type: 'openai-compatible',
      model: 'fixture-model',
      memory_recall: {
        status: 'ok',
        items: [{ id: recallCard.id, section: 'DAILY', title: '虚构回忆灯塔卡', content: '灯塔边的虚构回忆正文', policy: 'RECALL', memoryVersion: 1, projectionHash: 'f'.repeat(64), truncated: false }],
      },
    });
    await pool.query(
      `INSERT INTO message(id, conversation_id, conversation_seq, author_kind, role, content, status, created_at)
       SELECT $1||'-m-'||n, $2, n, CASE WHEN n%2=1 THEN 'user' ELSE 'ai' END, CASE WHEN n%2=1 THEN 'user' ELSE 'assistant' END,
       CASE WHEN n%2=1 THEN '虚构用户提问 '||n ELSE '虚构助手回答 '||n END, 'complete', timestamp '2026-11-28 00:00:00'+n*interval '1 second'
       FROM generate_series(1, $3::int) n`,
      [cid.slice(0, 10), cid, totalMessages],
    );
    await pool.query(
      `INSERT INTO generation(id, conversation_id, agent_id, runtime_snapshot, system_prompt_snapshot, status, finished_at, created_at)
       SELECT $1||'-g-'||n, $2, $3, $4::jsonb, 'fixture', 'completed', timestamp '2026-11-28 00:00:00'+(n*2)*interval '1 second', timestamp '2026-11-28 00:00:00'+(n*2)*interval '1 second'
       FROM generate_series(1, $5::int) n`,
      [cid.slice(0, 10), cid, actor.id, snap, rounds],
    );
    await pool.query(
      `INSERT INTO generation_message_link(id, generation_id, message_id, direction, seq_in_generation, is_trigger, role_snapshot, content_snapshot)
       SELECT $1||'-l-'||m.conversation_seq, $1||'-g-'||((m.conversation_seq+1)/2), m.id,
       CASE WHEN m.role='user' THEN 'input' ELSE 'output' END, 1, m.role='user', m.role, m.content
       FROM message m WHERE conversation_id=$2`,
      [cid.slice(0, 10), cid],
    );
  }
  await seedMessages(shortConv.id, 10);
  await seedMessages(medConv.id, 100);
  await seedMessages(longConv.id, 1200);

  let streamDelayMs = 20;
  const registry = new RuntimeRegistry().register('openai-compatible', () => {
    const inner = new OpenRouterRuntime({
      apiKey: 'fictional',
      runtimeIdentity: 'openai-compatible',
      baseUrl: 'https://fixture.example/v1',
      fetchImpl: async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '虚构首字' } }] })}\n\n`));
            await new Promise((r) => setTimeout(r, streamDelayMs));
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '回复完成' } }] })}\n\n`));
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, prompt_tokens_details: { cached_tokens: 5 } },
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    return inner;
  });

  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/avatars' }),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  server = makeConnectedServer({ backendPort: app.server.address().port });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  await context.addCookies([{ name: 'yanlan_session', value: session.token, url: base, httpOnly: true, sameSite: 'Strict' }]);

  page = await context.newPage();
  const requests = [];
  page.on('pageerror', (e) => report.pageErrors.push(e.stack || e.message));
  page.on('request', (req) => requests.push({ url: req.url(), method: req.method(), t: performance.now() }));

  await page.goto(base);
  await page.locator('#yl-splash').waitFor({ state: 'detached' });

  async function openConv(convId) {
    const openBtn = page.locator(`[data-action=open-chat][data-id="${convId}"]`);
    if (!(await openBtn.count())) {
      const backBtn = page.locator('header [data-action="back"]');
      if (await backBtn.isVisible().catch(() => false)) await backBtn.click();
    }
    await openBtn.waitFor({ state: 'visible' });
    await openBtn.click();
    await page.locator('#messages article.message').first().waitFor();
  }

  async function benchmarkConv(convId, label, runs = 5) {
    await openConv(convId);
    const metrics = { label, sendToBubbleMs: [], firstTokenMs: [], totalFinishMs: [], recallRequestsWhileCollapsed: 0 };
    const reqStart = requests.length;
    for (let i = 0; i < runs; i++) {
      const ta = page.locator('.composer textarea');
      await ta.fill(`基准测试第${i + 1}条 灯塔`);
      const beforeCount = await page.locator('#messages article.message').count();
      const t0 = await page.evaluate(() => performance.now());
      await page.locator('.composer button.send').click();
      await page.waitForFunction((exp) => document.querySelectorAll('#messages article.message').length >= exp + 1, beforeCount);
      const tBubble = await page.evaluate(() => performance.now());
      await page.waitForFunction(() => [...document.querySelectorAll('#messages article.assistant .message-text')].at(-1)?.textContent?.includes('虚构首字'));
      const tFirst = await page.evaluate(() => performance.now());
      await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), convId);
      await page.waitForFunction(() => Boolean([...document.querySelectorAll('#messages article.assistant')].at(-1)?.querySelector('.reply-usage')));
      const tEnd = await page.evaluate(() => performance.now());
      metrics.sendToBubbleMs.push(Math.max(0, tBubble - t0));
      metrics.firstTokenMs.push(Math.max(0, tFirst - t0));
      metrics.totalFinishMs.push(Math.max(0, tEnd - t0));
    }
    const duringReqs = requests.slice(reqStart);
    metrics.recallRequestsWhileCollapsed = duringReqs.filter((r) => r.url.includes('memory-compare') || r.url.includes('memory-snapshot')).length;
    metrics.historyFullFetches = duringReqs.filter((r) => r.method === 'GET' && r.url.includes('/messages') && !r.url.includes('limit=')).length;
    assert.equal(metrics.recallRequestsWhileCollapsed, 0, `${label}: recall should not fetch while collapsed`);
    assert.equal(metrics.historyFullFetches, 0, `${label}: must not fetch unpaginated full history`);
    await page.locator('header [data-action="back"]').click();
    return {
      sendToBubbleMs: summarize(metrics.sendToBubbleMs),
      firstTokenMs: summarize(metrics.firstTokenMs),
      totalFinishMs: summarize(metrics.totalFinishMs),
      recallRequestsWhileCollapsed: metrics.recallRequestsWhileCollapsed,
      historyFullFetches: metrics.historyFullFetches,
    };
  }

  report.shortChat = await benchmarkConv(shortConv.id, 'short_10', 5);
  report.mediumChat = await benchmarkConv(medConv.id, 'medium_100', 5);
  report.longChat = await benchmarkConv(longConv.id, 'long_1200', 5);

  // Navigate back to longChat for on-demand recall & mid-SSE expand tests
  await openConv(longConv.id);
  await page.locator('#messages article.assistant').last().waitFor();
  await memService.mutate(actor.id, 'create', { section: 'DAILY', title: '虚构海鸥记忆卡', content: '海鸥飞过海岸的虚构记忆正文', keywords: ['海鸥'], read_policy: 'RECALL' }, 'user:fixture');
  await page.locator('.composer textarea').fill('请聊聊海鸥');
  await page.locator('.composer button.send').click();
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), longConv.id);
  await page.waitForFunction(() => Boolean([...document.querySelectorAll('#messages article.assistant')].at(-1)?.querySelector('.reply-usage')));

  // Check cold click vs warm click + concurrent dedup in PWA mode
  const recallReqsBefore = requests.filter((r) => r.url.includes('memory-compare')).length;
  const lastRecallBtn = page.locator('#messages article.assistant').last().locator('[data-action=recall]');
  await lastRecallBtn.click();
  await page.locator('#messages article.assistant').last().locator('.recall-content').getByText('虚构海鸥记忆卡', { exact: false }).waitFor();
  const coldReqs = requests.filter((r) => r.url.includes('memory-compare')).length - recallReqsBefore;
  assert.equal(coldReqs, 1);
  report.recallChecks.push('pwa_cold_click_1_request');

  // Trigger refreshArticles while recall panel is open -> warm cache hit (0 additional network requests!)
  await page.evaluate(() => window.YanlanRecallPanels.refresh());
  await page.waitForTimeout(100);
  await page.locator('#messages article.assistant').last().locator('.recall-content').getByText('虚构海鸥记忆卡', { exact: false }).waitFor();
  const warmExtra = requests.filter((r) => r.url.includes('memory-compare')).length - recallReqsBefore - coldReqs;
  assert.equal(warmExtra, 0);
  report.recallChecks.push('pwa_warm_refresh_cache_hit_0_requests');
  await lastRecallBtn.click(); // collapse before next turn

  // Mid-SSE expand on a previous assistant turn while streaming next reply
  streamDelayMs = 250;
  await page.locator('.composer textarea').fill('流式进行中展开回忆');
  await page.locator('.composer button.send').click();
  await page.locator('#messages article.assistant').nth(-2).locator('[data-action=recall]').click();
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), longConv.id);
  const finalAssistantText = await page.locator('#messages article.assistant').last().locator('.message-text').innerText();
  assert.ok(finalAssistantText.includes('回复完成'));
  report.recallChecks.push('mid_sse_expand_nonblocking');

  const lastGenAttr = await page.locator('#messages article.assistant').last().evaluate((el) => el.dataset.generation || '01ARZ3NDEKTSV4RRFFQ69G5FAW');

  // Mocked YanlanNative.recall scenarios: old APK fail-closed, offlineCached, offline uncached, LOCAL_LOCKED
  await page.evaluate(({ cidVal, agentIdVal, gidVal }) => {
    const animateShell = (shell, open) => {
      shell.hidden = !open;
      shell.inert = !open;
      shell.style.height = open ? 'auto' : '0px';
      shell.style.opacity = open ? '1' : '0';
    };
    window.__benchAnimateShell = animateShell;
    window.YanlanRecallPanels.clearPrivateState();
    window.YanlanNative = { isReady: () => true }; // Older APK without recall bridge
    window.YanlanRecallPanels.configure({
      isCurrent: () => true,
      scope: (a) => ({ cid: cidVal, gid: a.dataset.generation || gidVal, mid: a.dataset.message, agentId: agentIdVal, pending: false, reasoning: false }),
      animate: animateShell,
    });
  }, { cidVal: longConv.id, agentIdVal: actor.id, gidVal: lastGenAttr });
  await lastRecallBtn.click();
  await page.locator('#messages article.assistant').last().locator('.recall-content').getByText('当前原生客户端尚未提供安全的回忆读取能力').waitFor();
  report.recallChecks.push('old_apk_fail_closed');

  // Mocked Preview 13 YanlanNative.recall bridge
  await page.evaluate(({ cidVal, agentIdVal, gidVal }) => {
    window.YanlanRecallPanels.clearPrivateState();
    window.__mockRecallState = 'offline_cached';
    window.YanlanNative = {
      isReady: () => true,
      recall: {
        async compare({ conversationId, generationId }) {
          if (window.__mockRecallState === 'locked') throw Object.assign(new Error('LOCAL_LOCKED'), { code: 'LOCAL_LOCKED' });
          if (window.__mockRecallState === 'offline_miss') return { ok: false, offline: true, found: false };
          return {
            ok: true,
            offlineCached: window.__mockRecallState === 'offline_cached',
            data: {
              conversation_id: conversationId,
              generation_id: generationId,
              agent_id: agentIdVal,
              actual_algorithm: 'classic_keyword',
              memory: { status: 'ok', items: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', section: 'DAILY', title: '原生加密回忆条', policy: 'RECALL', viewable: true }] },
            },
          };
        },
        async detail({ memoryId }) {
          return { ok: true, offlineCached: true, data: { memory: { id: memoryId, title: '原生加密回忆条', section: 'DAILY', content: '原生加密详情正文' } } };
        },
      },
    };
    window.YanlanRecallPanels.configure({
      isCurrent: () => true,
      scope: (a) => ({ cid: cidVal, gid: a.dataset.generation || gidVal, mid: a.dataset.message, agentId: agentIdVal, pending: false, reasoning: false }),
      animate: window.__benchAnimateShell,
    });
  }, { cidVal: longConv.id, agentIdVal: actor.id, gidVal: lastGenAttr });

  await lastRecallBtn.click();
  await page.locator('#messages article.assistant').last().locator('.recall-content').getByText('离线缓存').waitFor();
  await page.locator('#messages article.assistant').last().locator('.recall-content button.recall-item').click();
  await page.locator('.recall-detail-card').getByText('原生加密详情正文').waitFor();
  await page.keyboard.press('Escape');
  report.recallChecks.push('native_offline_cached_compare_and_detail');

  await page.evaluate(({ cidVal, agentIdVal, gidVal }) => {
    window.YanlanRecallPanels.clearPrivateState();
    window.__mockRecallState = 'locked';
    window.YanlanRecallPanels.configure({
      isCurrent: () => true,
      scope: (a) => ({ cid: cidVal, gid: a.dataset.generation || gidVal, mid: a.dataset.message, agentId: agentIdVal, pending: false, reasoning: false }),
      animate: window.__benchAnimateShell,
    });
  }, { cidVal: longConv.id, agentIdVal: actor.id, gidVal: lastGenAttr });
  await lastRecallBtn.click();
  await page.locator('#messages article.assistant').last().locator('.recall-content').getByText('本地资料已锁定').waitFor();
  report.recallChecks.push('native_locked_fail_closed');

  // Verify Rotation Detail UI + manual trigger + retry button + multi-viewport (360/390/430)
  const failedId = ulid();
  await pool.query(
    `INSERT INTO rotation_task_v1(id, agent_id, conversation_id, mode, trigger_epoch_key, status, stage, error_code, snapshot, finished_at)
     VALUES($1, $2, $3, 'auto', 'epoch-fixture-failed', 'failed', 'validating_completion', 'tool_error', '{"auto_v1":true,"model":"fixture-model"}'::jsonb, now())`,
    [failedId, actor.id, longConv.id],
  );
  await page.evaluate(() => { window.YanlanNative = undefined; });
  await page.goto(base);
  await page.locator('#yl-splash').waitFor({ state: 'detached' });
  if (!await page.locator('.home').count()) {
    const homeBtn = page.locator('[data-action=home]').first();
    if (await homeBtn.count()) await homeBtn.click();
    else await page.locator('header [data-action="back"]').click();
  }
  await page.locator('.home').waitFor();
  await page.locator('.home-carousel').evaluate((el) => {
    const b = el.querySelector('[data-shortcut=partners]');
    el.scrollTo({ left: ([...el.children].indexOf(b) * el.clientWidth) / 3, behavior: 'instant' });
  });
  await page.waitForFunction(() => document.querySelector('[data-shortcut=partners]')?.getAttribute('aria-current') === 'true');
  await page.waitForTimeout(200);
  await page.locator('[data-shortcut=partners]').click();
  await page.locator(`[data-action=partner][data-id="${actor.id}"]`).first().click();
  await page.locator('[data-action=local-tools]').click();
  await page.getByRole('button', { name: '上下文轮换', exact: true }).waitFor();
  await page.getByRole('button', { name: '上下文轮换', exact: true }).click();
  await page.getByRole('button', { name: '立即轮换', exact: true }).waitFor();
  for (const w of [360, 390, 430]) {
    await page.setViewportSize({ width: w, height: 800 });
    const box = await page.getByRole('button', { name: '立即轮换', exact: true }).boundingBox();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.ok(box && box.height >= 44, `button min-height >= 44 at ${w}`);
    assert.equal(overflow, false, `no overflow at ${w}`);
    report.rotationUiChecks.push(`viewport_${w}_ok`);
  }
  const recentFold = page.locator('details.paper-fold', { has: page.locator('summary', { hasText: '最近整理' }) });
  if (!(await recentFold.evaluate((el) => el.open))) {
    await recentFold.locator('summary').first().click();
  }
  const runSummary = page.locator('.rotation-run summary').first();
  await runSummary.waitFor();
  await runSummary.click();
  await page.getByRole('button', { name: '重新轮换', exact: true }).waitFor();
  const retryBox = await page.getByRole('button', { name: '重新轮换', exact: true }).boundingBox();
  assert.ok(retryBox && retryBox.height >= 44, 'retry button min-height >= 44');
  report.rotationUiChecks.push('retry_button_visible_on_failed');
  await page.screenshot({ path: `${out}/rotation-detail-390.png` });

  assert.equal(report.pageErrors.length, 0, JSON.stringify(report.pageErrors));
  await writeFile(`${out}/benchmark-report.json`, JSON.stringify(report, null, 2));
  console.log('BENCHMARK_REPORT', JSON.stringify(report));
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await app?.close();
  await pool.end();
  await admin.query('DROP DATABASE ' + pg.escapeIdentifier(dbName));
  await admin.end();
  await rm(dir, { recursive: true, force: true });
}
