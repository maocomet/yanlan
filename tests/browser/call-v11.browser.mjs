import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { chromium } from '@playwright/test';
import { resolve } from 'node:path';
import { KiroProcessManager } from '../../dist/kiro-acp/index.js';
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
import { VoiceService } from '../../dist/tts/service.js';
import { makeConnectedServer } from '../../ui/diary/serve.mjs';

const seed = new URL(process.env.TEST_DATABASE_URL || '');
assert.match(seed.pathname, /_test$/);
assert.equal(seed.hostname, '127.0.0.1');

const admin = new pg.Pool({ connectionString: seed.href });
const dbName = 'yanlan_call_v11_browser_' + randomBytes(4).toString('hex') + '_test';
await admin.query('CREATE DATABASE ' + pg.escapeIdentifier(dbName));
seed.pathname = '/' + dbName;

const pool = new pg.Pool({ connectionString: seed.href });
const db = createDb(pool);
const dir = await mkdtemp('/tmp/yanlan-call-v11-browser-');
const out = process.env.EVIDENCE_DIR || '/tmp/yanlan-call-v11-evidence';
await mkdir(out, { recursive: true });

function makeMp3Frames(count = 6) {
  const frame = Buffer.alloc(417);
  frame.set([255, 251, 144, 0]);
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

const kiroFixture = process.env.KIRO_P3_BROWSER === '1';
const checks = [];
function pass(name, condition, detail) {
  assert.ok(condition, detail ? `${name}: ${detail}` : name);
  checks.push({ name, status: 'pass' });
  console.log('PASS ' + name);
}

let app, server, browser, releaseChunk;

try {
  await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });

  const user = await new UserAccountRepository(db).create({ username: 'v11-browser-owner', passwordHash: 'unused' });
  const session = await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id, {});
  const secret = new InMemorySecretStore(randomBytes(32).toString('base64'));
  const actor = await new ActorRepository(db).create({ name: '小岚', slug: 'v11-browser-partner' });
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
  await new ProviderModelRepository(db).upsertMany(llmConn.id, [{ modelId: 'fixture-model', contextLength: 32768 }], new Date());
  await new RuntimeConfigRepository(db).create({
    agentId: actor.id,
    runtimeType: kiroFixture ? 'kiro-cli' : 'openai-compatible',
    providerConnectionId: kiroFixture ? null : llmConn.id,
    model: kiroFixture ? 'claude-sonnet-4.5' : 'fixture-model',
    params: {},
    capabilities: { tools: false },
  });

  const ttsConn = await connService.create({
    provider: 'elevenlabs',
    name: 'eleven-browser-fixture',
    baseUrl: 'https://api.elevenlabs.io/v1',
    apiKey: 'fake-tts-key',
    enabled: true,
  });
  await new VoiceService(db, connService, `${dir}/voice`, () => {}).save(actor.id, {
    connection_id: ttsConn.id,
    voice_id: 'voice-v11',
    version: 0,
  });

  await new ConversationRepository(db).create({ agentId: actor.id, title: 'V1.1 流式通话浏览验收' });

  const registry = new RuntimeRegistry().register('openai-compatible', () =>
    new OpenRouterRuntime({
      apiKey: 'fictional',
      runtimeIdentity: 'openai-compatible',
      fetchImpl: async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '在呢，我听得很清楚。' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    }),
  );

  if (kiroFixture) await writeFile(`${dir}/mock-companion.json`, JSON.stringify({ callReply: '在呢，我听得很清楚。' }));
  const manager = kiroFixture ? new KiroProcessManager({
    enabled: true, binaryPath: process.execPath, binaryArgs: [resolve('tests/helpers/kiro-mock-acp.mjs')],
    homeDir: dir, dataDir: `${dir}/data`, workspaceRoot: `${dir}/workspaces`,
  }) : undefined;
  const mp3 = makeMp3Frames(8);
  let holdSecondChunk = true;
  const chunkGate = new Promise((r) => { releaseChunk = r; });

  app = buildApp({
    db,
    logger: false,
    secretStore: secret,
    ...(kiroFixture ? { kiroProcessManager: manager } : { runtimeRegistry: registry }),
    voiceInputTransport: {
      ears: { url: 'https://ears.fixture.example', token: 'fake-ears-token', protocol: 'authenticated-adapter' },
      fetchImpl: async () =>
        Response.json({
          accepted: true,
          text: '轻声问候测试',
          inference: { emotion: '轻柔', hint: '轻声', confidence: 0.9 },
        }),
    },
    voiceFetch: async () => {
      const stream = new ReadableStream({
        async start(c) {
          c.enqueue(mp3.subarray(0, 417 * 2));
          if (holdSecondChunk) await chunkGate;
          c.enqueue(mp3.subarray(417 * 2));
          c.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'audio/mpeg' } });
    },
    config: loadConfig({
      NODE_ENV: 'test',
      KIRO_CLI_COMPANION_ENABLED: String(kiroFixture),
      LOG_LEVEL: 'silent',
      YANLAN_ATTACHMENT_DIR: dir,
      AVATAR_DATA_DIR: `${dir}/avatars`,
    }),
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const backendPort = app.server.address().port;
  server = makeConnectedServer({ backendPort });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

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
    { name: 'yanlan_session', value: session.token, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' },
  ]);

  const page = await context.newPage();
  const pageErrors = [];
  const requestedUrls = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => requestedUrls.push(req.url()));

  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('.composer form[data-call-mounted="true"]', { timeout: 15000 });

  // Verify responsive widths 360 / 390 / 430 have no horizontal overflow
  for (const width of [360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    pass(`viewport-${width}-no-overflow`, !overflow);
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // Start call -> uses SSE /events instead of 360ms GET /calls/:id polling
  await page.click('.composer button.send');
  await page.waitForSelector('#yanlan-composer-more-panel [data-call-start]:visible');
  await page.click('#yanlan-composer-more-panel [data-call-start]');
  await page.waitForSelector('.yanlan-call-screen[data-call-phase="listening"]:visible', { timeout: 10000 });

  const sseRequested = requestedUrls.some((u) => /\/api\/v1\/calls\/[^/]+\/events$/.test(new URL(u).pathname));
  pass('v11-pwa-opens-sse-events', sseRequested);

  // Trigger visibilitychange during active call -> must NOT reload full chat history!
  const msgCountBeforeVis = requestedUrls.filter((u) => /\/messages/.test(u)).length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(200);
  const msgCountAfterVis = requestedUrls.filter((u) => /\/messages/.test(u)).length;
  pass('v11-skips-chat-reload-during-active-call', msgCountAfterVis === msgCountBeforeVis);

  // Submit audio blob -> should open /stream BEFORE chunkGate is released!
  await page.evaluate(async () => {
    window.YanlanCall.setAutoVad(false);
    const samples = new Float32Array(16000);
    for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.2;
    const wav = window.YanlanCall.encodeMonoWav16k([samples], 16000, 0.5);
    await window.YanlanCall.submitAudioBlob(wav, { vadMs: 500, vadTailMs: 420 });
  });

  // Wait for progressive /stream request BEFORE releasing chunkGate!
  for (let i = 0; i < 60; i += 1) {
    if (requestedUrls.some((u) => /\/segments\/[^/]+\/stream$/.test(new URL(u).pathname))) break;
    await page.waitForTimeout(50);
  }
  const streamRequestedBeforeComplete = requestedUrls.some((u) =>
    /\/segments\/[^/]+\/stream$/.test(new URL(u).pathname),
  );
  pass('v11-pwa-requests-progressive-stream-before-tts-complete', streamRequestedBeforeComplete);

  holdSecondChunk = false;
  releaseChunk();
  await page.waitForTimeout(600);

  // Hang up cleanly
  await page.click('.call-hangup-btn');
  await page.waitForSelector('article.message.user.call-record-message [data-call-bubble-toggle]', { timeout: 10000 });
  pass('v11-zero-page-errors', pageErrors.length === 0, pageErrors.join('; '));
  if (kiroFixture) {
    const feature = await page.evaluate(async () => (await (await fetch('/api/v1/kiro-cli/status')).json()).companion_enabled);
    pass('p3-kiro-companion-status', feature === true);
    const runs = await pool.query("SELECT r.status FROM kiro_generation_run r JOIN generation g ON g.id=r.generation_id WHERE g.runtime_snapshot ? 'call'");
    pass('p3-kiro-call-native-terminal', runs.rows.length === 1 && runs.rows[0].status === 'completed');
  }

  console.log(JSON.stringify({ ok: true, checks: checks.length }));
} finally {
  releaseChunk?.();
  await browser?.close().catch(() => {});
  if (server) await new Promise((r) => server.close(r)).catch(() => {});
  await app?.close().catch(() => {});
  await pool.end().catch(() => {});
  await admin.query('DROP DATABASE IF EXISTS ' + pg.escapeIdentifier(dbName)).catch(() => {});
  await admin.end().catch(() => {});
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
