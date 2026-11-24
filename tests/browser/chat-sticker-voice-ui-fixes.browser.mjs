import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { sql } from 'drizzle-orm';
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
  GenerationRepository,
  MessageRepository,
  GenerationMessageLinkRepository,
} from '../../dist/repository/index.js';
import { DeviceSessionService } from '../../dist/auth/device-session.js';
import { RuntimeRegistry } from '../../dist/runtime/registry.js';
import { OpenRouterRuntime } from '../../dist/runtime/openrouter/runtime.js';
import { VoiceService } from '../../dist/tts/service.js';
import { makeConnectedServer } from '../../ui/diary/serve.mjs';
import { ulid } from '../../dist/types/ulid.js';

const seed = new URL(process.env.TEST_DATABASE_URL || '');
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, '127.0.0.1');

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = 'yanlan_ui_fixes_' + randomBytes(4).toString('hex') + '_test';
await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(dbName));
seed.pathname = '/' + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp('/tmp/yanlan-ui-fixes-browser-');
const out = process.env.EVIDENCE_DIR || '/tmp/yanlan-ui-fixes-evidence';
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

// Minimal valid WAV audio for user voice attachment
function makeWav(seconds = 2) {
  const sampleRate = 8000;
  const numSamples = sampleRate * seconds;
  const buf = Buffer.alloc(44 + numSamples);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(numSamples, 40);
  buf.fill(128, 44);
  return buf;
}

const mp3Frame = Buffer.alloc(417);
mp3Frame.set([255, 251, 144, 0]);
const mp3 = Buffer.concat(Array.from({ length: 180 }, () => mp3Frame));

let app, server, browser, page;

try {
  await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
  const user = await new UserAccountRepository(db).create({
    username: 'fictional-ui-fixes-owner',
    passwordHash: 'unused',
  });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString('base64'));
  const actor = await new ActorRepository(db).create({
    name: '檐岚',
    slug: 'fictional-ui-fixes-partner',
  });
  await new AgentProfileRepository(db).upsert({
    agentId: actor.id,
    systemPrompt: '虚构伙伴',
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

  const ttsConn = await connService.create({
    provider: 'elevenlabs',
    name: '虚构语音连接',
    apiKey: 'fictional-tts-key',
    enabled: true,
  });
  const voice = new VoiceService(db, connService, dir + '/voice', () => {}, {
    fetchImpl: async () => new Response(mp3, { headers: { 'content-type': 'audio/mpeg' } }),
  });
  await voice.save(actor.id, { connection_id: ttsConn.id, voice_id: 'fictional-voice', version: 0 });

  const conv = await new ConversationRepository(db).create({
    agentId: actor.id,
    title: '综合 UI 验收页',
  });

  // Seed 1 assistant TTS voice message
  const ttsGenId = ulid();
  const ttsMsgId = ulid();
  const ttsSnapshot = {
    runtime_type: 'openai-compatible',
    model: 'fixture-model',
    params: {},
    capabilities: {},
    voice: await voice.freeze(actor.id),
  };
  await new GenerationRepository(db).create({
    id: ttsGenId,
    agentId: actor.id,
    conversationId: conv.id,
    status: 'completed',
    runtimeSnapshot: ttsSnapshot,
    systemPromptSnapshot: 'fictional',
  });
  await new MessageRepository(db).create({
    id: ttsMsgId,
    agentId: actor.id,
    conversationId: conv.id,
    conversationSeq: 1,
    role: 'assistant',
    authorKind: 'ai',
    contentType: 'text',
    content: '',
    status: 'complete',
  });
  await db.transaction(async (tx) => {
    const res = await voice.write(tx, ttsGenId, ttsMsgId, ttsSnapshot, '[voice]这是助手发来的语音测试内容。[/voice]', true);
    await tx.execute(sql`UPDATE message SET content = ${res.content} WHERE id = ${ttsMsgId}`);
  });
  await new GenerationMessageLinkRepository(db).create({
    generationId: ttsGenId,
    messageId: ttsMsgId,
    direction: 'output',
    seqInGeneration: 1,
    isTrigger: false,
    roleSnapshot: 'assistant',
    contentSnapshot: '助手语音',
  });
  await voice.tick();

  const registry = new RuntimeRegistry().register('openai-compatible', () =>
    new OpenRouterRuntime({
      apiKey: 'fictional',
      runtimeIdentity: 'openai-compatible',
      baseUrl: 'https://fixture.example/v1',
      fetchImpl: async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '收到啦<表情：开心>[voice]虚构语音[/voice]再见<表情：开心>' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    }),
  );

  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    runtimeRegistry: registry,
    config: loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: dir + '/avatars',
    }),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const backendPort = app.server.address().port;
  server = makeConnectedServer({ backendPort });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;

  const cookieHeader = `yanlan_session=${session.token}`;

  // Upload a "开心" sticker
  const stkRes = await app.inject({
    method: 'POST',
    url: '/api/v1/stickers',
    headers: { cookie: cookieHeader },
    payload: {
      data_base64: makePng(0x88).toString('base64'),
      mime_type: 'image/png',
      name: '开心',
    },
  });
  assert.equal(stkRes.statusCode, 201);

  // Create a user voice attachment with ready transcript + tone analysis
  const wav = makeWav(3);
  const browserContextForUpload = await (async () => {
    const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    const ctx = await b.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    });
    await ctx.addCookies([
      { name: 'yanlan_session', value: session.token, url: base, httpOnly: true, sameSite: 'Strict' },
    ]);
    return { b, ctx };
  })();
  browser = browserContextForUpload.b;
  const context = browserContextForUpload.ctx;

  const upVoice = await context.request.post(base + '/api/v1/attachments', {
    multipart: { file: { name: '语音.wav', mimeType: 'audio/wav', buffer: wav } },
    headers: { 'Idempotency-Key': ulid() },
  });
  assert.equal(upVoice.status(), 201);
  const voiceAtt = (await upVoice.json()).attachment;

  await pool.query(
    `UPDATE attachment_derivative
     SET status = 'ready',
         text_content = '这是一段用户发送的语音转文字内容，应当与外观界面的字体大小一致。',
         metadata = $1::jsonb
     WHERE attachment_id = $2 AND kind = 'audio_transcript'`,
    [
      JSON.stringify({
        tone_status: 'available',
        tone: { emotion: '平静温柔', hint: '语速舒缓，带着一点轻松' },
      }),
      voiceAtt.id,
    ],
  );
  const userVoiceMsgId = ulid();
  await new MessageRepository(db).create({
    id: userVoiceMsgId,
    agentId: actor.id,
    conversationId: conv.id,
    conversationSeq: 2,
    role: 'user',
    authorKind: 'user',
    contentType: 'text',
    content: '',
    status: 'complete',
  });
  await pool.query(
    `INSERT INTO message_attachment (id, message_id, attachment_id, ordinal, role, created_at)
     VALUES ($1, $2, $3, 0, 'user', now())`,
    [ulid(), userVoiceMsgId, voiceAtt.id],
  );

  page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // Delay POST /messages briefly so we can capture the exact optimistic "sending" state before server confirms!
  let releaseMessagePost = null;
  let holdNextMessagePost = false;
  await page.route(`**/api/v1/conversations/${conv.id}/messages`, async (route) => {
    if (route.request().method() === 'POST' && holdNextMessagePost) {
      holdNextMessagePost = false;
      await new Promise((resolve) => {
        releaseMessagePost = resolve;
      });
    }
    await route.continue();
  });

  await page.goto(base);
  await page.locator('#app .page, #app .conversation').first().waitFor();
  await page.locator('#yl-splash').waitFor({ state: 'detached' });

  // Open our seeded conversation
  const openChatBtn = page.locator(`[data-action=open-chat][data-id="${conv.id}"]`);
  if (!(await openChatBtn.count())) {
    if (!(await page.locator('.home').count())) {
      await page.locator('[data-action=home]').first().click();
      await page.locator('.home').waitFor();
    }
    await page.locator('.home-carousel').evaluate((el) => {
      const b = el.querySelector('[data-shortcut=chat]');
      el.scrollTo({ left: ([...el.children].indexOf(b) * el.clientWidth) / 3, behavior: 'instant' });
    });
    await page.waitForFunction(
      () => document.querySelector('[data-shortcut=chat]')?.getAttribute('aria-current') === 'true',
    );
    await page.locator('[data-shortcut=chat]').click();
  }
  await openChatBtn.click();
  await page.locator('.user-voice .voice-capsule').first().waitFor();
  await page.locator('.message.assistant .voice-capsule').first().waitFor();

  // =========================================================================
  // A touch swipe scrolls chat history, then stops at its boundary.
  await page.setViewportSize({width:390,height:390});
  const messages = page.locator('.conversation .messages');
  await messages.evaluate(node => { node.scrollTop = 0; });
  const bounds = await messages.boundingBox();
  const touch = await context.newCDPSession(page);
  async function swipeHistory() {
    const x = Math.round(bounds.x + bounds.width / 2);
    const y = Math.round(bounds.y + bounds.height * .8);
    await touch.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x,y}]});
    for(let step=1;step<=6;step++){
      await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y-step*12}]});
    }
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }
  await swipeHistory();
  await page.waitForFunction(()=>document.querySelector('.conversation .messages').scrollTop>0);
  await messages.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await swipeHistory();
  pass('Mobile chat scrolls internally without moving the document at the boundary',
    await page.evaluate(()=>window.scrollY===0 && document.scrollingElement.scrollHeight===innerHeight));
  await touch.detach();
  await page.setViewportSize({width:390,height:844});
  // CHECK 1: User voice bubble alignment with avatar + transcript & tone font sizes + scaling
  // =========================================================================
  await page.locator('.user-voice .voice-transcript-button').click();
  await page.locator('.user-voice-transcript p', { hasText: '这是一段用户发送的语音转文字内容' }).waitFor();

  const voiceChecksByFont = {};
  for (const fontSize of [12, 16, 22]) {
    await page.evaluate((size) => {
      document.documentElement.style.setProperty('--chat-font', size + 'px');
      document.documentElement.style.setProperty('--thought-font', size * 0.78 + 'px');
    }, fontSize);
    await page.waitForTimeout(80);
    const metrics = await page.evaluate(() => {
      const userArt = document.querySelector('article.message.user[data-attachment-only]');
      const avatar = userArt.querySelector('.user-avatar');
      const userCap = userArt.querySelector('.user-voice .voice-capsule');
      const transcriptP = userArt.querySelector('.user-voice-transcript p');
      const toneSmall = userArt.querySelector('.user-voice-transcript small');
      const aiCap = document.querySelector('article.message.assistant .voice-capsule');
      const avRect = avatar.getBoundingClientRect();
      const ucRect = userCap.getBoundingClientRect();
      const acRect = aiCap.getBoundingClientRect();
      return {
        topDelta: Math.abs(ucRect.top - avRect.top),
        avatarTop: avRect.top,
        userCapsuleTop: ucRect.top,
        userCapsuleHeight: ucRect.height,
        userCapsuleWidth: ucRect.width,
        aiCapsuleHeight: acRect.height,
        aiCapsuleWidth: acRect.width,
        transcriptFontSize: parseFloat(getComputedStyle(transcriptP).fontSize),
        toneFontSize: parseFloat(getComputedStyle(toneSmall).fontSize),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    voiceChecksByFont[fontSize] = metrics;
    pass(
      `User voice bubble top is flush with avatar at ${fontSize}px font`,
      metrics.topDelta <= 1.5 && metrics.userCapsuleHeight >= 32,
      JSON.stringify(metrics),
    );
    pass(
      `User voice transcript font equals ${fontSize}px and tone analysis is smaller`,
      Math.abs(metrics.transcriptFontSize - fontSize) <= 0.5 &&
        metrics.toneFontSize < metrics.transcriptFontSize - 1,
      JSON.stringify(metrics),
    );
    pass(`No horizontal overflow at ${fontSize}px font`, !metrics.overflow);
    if (fontSize === 16 || fontSize === 22) {
      await page.screenshot({ path: `${out}/voice-font-${fontSize}-390.png` });
    }
  }

  pass(
    'Both user and assistant voice capsules grow smoothly with appearance font size (12px < 16px < 22px)',
    voiceChecksByFont[12].userCapsuleHeight < voiceChecksByFont[16].userCapsuleHeight &&
      voiceChecksByFont[16].userCapsuleHeight < voiceChecksByFont[22].userCapsuleHeight &&
      voiceChecksByFont[12].aiCapsuleHeight < voiceChecksByFont[16].aiCapsuleHeight &&
      voiceChecksByFont[16].aiCapsuleHeight < voiceChecksByFont[22].aiCapsuleHeight,
    JSON.stringify(voiceChecksByFont),
  );

  // Reset to 16px default font for message newline & sticker checks
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--chat-font', '16px');
    document.documentElement.style.setProperty('--thought-font', 16 * 0.78 + 'px');
  });
  await page.waitForTimeout(50);

  // =========================================================================
  // CHECK 2: Sticker drawer inserts <表情：开心>
  // =========================================================================
  const ta = page.locator('.composer textarea[name="message"]');
  await page.locator('.sticker-toggle').click();
  await page.locator('.sticker-cell:not(.sticker-add-cell)').first().locator('.sticker-pick').waitFor();
  await ta.fill('123\n456\n');
  await page.locator('.sticker-cell:not(.sticker-add-cell)').first().locator('.sticker-pick').click();
  const draftAfterSticker = await ta.inputValue();
  pass(
    'Sticker drawer inserts <表情：开心> syntax',
    draftAfterSticker === '123\n456\n<表情：开心>',
    draftAfterSticker,
  );
  await ta.fill('123\n456\n<表情：开心>\n789');
  await page.locator('.sticker-toggle').click();

  // =========================================================================
  // CHECK 3: Optimistic sending vs formal confirmed user message layout & newline parity
  // =========================================================================
  holdNextMessagePost = true;
  await page.locator('.composer button.send').click();
  await page.waitForFunction(() => Boolean(document.querySelector('article.message.user[data-message^="sending-"]')));
  await page.waitForTimeout(100);

  const measureLastUserMessage = () =>
    page.evaluate(() => {
      const arts = [...document.querySelectorAll('article.message.user')];
      const art = arts.at(-1);
      const body = art.querySelector(':scope > .message-text');
      const segs = [...body.children];
      const measureEl = (el) => {
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        const lh = parseFloat(cs.lineHeight);
        return {
          cls: el.className,
          kind: el.dataset.segmentKind || 'plain',
          text: el.textContent,
          hasP: Boolean(el.querySelector('p')),
          hasBr: Boolean(el.querySelector('br')),
          height: Math.round(rect.height * 10) / 10,
          contentLines: Math.round(((rect.height - padV) / lh) * 10) / 10,
        };
      };
      return {
        id: art.dataset.message,
        meta: art.querySelector('.user-message-meta')?.textContent || '',
        hasStickerClass: body.classList.contains('has-sticker-segments'),
        bodyText: body.textContent,
        bodyHeight: Math.round(body.getBoundingClientRect().height * 10) / 10,
        segments: segs.length ? segs.map(measureEl) : [measureEl(body)],
      };
    });

  const optimisticMixed = await measureLastUserMessage();
  await page.screenshot({ path: `${out}/optimistic-mixed-390.png` });

  // Release POST /messages and wait for completion
  releaseMessagePost();
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), conv.id);
  await page.waitForTimeout(250);

  const formalMixed = await measureLastUserMessage();
  await page.screenshot({ path: `${out}/formal-mixed-390.png` });

  pass(
    'Mixed message optimistic preview matches formal message (exact 2 lines for "123\\n456", 1 line for "789", no <p>/<br>, no trailing blank line)',
    optimisticMixed.hasStickerClass &&
      formalMixed.hasStickerClass &&
      optimisticMixed.segments.length === 3 &&
      formalMixed.segments.length === 3 &&
      optimisticMixed.segments[0].text === '123\n456' &&
      formalMixed.segments[0].text === '123\n456' &&
      !optimisticMixed.segments[0].hasP &&
      !formalMixed.segments[0].hasP &&
      !optimisticMixed.segments[0].hasBr &&
      !formalMixed.segments[0].hasBr &&
      optimisticMixed.segments[0].contentLines === 2 &&
      formalMixed.segments[0].contentLines === 2 &&
      optimisticMixed.segments[2].text === '789' &&
      formalMixed.segments[2].text === '789' &&
      optimisticMixed.segments[2].contentLines === 1 &&
      formalMixed.segments[2].contentLines === 1 &&
      Math.abs(optimisticMixed.segments[0].height - formalMixed.segments[0].height) <= 1 &&
      Math.abs(optimisticMixed.segments[2].height - formalMixed.segments[2].height) <= 1 &&
      !formalMixed.meta.includes('发送中'),
    JSON.stringify({ optimisticMixed, formalMixed }),
  );

  // Also test plain single-line "123" and multiline "第一行\n第二行"
  holdNextMessagePost = true;
  await ta.fill('123');
  await page.locator('.composer button.send').click();
  await page.waitForFunction(() => Boolean(document.querySelector('article.message.user[data-message^="sending-"]')));
  await page.waitForTimeout(80);
  const optimisticPlain123 = await measureLastUserMessage();
  releaseMessagePost();
  await page.waitForFunction((cId) => !window.YanlanDiaryLive.flowRunning(cId), conv.id);
  await page.waitForTimeout(200);
  const formalPlain123 = await measureLastUserMessage();

  pass(
    'Plain "123" renders as exact 1 line with zero trailing blank line (optimistic === formal)',
    optimisticPlain123.segments[0].text === '123' &&
      formalPlain123.segments[0].text === '123' &&
      optimisticPlain123.segments[0].contentLines === 1 &&
      formalPlain123.segments[0].contentLines === 1 &&
      Math.abs(optimisticPlain123.segments[0].height - formalPlain123.segments[0].height) <= 1,
    JSON.stringify({ optimisticPlain123, formalPlain123 }),
  );

  const mixedReply = page.locator('article.message.assistant').filter({hasText:'收到啦'}).last();
  async function checkMixedReply(label) {
    await mixedReply.locator('.message-sticker-image').nth(1).waitFor();
    const media = await mixedReply.locator('.message-sticker-image,.voice-capsule').evaluateAll(nodes => nodes.map(n => n.tagName));
    pass(label, JSON.stringify(media) === JSON.stringify(['IMG','BUTTON','IMG']));
  }
  await checkMixedReply('Live model reply renders both stickers around the pending voice capsule');
  const capsule = mixedReply.locator('.voice-capsule');
  assert.equal(await capsule.isDisabled(), true);
  await voice.tick();
  await page.waitForFunction(() => {
    const reply = [...document.querySelectorAll('article.message.assistant')].filter(n => n.textContent.includes('收到啦')).at(-1);
    return reply?.querySelector('.voice-capsule:enabled');
  });
  await checkMixedReply('Voice polling preserves both images after audio becomes playable');

  // Reload page and confirm persistence & identical rendering after hydration
  await page.reload();
  await page.locator('article.message.user .user-bubble-segment').first().waitFor();
  const afterReload = await page.evaluate(() => {
    const userArts = [...document.querySelectorAll('article.message.user')];
    const mixed = userArts.find((a) => a.querySelector('.has-sticker-segments'));
    const segs = [...mixed.querySelectorAll('.user-bubble-segment')];
    const calcLines = (el) => {
      const cs = getComputedStyle(el);
      const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      return Math.round(((el.getBoundingClientRect().height - padV) / parseFloat(cs.lineHeight)) * 10) / 10;
    };
    return {
      seg0Text: segs[0]?.textContent,
      seg0Lines: calcLines(segs[0]),
      seg0HasP: Boolean(segs[0]?.querySelector('p')),
      seg1Text: segs[1]?.textContent,
      seg1Lines: calcLines(segs[1]),
      seg1HasP: Boolean(segs[1]?.querySelector('p')),
    };
  });
  pass(
    'Reload hydration preserves exact 2 lines & 1 line without markdown <p> or trailing newline',
    afterReload.seg0Text === '123\n456' &&
      afterReload.seg0Lines === 2 &&
      !afterReload.seg0HasP &&
      afterReload.seg1Text === '789' &&
      afterReload.seg1Lines === 1 &&
      !afterReload.seg1HasP,
    JSON.stringify(afterReload),
  );

  await checkMixedReply('Reloaded model reply keeps both stickers around its voice capsule');

  // Responsive viewport checks: 360 / 390 / 430 / 1024px
  for (const width of [360, 390, 430, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(80);
    const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    pass(`Viewport ${width}px has zero horizontal overflow`, noOverflow);
    await page.screenshot({ path: `${out}/chat-${width}.png` });
  }

  pass('Zero browser page errors', pageErrors.length === 0, JSON.stringify(pageErrors));
  await writeFile(`${out}/evidence.json`, JSON.stringify({ checks, voiceChecksByFont, optimisticMixed, formalMixed, optimisticPlain123, formalPlain123, afterReload }, null, 2));
  console.log('ALL CHECKS PASSED:', checks.length);
} catch (err) {
  await page?.screenshot({ path: `${out}/failure.png` }).catch(() => {});
  throw err;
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
