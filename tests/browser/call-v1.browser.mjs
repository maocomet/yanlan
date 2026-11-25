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

  // 6. Click Top-Left Back Button (.call-back-btn) -> Minimizes Call into WeChat-style Floating Ball with Timer & Returns to Normal Chat Page
  await page.click('.call-back-btn');
  const minimizedState = await page.evaluate(() => {
    const screen = document.querySelector('.yanlan-call-screen');
    const ball = document.querySelector('.yanlan-call-floating-ball');
    const ballTimer = ball?.querySelector('[data-call-ball-timer]')?.textContent?.trim() || '';
    const chatVisible = Boolean(document.querySelector('#messages') && document.querySelector('.composer'));
    return {
      screenHidden: Boolean(screen && screen.hidden),
      ballVisible: Boolean(ball && !ball.hidden && ball.getBoundingClientRect().width >= 60),
      ballTimerValid: /^\d{2}:\d{2}$/.test(ballTimer),
      chatVisible,
    };
  });
  pass(
    'p3-back-button-minimizes-call-into-floating-ball-with-timer',
    minimizedState.screenHidden &&
      minimizedState.ballVisible &&
      minimizedState.ballTimerValid &&
      minimizedState.chatVisible,
    JSON.stringify(minimizedState),
  );
  await page.screenshot({ path: `${out}/p3-call-minimized-floating-ball.png` });

  // Clicking the Floating Ball restores the full-screen Call Screen
  await page.click('.yanlan-call-floating-ball');
  const restoredState = await page.evaluate(() => {
    const screen = document.querySelector('.yanlan-call-screen');
    const ball = document.querySelector('.yanlan-call-floating-ball');
    return {
      screenVisible: Boolean(screen && !screen.hidden),
      ballHidden: Boolean(ball && ball.hidden),
    };
  });
  pass(
    'p3-clicking-floating-ball-restores-call-screen',
    restoredState.screenVisible && restoredState.ballHidden,
    JSON.stringify(restoredState),
  );

  // 7. Click bottom Hangup button -> IMMEDIATELY returns to normal chat view and removes call screen & ball
  await page.click('.call-hangup-btn');
  const immediateHangupCheck = await page.evaluate(() => ({
    screenCount: document.querySelectorAll('.yanlan-call-screen').length,
    ballCount: document.querySelectorAll('.yanlan-call-floating-ball').length,
    chatVisible: Boolean(document.querySelector('#messages') && document.querySelector('.composer')),
  }));
  pass(
    'p3-hangup-immediately-returns-to-normal-chat',
    immediateHangupCheck.screenCount === 0 &&
      immediateHangupCheck.ballCount === 0 &&
      immediateHangupCheck.chatVisible,
    JSON.stringify(immediateHangupCheck),
  );

  // Wait for background hangup & chat refresh to settle the collapsible Call Bubble
  await page.waitForSelector('article.message.user.call-record-message [data-call-bubble-toggle]', {
    timeout: 10000,
  });

  // Verify User-Initiated Call Bubble is next to user avatar, styled like voice capsule, shows phone icon + duration, and is collapsed by default
  const collapsedBubbleCheck = await page.evaluate(() => {
    const recordArticles = [...document.querySelectorAll('article.call-record-message')];
    const continuationArticles = [...document.querySelectorAll('article.call-turn-continuation')];
    const art = recordArticles[0];
    if (!art) return null;
    const toggle = art.querySelector('[data-call-bubble-toggle]');
    const fold = art.querySelector('[data-call-transcript]');
    const userAvatar = art.querySelector('.user-avatar');
    const toggleRect = toggle?.getBoundingClientRect();
    const avatarRect = userAvatar?.getBoundingClientRect();
    return {
      recordCount: recordArticles.length,
      allContinuationsHidden: continuationArticles.every((a) => a.hidden && getComputedStyle(a).display === 'none'),
      isUserSide: art.classList.contains('user'),
      hasPhoneIcon: Boolean(toggle?.querySelector('.call-bubble-icon svg')),
      durationText: toggle?.querySelector('[data-call-bubble-duration]')?.textContent?.trim() || '',
      ariaExpanded: toggle?.getAttribute('aria-expanded'),
      foldHidden: Boolean(fold && fold.hidden),
      toggleRect: toggleRect ? { left: Math.round(toggleRect.left), right: Math.round(toggleRect.right), top: Math.round(toggleRect.top) } : null,
      avatarRect: avatarRect ? { left: Math.round(avatarRect.left), right: Math.round(avatarRect.right), top: Math.round(avatarRect.top) } : null,
      nextToUserAvatar: Boolean(
        toggleRect &&
          avatarRect &&
          toggleRect.right <= avatarRect.left + 6 &&
          avatarRect.left - toggleRect.right <= 24,
      ),
    };
  });
  pass(
    'p3-user-call-bubble-next-to-user-avatar-and-collapsed-by-default',
    collapsedBubbleCheck &&
      collapsedBubbleCheck.recordCount === 1 &&
      collapsedBubbleCheck.allContinuationsHidden &&
      collapsedBubbleCheck.isUserSide &&
      collapsedBubbleCheck.hasPhoneIcon &&
      /^\d{2}:\d{2}$/.test(collapsedBubbleCheck.durationText) &&
      collapsedBubbleCheck.ariaExpanded === 'false' &&
      collapsedBubbleCheck.foldHidden &&
      collapsedBubbleCheck.nextToUserAvatar,
    JSON.stringify(collapsedBubbleCheck),
  );
  await page.screenshot({ path: `${out}/p3-chat-call-bubble-collapsed.png` });

  // Clicking the Call Bubble expands the call transcript fold showing all dialogue turns + （被打断） badge
  await page.click('article.message.user.call-record-message [data-call-bubble-toggle]');
  const expandedBubbleCheck = await page.evaluate(() => {
    const art = document.querySelector('article.message.user.call-record-message');
    const toggle = art?.querySelector('[data-call-bubble-toggle]');
    const fold = art?.querySelector('[data-call-transcript]');
    const turns = [...(fold?.querySelectorAll('.call-transcript-turn') || [])].map((n) => ({
      text: n.textContent?.trim() || '',
      hasInterruptedBadge: Boolean(n.querySelector('.call-interrupted-badge')),
    }));
    return {
      ariaExpanded: toggle?.getAttribute('aria-expanded'),
      foldVisible: Boolean(fold && !fold.hidden),
      turns,
    };
  });
  pass(
    'p3-clicking-call-bubble-expands-transcript-with-interrupted-badge',
    expandedBubbleCheck.ariaExpanded === 'true' &&
      expandedBubbleCheck.foldVisible &&
      expandedBubbleCheck.turns.some((t) => t.text.includes('喂，小岚听得到吗？')) &&
      expandedBubbleCheck.turns.some((t) => t.hasInterruptedBadge) &&
      expandedBubbleCheck.turns.some((t) => t.text.includes('我插一句话，换个话题！')),
    JSON.stringify(expandedBubbleCheck),
  );
  await page.screenshot({ path: `${out}/p3-chat-call-bubble-expanded.png` });

  // Clicking the Call Bubble again folds it back
  await page.click('article.message.user.call-record-message [data-call-bubble-toggle]');
  const refolded = await page.evaluate(() => {
    const fold = document.querySelector('article.message.user.call-record-message [data-call-transcript]');
    return Boolean(fold && fold.hidden);
  });
  pass('p3-clicking-call-bubble-again-collapses-transcript', refolded);

  // 8. Verify Assistant-Initiated Call renders Call Bubble on the Assistant side next to partner avatar
  const asstBubbleCheck = await page.evaluate(async () => {
    const cid = document.getElementById('messages')?.dataset?.cid;
    const created = await window.YanlanDiaryLive.api(`/conversations/${encodeURIComponent(cid)}/calls`, {
      method: 'POST',
      body: { operation_key: 'browser-asst-call-1', initiated_by: 'assistant' },
    });
    const asstCallId = created.call.call_id;
    await window.YanlanDiaryLive.api(`/calls/${encodeURIComponent(asstCallId)}/hangup`, {
      method: 'POST',
      body: { reason: 'assistant_hangup' },
    });
    await window.YanlanDiaryLive.refreshVisibleChat(cid);
    const asstArt = document.querySelector(
      `article.message.assistant.call-record-message[data-call-id="${asstCallId}"]`,
    );
    const toggle = asstArt?.querySelector('[data-call-bubble-toggle]');
    const fold = asstArt?.querySelector('[data-call-transcript]');
    const partnerAv = asstArt?.querySelector('.message-head .avatar');
    return {
      existsOnAssistantSide: Boolean(asstArt && partnerAv),
      collapsedByDefault: Boolean(toggle?.getAttribute('aria-expanded') === 'false' && fold?.hidden),
      durationText: toggle?.querySelector('[data-call-bubble-duration]')?.textContent?.trim() || '',
    };
  });
  pass(
    'p3-assistant-initiated-call-bubble-renders-on-assistant-side',
    asstBubbleCheck.existsOnAssistantSide &&
      asstBubbleCheck.collapsedByDefault &&
      /^\d{2}:\d{2}$/.test(asstBubbleCheck.durationText),
    JSON.stringify(asstBubbleCheck),
  );

  await page.screenshot({ path: `${out}/p3-chat-after-call-hangup.png` });
  // The Android observer must not acquire a second mic or submit turns while the service owns audio.
  await page.evaluate(()=>{
    window.p4Fixture={starts:0,ends:0,mics:0,state:{}};
    navigator.mediaDevices.getUserMedia=async()=>{window.p4Fixture.mics++;throw Error('duplicate microphone');};
    const f=window.p4Fixture;
    window.YanlanNative={isReady:()=>false,persist:()=>{},onRendered:()=>{},audioCall:{
      permission:async()=>{},
      start:async state=>{f.starts++; f.state={...state,phase:'listening'};},
      state:async()=>f.state,
      end:async()=>{f.ends++;f.state={};}
    }};
  });
  await page.click('.composer button.send');
  await page.click('#yanlan-composer-more-panel [data-call-start]');
  await page.waitForFunction(()=>window.p4Fixture.starts===1);
  await page.click('.call-back-btn');
  await page.evaluate(()=>{window.p4Fixture.state.restore=true;window.p4Fixture.state.phase="assistant_speaking";});
  await page.waitForSelector('.yanlan-call-screen[data-call-phase=assistant_speaking]:visible');
  const fixtureCall=await page.evaluate(()=>window.p4Fixture.state.callId);
  await page.click('.call-hangup-btn');
  await page.waitForFunction(()=>window.p4Fixture.ends===1);
  pass('p4-native-owner-returns-to-same-call-without-WebView-mic',await page.evaluate(()=>window.p4Fixture.starts===1 && window.p4Fixture.mics===0));
  await page.evaluate(async id=>{
    delete window.YanlanNative;
    await window.YanlanDiaryLive.api('/calls/'+id+'/hangup',{method:'POST',body:{reason:'user_hangup'}});
  },fixtureCall);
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
