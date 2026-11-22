import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { RuntimeRegistry } from '../../dist/runtime/registry.js';
import { OpenRouterRuntime } from '../../dist/runtime/openrouter/runtime.js';
import { makeConnectedServer } from '../../ui/diary/serve.mjs';

const seed = new URL(process.env.TEST_DATABASE_URL || '');
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, '127.0.0.1');

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = 'yanlan_call_v1_browser_' + randomBytes(4).toString('hex') + '_test';
await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(dbName));
seed.pathname = '/' + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp('/tmp/yanlan-call-v1-browser-');
const out = process.env.EVIDENCE_DIR || '/tmp/yanlan-call-v1-evidence';
await mkdir(out, { recursive: true });

const checks = [];
function pass(name, condition, detail) {
  assert.ok(condition, detail ? `${name}: ${detail}` : name);
  checks.push({ name, status: 'pass' });
  console.log('PASS ' + name);
}

const makePng = (seedByte = 1) =>
  Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63' +
      seedByte.toString(16).padStart(2, '0') +
      '6060f80f000104010018dd8db40000000049454e44ae426082',
    'hex',
  );

let app, server, browser;

try {
  await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });

  const user = await new UserAccountRepository(db).create({
    username: 'fictional-call-v1-owner',
    passwordHash: 'unused',
  });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString('base64'));
  const actor = await new ActorRepository(db).create({
    name: '小岚',
    slug: 'fictional-call-v1-partner',
  });
  await new AgentProfileRepository(db).upsert({
    agentId: actor.id,
    systemPrompt: '你是温暖的伙伴小岚。',
    userManaged: { configuration_state: 'ready' },
  });

  const connService = new ProviderConnectionSecretService(new ProviderConnectionRepository(db), secret);
  const llmConn = await connService.create({
    provider: 'openai-compatible',
    name: '虚构连接',
    baseUrl: 'https://fixture.example/v1',
    apiKey: 'fictional-key',
    enabled: true,
  });
  await new ProviderModelRepository(db).upsertMany(
    llmConn.id,
    [{ modelId: 'fixture-model', contextLength: 32768 }],
    new Date(),
  );
  await new RuntimeConfigRepository(db).create({
    agentId: actor.id,
    runtimeType: 'openai-compatible',
    providerConnectionId: llmConn.id,
    model: 'fixture-model',
    params: {},
    capabilities: { tools: false },
  });

  await new ConversationRepository(db).create({
    agentId: actor.id,
    title: '语音通话验收页',
  });

  let assistantTurnCount = 0;
  const registry = new RuntimeRegistry().register('openai-compatible', () =>
    new OpenRouterRuntime({
      apiKey: 'fictional',
      runtimeIdentity: 'openai-compatible',
      fetchImpl: async () => {
        assistantTurnCount += 1;
        const reply =
          assistantTurnCount === 1
            ? '（微笑）我在听呢！第一句已经说完啦。第二句还在后面。'
            : '收到你的插话啦，那我们聊点别的吧！';
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    }),
  );

  let sttTurnCount = 0;
  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    voiceInputTransport: {
      ears: {
        url: 'https://ears.fixture.example',
        token: 'fake-ears-token',
        protocol: 'authenticated-adapter',
      },
      fetchImpl: async () => {
        sttTurnCount += 1;
        return Response.json({
          accepted: true,
          text: sttTurnCount === 1 ? '喂，小岚听得到吗？' : '我插一句话，换个话题！',
          inference: { emotion: '愉快', hint: '语调轻快', confidence: 0.92 },
        });
      },
    },
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: `${dir}/avatars`,
    }),
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const backendPort = app.server.address().port;
  server = makeConnectedServer({ backendPort });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const frontendPort = server.address().port;
  const baseUrl = `http://127.0.0.1:${frontendPort}`;

  browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ['microphone'],
  });
  await context.addCookies([
    {
      name: 'yanlan_session',
      value: session.token,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('.composer form[data-call-mounted="true"]', { timeout: 15000 });

  // 1. Verify P1 3-button alignment, 44x44 touch targets, and no horizontal overflow across 360 / 390 / 430 / 1024px
  for (const vp of [
    { width: 360, height: 780 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 1024, height: 768 },
  ]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(80);
    const metrics = await page.evaluate(() => {
      const attach = document.querySelector('.composer-tools [data-action="attach"]')?.getBoundingClientRect();
      const sticker = document.querySelector('.composer-tools .sticker-toggle')?.getBoundingClientRect();
      const mic = document.querySelector('.composer-tools .voice-mic')?.getBoundingClientRect();
      const send = document.querySelector('.composer-tools .send')?.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        attach: attach ? { w: attach.width, h: attach.height, top: attach.top } : null,
        sticker: sticker ? { w: sticker.width, h: sticker.height, top: sticker.top, right: sticker.right } : null,
        mic: mic ? { w: mic.width, h: mic.height, top: mic.top, left: mic.left, right: mic.right } : null,
        send: send ? { w: send.width, h: send.height, top: send.top, left: send.left } : null,
      };
    });
    pass(`viewport-${vp.width}-no-overflow`, !metrics.overflow);
    pass(
      `viewport-${vp.width}-equal-44px-buttons`,
      metrics.sticker?.w === 44 &&
        metrics.sticker?.h === 44 &&
        metrics.mic?.w === 44 &&
        metrics.mic?.h === 44 &&
        metrics.send?.w === 44 &&
        metrics.send?.h === 44 &&
        Math.abs(metrics.sticker.top - metrics.mic.top) <= 1 &&
        Math.abs(metrics.mic.top - metrics.send.top) <= 1,
      JSON.stringify(metrics),
    );
  }

  await page.setViewportSize({ width: 390, height: 844 });

  // 2. Verify Cat Paw default state when empty, and dynamic switching on typing & clearing
  const initialMode = await page.getAttribute('.composer button.send', 'data-mode');
  const initialLabel = await page.getAttribute('.composer button.send', 'aria-label');
  const hasPawSvg = await page.locator('.composer button.send svg').count();
  pass('p1-empty-shows-cat-paw', initialMode === 'paw' && initialLabel === '更多功能' && hasPawSvg === 1);

  // Clicking Cat Paw opens integrated function panel with only "通话" entry (never sends empty message)
  await page.click('.composer button.send');
  const panelVisible = await page.locator('#yanlan-composer-more-panel').isVisible();
  const panelItems = await page.locator('#yanlan-composer-more-panel .composer-more-item').count();
  const callBtnLabel = await page.locator('#yanlan-composer-more-panel [data-call-start]').textContent();
  pass('p1-paw-opens-integrated-panel-with-only-call', panelVisible && panelItems === 1 && callBtnLabel?.trim() === '通话');

  await page.screenshot({ path: `${out}/p1-composer-cat-paw-panel.png` });

  // Typing text automatically closes panel and switches button to Send Arrow (↗)
  await page.fill('.composer textarea[name="message"]', '测试输入文字自动切换发送箭头');
  const typingMode = await page.getAttribute('.composer button.send', 'data-mode');
  const typingLabel = await page.getAttribute('.composer button.send', 'aria-label');
  const typingText = await page.textContent('.composer button.send');
  pass('p1-typing-switches-to-send-arrow', typingMode === 'send' && typingLabel === '发送消息' && typingText?.trim() === '↗');

  // Clearing text switches back to Cat Paw
  await page.fill('.composer textarea[name="message"]', '');
  const clearedMode = await page.getAttribute('.composer button.send', 'data-mode');
  pass('p1-clearing-text-restores-cat-paw', clearedMode === 'paw');

  // Uploading an attachment with empty text switches to Send Arrow (↗), and removing it restores Cat Paw
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.click('.composer-tools [data-action="attach"]');
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles({
    name: 'test-photo.png',
    mimeType: 'image/png',
    buffer: makePng(2),
  });
  await page.waitForSelector('.composer .live-uploads span', { timeout: 10000 });
  const attachOnlyMode = await page.getAttribute('.composer button.send', 'data-mode');
  pass('p1-attachment-only-switches-to-send-arrow', attachOnlyMode === 'send');

  await page.click('.composer .live-uploads [data-action="live-remove-attachment"]');
  await page.waitForFunction(() => !document.querySelector('.composer .live-uploads span'));
  const afterRemoveAttachMode = await page.getAttribute('.composer button.send', 'data-mode');
  pass('p1-removing-attachment-restores-cat-paw', afterRemoveAttachMode === 'paw');

  // 3. Open Cat Paw Panel -> Click "通话" -> Verify Hand-Drawn Call Screen UI (call-screen-sketch.png)
  await page.click('.composer button.send');
  await page.waitForSelector('#yanlan-composer-more-panel [data-call-start]:visible');
  await page.click('#yanlan-composer-more-panel [data-call-start]');

  await page.waitForSelector('.yanlan-call-screen:visible', { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const s = document.querySelector('[data-call-status]')?.textContent || '';
      return s.includes('正在聆听');
    },
    { timeout: 10000 },
  );

  const callUiMetrics = await page.evaluate(() => {
    const back = document.querySelector('.call-back-btn')?.getBoundingClientRect();
    const userAv = document.querySelector('.call-avatar-circle.user')?.getBoundingClientRect();
    const partnerAv = document.querySelector('.call-avatar-circle.partner')?.getBoundingClientRect();
    const bridge = document.querySelector('svg.call-heart-bridge')?.getBoundingClientRect();
    const timer = document.querySelector('[data-call-timer]')?.getBoundingClientRect();
    const waveform = document.querySelector('canvas.call-waveform')?.getBoundingClientRect();
    const status = document.querySelector('[data-call-status]')?.getBoundingClientRect();
    const hangup = document.querySelector('.call-hangup-btn')?.getBoundingClientRect();
    return {
      backOk: Boolean(back && back.width >= 44 && back.height >= 44),
      avatarsOk: Boolean(userAv && partnerAv && bridge && userAv.left < bridge.left && bridge.right <= partnerAv.right + 8),
      timerOk: Boolean(timer && timer.top >= userAv.bottom - 4),
      waveformOk: Boolean(waveform && waveform.top >= timer.bottom - 2),
      statusBelowWaveform: Boolean(status && waveform && status.top >= waveform.bottom - 2),
      hangupOk: Boolean(hangup && hangup.width >= 60 && hangup.height >= 60 && hangup.top >= status.bottom),
      statusText: document.querySelector('[data-call-status]')?.textContent?.trim(),
    };
  });
  pass(
    'p2-call-screen-hand-drawn-layout-and-status-below-waveform',
    callUiMetrics.backOk &&
      callUiMetrics.avatarsOk &&
      callUiMetrics.timerOk &&
      callUiMetrics.waveformOk &&
      callUiMetrics.statusBelowWaveform &&
      callUiMetrics.hangupOk,
    JSON.stringify(callUiMetrics),
  );

  await page.screenshot({ path: `${out}/p2-call-screen-active.png` });

  // 4. Submit Call Turn 1 via client WAV encoder -> verify turn completes
  const turn1Outcome = await page.evaluate(async () => {
    window.YanlanCall.setAutoVad(false);
    const samples = new Float32Array(16000);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.25;
    }
    const wavBlob = window.YanlanCall.encodeMonoWav16k([samples], 16000, 0.6);
    const res = await window.YanlanCall.submitAudioBlob(wavBlob, { vadMs: 600 });
    return res;
  });
  pass('p2-call-turn1-submitted', turn1Outcome?.turn?.transcript_text === '喂，小岚听得到吗？');

  // Wait for Turn 1 generation to finish on backend
  await page.waitForFunction(
    () => {
      const s = window.YanlanCall.getActiveSession();
      return s && s.activeTurnStatus && ['speaking', 'completed'].includes(s.activeTurnStatus);
    },
    { timeout: 10000 },
  );

  // 5. Trigger Barge-In Interruption + Submit Turn 2
  const turn2Outcome = await page.evaluate(async () => {
    await window.YanlanCall.triggerBargeIn();
    const samples = new Float32Array(16000);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = Math.sin((2 * Math.PI * 520 * i) / 16000) * 0.25;
    }
    const wavBlob = window.YanlanCall.encodeMonoWav16k([samples], 16000, 0.6);
    return window.YanlanCall.submitAudioBlob(wavBlob, { vadMs: 550 });
  });
  pass('p3-barge-in-turn2-submitted', turn2Outcome?.turn?.transcript_text === '我插一句话，换个话题！');

  // 6. Click bottom Hangup button -> returns to chat view and displays all call messages + （被打断） badge
  await page.click('.call-hangup-btn');
  await page.waitForFunction(() => !document.querySelector('.yanlan-call-screen'), { timeout: 10000 });

  await page.waitForSelector('article.message.user', { timeout: 10000 });
  const chatMessages = await page.evaluate(() => {
    return [...document.querySelectorAll('article.message')].map((a) => ({
      role: a.classList.contains('user') ? 'user' : 'assistant',
      text: a.querySelector('.message-text')?.textContent?.trim() || '',
      hasInterruptedBadge: Boolean(a.querySelector('.call-interrupted-badge')),
    }));
  });
  pass(
    'p3-call-turns-persisted-in-shared-chat-with-interrupted-badge',
    chatMessages.some((m) => m.role === 'user' && m.text.includes('喂，小岚听得到吗？')) &&
      chatMessages.some((m) => m.role === 'assistant' && m.hasInterruptedBadge) &&
      chatMessages.some((m) => m.role === 'user' && m.text.includes('我插一句话，换个话题！')),
    JSON.stringify(chatMessages),
  );

  await page.screenshot({ path: `${out}/p3-chat-after-call-hangup.png` });
  pass('zero-page-errors', pageErrors.length === 0, pageErrors.join('; '));

  console.log(JSON.stringify({ ok: true, checks: checks.length, screenshots: out }));
} finally {
  await browser?.close().catch(() => {});
  if (server) await new Promise((r) => server.close(r)).catch(() => {});
  await app?.close().catch(() => {});
  await pool.end().catch(() => {});
  await admin.query('DROP DATABASE IF EXISTS ' + pg.escapeIdentifier(dbName)).catch(() => {});
  await admin.end().catch(() => {});
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
