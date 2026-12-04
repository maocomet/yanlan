import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { DeviceSessionService } from '../src/auth/device-session.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { loadConfig } from '../src/config/load.js';
import { KiroProcessManager } from '../src/kiro-acp/index.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import {
  ActorRepository, AgentProfileRepository, ConversationRepository, DeviceSessionRepository,
  GenerationRepository, ProviderConnectionRepository, RuntimeConfigRepository, UserAccountRepository,
} from '../src/repository/index.js';
import { ReadingService } from '../src/reading/service.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp, getReadingRunner, getRotationRunner, getWakeupRunner } from '../src/server/app.js';
import { currentEpoch } from '../src/rotation/epoch.js';
import { packageFiles } from '../src/skills/package.js';
import { SkillService } from '../src/skills/service.js';
import { VoiceService } from '../src/tts/service.js';
import { ulid } from '../src/types/ulid.js';
import { DEFAULT_CONFIG } from '../src/wakeup/schedule.js';
import { WakeupService } from '../src/wakeup/service.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { skillDocument } from './helpers/skill-zip.js';
import { fictionalWav } from './helpers/voice-fixture.js';

let t: TestDb;
let app: ReturnType<typeof buildApp>;
let dir: string;
let cookie: string;
let owner: string;
let agent: string;
let main: string;
let other: string;
let transcript: string;
let manager: KiroProcessManager;
let secrets: InMemorySecretStore;
const asrCalls: string[] = [];
const wires = async (): Promise<{ sessionId: string; model: string; text: string }[]> =>
  (await readFile(join(dir, 'mock-companion-wire.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

beforeAll(async () => { t = await createTestDb(resolveTestDatabaseUrl()!); });
afterAll(async () => { await t?.pool.end(); });
beforeEach(async () => {
  await t.truncateAll();
  dir = await mkdtemp(join(tmpdir(), 'kiro-p3-fixture-'));
  await writeFile(join(dir, 'mock-companion.json'), '{}');
  asrCalls.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

async function setup(enabled = true) {
  owner = (await new UserAccountRepository(t.db).create({ username: 'fictional-p3', passwordHash: 'fixture' })).id;
  cookie = 'yanlan_session=' + (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(owner, {})).token;
  const actors = new ActorRepository(t.db), conversations = new ConversationRepository(t.db);
  agent = (await actors.create({ slug: 'kiro-p3-fixture', name: '虚构伙伴甲' })).id;
  await new AgentProfileRepository(t.db).upsert({
    agentId: agent, systemPrompt: '合成测试人设：只处理虚构情景。', userManaged: { configuration_state: 'ready' },
  });
  await new RuntimeConfigRepository(t.db).create({
    agentId: agent, runtimeType: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true },
  });
  await new ManagedMemoryService(t.db).saveSettings(agent, { memory: 'managed', tools: {} });
  main = (await conversations.create({ agentId: agent, title: '虚构甲框' })).id;
  other = (await conversations.create({ agentId: agent, title: '虚构乙框' })).id;
  manager = new KiroProcessManager({
    enabled: true, toolsEnabled: true, memoryEnabled: true, rotationEnabled: true,
    binaryPath: process.execPath, binaryArgs: [resolve('tests/helpers/kiro-mock-acp.mjs')],
    homeDir: dir, dataDir: join(dir, 'data'), workspaceRoot: join(dir, 'workspaces'),
  });
  secrets = new InMemorySecretStore(Buffer.alloc(32, 7).toString('base64'));
  app = buildApp({
    db: t.db, logger: false, secretStore: secrets, kiroProcessManager: manager,
    voiceInputTransport: {
      ears: { url: 'https://ears.fixture.example', token: 'fixture', protocol: 'authenticated-adapter' },
      fetchImpl: async () => {
        asrCalls.push(transcript);
        return Response.json({ accepted: true, text: transcript, inference: { emotion: '轻松', hint: '自然语调', confidence: 0.91 } });
      },
    },
    config: loadConfig({
      NODE_ENV: 'test', LOG_LEVEL: 'silent', KIRO_CLI_COMPANION_ENABLED: String(enabled),
      YANLAN_READING_ENABLED: 'true', YANLAN_ATTACHMENT_DIR: join(dir, 'attachments'),
      AVATAR_DATA_DIR: join(dir, 'avatars'),
    }),
  });
}

async function request(method: 'GET' | 'POST' | 'PUT', path: string, payload?: object, status?: number) {
  const response = await app.inject({ method, url: '/api/v1' + path, headers: { cookie }, payload });
  if (status) expect(response.statusCode, response.body).toBe(status);
  else expect(response.statusCode, response.body).toBeLessThan(400);
  return response.json();
}

async function terminal(generationId: string, status = 'completed') {
  const generations = new GenerationRepository(t.db);
  await expect.poll(async () => (await generations.findById(generationId))?.status, { timeout: 12000 })
    .toBe(status);
  return (await generations.findById(generationId))!;
}

async function send(cid: string, text: string) {
  const { message } = await request('POST', `/conversations/${cid}/messages`, { content: text });
  const { generation } = await request('POST', `/conversations/${cid}/generations`, { message_ids: [message.id] });
  return terminal(generation.generation_id);
}

async function fixturesForBook(enabled = true) {
  const reading = new ReadingService(t.db, true, enabled);
  const book = await reading.import(owner, Buffer.from('这里是合成的第一段。\n\n合成第二段-BYTES-P3。'), 'fixture.txt');
  await reading.grant(owner, String(book.id), agent, true);
  await reading.bind(owner, agent, { conversation_id: main });
  return { book: String(book.id), reading };
}

it('keeps companion operations closed by default with ordinary Kiro chat still working', async () => {
  await setup(false);
  expect(await request('GET', '/kiro-cli/status')).toMatchObject({ enabled: true, companion_enabled: false });
  const { book } = await fixturesForBook(false);
  await request('POST', `/conversations/${main}/calls`, { operation_key: 'gate-call' }, 400);
  await request('POST', '/reading/rooms', { book_id: book, agent_ids: [agent], operation_key: 'gate-room' }, 400);
  await request('POST', `/agents/${agent}/wakeups`, { config: { ...DEFAULT_CONFIG, conversation_id: main, enabled: true } }, 400);
  const normal = await send(main, 'gate ordinary chat');
  expect((normal.runtimeSnapshot as RuntimeSnapshot).reading).toBeUndefined();
  expect(await wires()).toHaveLength(1);
});

it('uses the actual ACP stream for split TTS and sticker tags and persists one voice job', async () => {
  await setup();
  expect(await request('GET', '/kiro-cli/status')).toMatchObject({ enabled: true, companion_enabled: true });
  const providerRepo = new ProviderConnectionRepository(t.db);
  const provider = await providerRepo.create({
    provider: 'fish-audio', name: 'fixture voice', baseUrl: 'https://api.fish.audio/v1',
    keyRef: 'fixture-p3-voice', apiKeyCiphertext: Buffer.from(await secrets.encrypt('fixture')),
  });
  const voice = new VoiceService(t.db, new ProviderConnectionSecretService(providerRepo, secrets), join(dir, 'voice'));
  await voice.save(agent, { version: 0, connection_id: provider.id, voice_id: 'fixture-voice' });
  const sticker = ulid();
  await t.pool.query(`INSERT INTO sticker_asset_v1(id,owner_user_id,name,normalized_name,mime_type,size_bytes,width,height,sha256,storage_key)
     VALUES($1,$2,'开心','开心','image/png',1,1,1,'fixture','fixture.png')`, [sticker, owner]);

  const gen = await send(main, '[p3-mixed-output]');
  expect(gen.systemPromptSnapshot).toContain('[可选语音消息格式]');
  expect(gen.systemPromptSnapshot).toContain('[可选表情包格式]');
  const rows = await t.pool.query(`SELECT v.plain_text,v.segments,j.source_text,j.status
    FROM voice_message_v1 v JOIN voice_job_v1 j ON j.message_id=v.message_id WHERE v.generation_id=$1`, [gen.id]);
  expect(rows.rows).toMatchObject([{ plain_text: '前语音文字中<表情：开心>后', source_text: '语音文字', status: 'pending' }]);
  const messages = await request('GET', `/conversations/${main}/messages`);
  const answer = messages.items?.find((row: { role: string }) => row.role === 'assistant') ??
    messages.messages?.find((row: { role: string }) => row.role === 'assistant');
  expect(answer?.sticker_segments).toEqual(expect.arrayContaining([expect.objectContaining({ sticker_id: sticker })]));
  expect(answer?.content).not.toContain('[voice]');
  const stream = await t.pool.query(`SELECT payload->>'delta' AS delta FROM generation_event WHERE generation_id=$1 AND event_type='text.delta' ORDER BY seq`, [gen.id]);
  expect(stream.rows.map(row => row.delta).join('')).not.toMatch(/\[\/?voi/);
});

it('joins isolated incremental reading and exactly-once summary delivery to the original chat', async () => {
  await setup();
  const { book, reading } = await fixturesForBook();
  await send(main, '父聊天-P3座标');
  await send(other, '另一聊天-P3隔离');
  await writeFile(join(dir, 'mock-companion.json'), JSON.stringify({
    readingTools: [
      { toolName: 'reading_read', args: { after: 0, limit: 20 } },
      { toolName: 'reading_send_message', args: { content: '书房消息-P3' } },
      { toolName: 'reading_start', args: { book_id: book } },
    ],
  }));
  const room = await request('POST', '/reading/rooms', { book_id: book, agent_ids: [agent], operation_key: 'p3-start-room' });
  const runner = getReadingRunner(app)!;
  await runner.tick();
  const task = (await t.pool.query('SELECT * FROM reading_task_v1 WHERE room_id=$1', [room.id])).rows[0];
  expect(task.status, JSON.stringify({ checkpoint: task.checkpoint, work: (await t.pool.query('SELECT status,error_code,generation_id FROM reading_work_v1 WHERE task_id=$1', [task.id])).rows })).toBe('active');
  expect(task.child_conversation_id).not.toBe(main);
  let frames = await wires();
  expect(frames.at(-1)?.text).toContain('父聊天-P3座标');
  expect(frames.at(-1)?.text).not.toMatch(/另一聊天-P3隔离|BYTES-P3/);
  const calls = (await t.pool.query(`SELECT t.tool_name,t.status FROM tool_call t JOIN generation g ON g.id=t.generation_id
    WHERE g.conversation_id=$1 ORDER BY t.call_seq`, [task.child_conversation_id])).rows;
  expect(calls).toEqual([{ tool_name: 'reading_read', status: 'completed' }, { tool_name: 'reading_send_message', status: 'completed' }]);
  await request('POST', `/reading/rooms/${room.id}/control`, { action: 'pause' });
  await send(main, '读到一半回主聊天');
  expect((await wires()).at(-1)?.text).not.toContain('书房消息-P3');
  await reading.bind(owner, agent, { revision: 1, conversation_id: other, confirm_active: true });
  await request('POST', `/reading/rooms/${room.id}/control`, { action: 'resume' });
  const paragraph = (await reading.book(owner, book)).chapters[0]!.paragraphs[0]!;
  await request('POST', `/reading/books/${book}/notes`, {
    paragraph_id: paragraph.id, fingerprint: paragraph.fingerprint, room_id: room.id,
    kind: 'comment', content: '合成批注-P3', operation_key: 'p3-shared-note',
  });
  await request('POST', `/reading/rooms/${room.id}/send`, { content: '继续共读-P3', operation_key: 'resume-reading' });
  await runner.tick();
  frames = await wires();
  expect(frames.at(-1)?.text).toContain('继续共读-P3');
  expect(frames.at(-1)?.text).toContain('合成批注-P3');
  expect(frames.at(-1)?.text).not.toContain('读到一半回主聊天');
  await request('POST', `/reading/rooms/${room.id}/control`, { action: 'finish' });
  await runner.tick();
  await runner.tick();
  const summaries = await t.pool.query(`SELECT id,conversation_id,content FROM message WHERE source_event->>'kind'='reading_summary'`);
  expect(summaries.rows).toMatchObject([{ conversation_id: main, content: '虚构共读摘要-P3，读过第一段。' }]);

  await send(other, '其他聊天不应收到摘要');
  expect((await wires()).at(-1)?.text).not.toContain('虚构共读摘要-P3');
  const summaryChat = await send(main, '刚才读到哪里');
  expect((await wires()).at(-1)?.text).toContain('虚构共读摘要-P3');
  const records = await t.pool.query(`SELECT generation_id,native_session_id FROM reading_summary_delivery_v1 WHERE message_id=$1`, [summaries.rows[0].id]);
  expect(records.rows).toMatchObject([{ generation_id: summaryChat.id, native_session_id: expect.stringMatching(/^kiro:/) }]);
  await send(main, '再说下一件事 [scenario:compact]');
  expect((await wires()).at(-1)?.text).not.toContain('虚构共读摘要-P3');
  const rebuilt = await send(main, '压缩后的新一轮');
  expect((rebuilt.runtimeSnapshot as RuntimeSnapshot).kiro?.rebuildReason).toBe('context_compacted');
  expect((await wires()).at(-1)?.text).toContain('虚构共读摘要-P3');
  expect((await t.pool.query('SELECT native_session_id FROM reading_summary_delivery_v1 WHERE message_id=$1', [summaries.rows[0].id])).rows)
    .toHaveLength(2);
});

it('runs the fixed scheduler and silent test with isolated bindings and honest native history', async () => {
  await setup();
  const service = new WakeupService(t.db, true), runner = getWakeupRunner(app)!;
  const now = new Date();
  const later = new Date(now.getTime() + 2 * 60000);
  const time = later.toISOString().slice(11, 16);
  const plan = await service.save(agent, owner, { config: {
    ...DEFAULT_CONFIG, conversation_id: other, enabled: true, timezone: 'UTC', mode: 'fixed',
    fixed: { ...DEFAULT_CONFIG.fixed, time }, prompt: 'P3 scheduled nonce',
  } }, undefined, now);
  vi.setSystemTime(new Date(plan.next_at!));
  await runner.tick(new Date(plan.next_at!));
  const scheduled = (await t.pool.query('SELECT * FROM wakeup_run_v1 WHERE plan_id=$1', [plan.id])).rows[0];
  expect(scheduled).toMatchObject({ status: 'sent', source: 'scheduled', conversation_id: other });
  const scheduledWire = (await wires()).at(-1)?.text;
  expect(scheduledWire).toMatch(/YANLAN_WAKEUP_TRIGGER_V1[\s\S]+P3 scheduled nonce/);
  expect(scheduledWire).toContain('[' + new Date(plan.next_at!).toISOString().slice(0, 16).replace('T', ' ') + ']');
  await runner.tick(new Date(plan.next_at!));
  expect((await t.pool.query('SELECT count(*)::int AS n FROM wakeup_run_v1 WHERE plan_id=$1', [plan.id])).rows[0].n).toBe(1);
  const sent = await t.pool.query(`SELECT content FROM message WHERE conversation_id=$1 AND NOT hidden AND source_event->>'kind'='wakeup_trigger'`, [other]);
  expect(sent.rows).toEqual([{ content: '虚构唤醒回复-P3' }]);

  const silent = await service.save(agent, owner, { config: { ...DEFAULT_CONFIG, conversation_id: main, enabled: true, prompt: 'p3-silent' } });
  const testTime = new Date(now.getTime() + 8 * 60000);
  const test = await service.test(agent, silent.id, 'p3-silent-test-operation', testTime);
  vi.setSystemTime(testTime);
  await runner.tick(testTime);
  const settled = await service.run(agent, test.id);
  expect(settled.status, String(settled.reason)).toBe('silent');
  expect((await wires()).at(-1)?.text).toContain('reply with exactly YANLAN_WAKEUP_SILENT');
  expect((await t.pool.query('SELECT id FROM message WHERE conversation_id=$1', [main])).rows).toHaveLength(0);
  const silentOutput = await t.pool.query(
    `SELECT event_type FROM generation_event WHERE generation_id=$1 AND event_type IN ('message.started','text.delta','message.completed')`,
    [settled.generation_id],
  );
  expect(silentOutput.rows).toHaveLength(0);
  const usage = await t.pool.query('SELECT provider,credits FROM generation_usage WHERE generation_id=$1', [settled.generation_id]);
  expect(usage.rows).toMatchObject([{ provider: 'kiro-cli', credits: '0.04' }]);
  await send(main, '甲框的新文字');
  expect((await wires()).at(-1)?.text).not.toContain('虚构唤醒回复-P3');
  await send(other, '乙框的新文字');
  expect((await wires()).at(-1)?.text).toContain('虚构唤醒回复-P3');
  expect((await t.pool.query('SELECT generation_id FROM cc_generation_run')).rows).toHaveLength(0);
});

async function callTurn(callId: string, text: string, interrupt?: object) {
  transcript = text;
  const key = ulid(), boundary = 'p3-' + ulid();
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="candidate_id"\r\n\r\n${key}\r\n`),
    ...(interrupt ? [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="interrupt"\r\n\r\n${JSON.stringify(interrupt)}\r\n`)] : []),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    fictionalWav(), Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const response = await app.inject({
    method: 'POST', url: `/api/v1/calls/${callId}/turns`,
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}`, 'idempotency-key': key },
    payload: Buffer.concat(parts),
  });
  expect(response.statusCode, response.body).toBeLessThan(400);
  return response.json().turn;
}

it('safely aborts a dispatched phone turn on confirmed barge-in and reconstructs heard/unheard context', async () => {
  await setup();
  const skills = new SkillService(t.db);
  const installed = await skills.install(owner,
    packageFiles([{ path: 'SKILL.md', data: Buffer.from(skillDocument('p3-call-rotation', '合成轮换规则。')) }]),
    { type: 'upload' }, 'fixture', '127.0.0.1');
  await skills.grant(owner, agent, installed.skill.id, true, 'fixture', '127.0.0.1');
  await request('PUT', `/agents/${agent}/rotation`, {
    conversation_id: main, skill_id: installed.skill.id, auto_enabled: true, message_interval: 130,
  });
  await send(main, '甲框通话前文字');
  const { call } = await request('POST', `/conversations/${main}/calls`, { operation_key: 'p3-dial' });
  const first = await callTurn(call.call_id, '虚构通话内容 [p3-hold-call] [p3-ignore-cancel]');
  await expect.poll(async () => (await t.pool.query('SELECT speakable_text FROM call_turn_v1 WHERE id=$1', [first.turn_id])).rows[0]?.speakable_text)
    .toContain('尚未播放的句子');
  const continued = await callTurn(call.call_id, '虚构的第二轮插话 [scenario:usage:75]', { turn_id: first.turn_id, played_segment_index: 0 });
  await terminal(first.generation_id, 'aborted');
  await terminal(continued.generation_id);
  expect(asrCalls).toHaveLength(2);
  const frames = await wires();
  expect(frames.at(-2)?.text).toContain('已与你接通实时语音电话');
  expect(frames.at(-1)?.text).toContain('你上一轮语音回复');
  expect(frames.at(-1)?.text).toContain('未听见内容');
  expect(frames.at(-1)?.text).toContain('自然语调');
  expect(frames.at(-1)?.sessionId).not.toBe(frames.at(-2)?.sessionId);
  const cancelled = (await t.pool.query('SELECT status,resolved_session_id FROM kiro_generation_run WHERE generation_id=$1', [first.generation_id])).rows[0];
  expect(cancelled.status).toBe('aborted');
  const rotationRunner = getRotationRunner(app)!;
  const state = async () => (await request('GET', `/calls/${call.call_id}`)).call;
  await expect.poll(async () => (await state()).rotation_deferred).toBe(true);
  await rotationRunner.tick();
  expect(await currentEpoch(t.db, main)).toBeUndefined();
  await request('POST', `/calls/${call.call_id}/hangup`, {});
  await send(main, '挂断后的文字-P3');
  expect((await wires()).at(-1)?.text).toContain('语音电话已挂断结束');
  await expect.poll(async () => (await state()).post_call_text_rounds_completed).toBe(1);
  expect(await currentEpoch(t.db, main)).toBeUndefined();
  await send(main, '挂断后的第二轮普通文字');
  await expect.poll(async () => (await state()).post_call_text_rounds_completed).toBe(2);
  await writeFile(join(dir, 'mock-maintenance-specs.json'), '[]');
  await rotationRunner.tick();
  expect(await currentEpoch(t.db, main)).toBeTruthy();
  expect(await currentEpoch(t.db, other)).toBeUndefined();
  const rebuilt = await send(main, '轮换后的新一轮');
  expect((rebuilt.runtimeSnapshot as RuntimeSnapshot).kiro?.mode).toBe('new');
  expect((await wires()).at(-1)?.text).toContain('挂断后的第二轮普通文字');
});

it('cancels a wake before dispatch when its bound chat sends while the lane is occupied', async () => {
  await setup();
  const service = new WakeupService(t.db, true), runner = getWakeupRunner(app)!;
  const plan = await service.save(agent, owner, { config: {
    ...DEFAULT_CONFIG, conversation_id: main, enabled: true, prompt: '排队中取消-P3',
  } });
  const { message } = await request('POST', `/conversations/${other}/messages`, { content: '占用单路 [p3-hold-call]' });
  const { generation } = await request('POST', `/conversations/${other}/generations`, { message_ids: [message.id] });
  await expect.poll(async () => (await wires().catch(() => [])).length, { timeout: 7000 }).toBe(1);
  const test = await service.test(agent, plan.id, 'p3-wake-foreground');
  const tick = runner.tick();
  try {
    await expect.poll(async () => (await service.run(agent, test.id)).generation_id, { timeout: 7000 }).toBeTruthy();
    const foreground = send(main, '前台用户优先-P3');
    await expect.poll(async () => (await service.run(agent, test.id)).status, { timeout: 7000 }).toBe('cancelled');
    await request('POST', `/generations/${generation.generation_id}/abort`, {});
    await foreground;
    await tick;
    expect((await wires()).map(w => w.text).join('\n')).not.toContain('排队中取消-P3');
    expect((await wires()).at(-1)?.text).toContain('前台用户优先-P3');
    expect((await service.run(agent, test.id)).outbound_started_at).toBeNull();
  } finally {
    await runner.cancel(agent, test.id);
    await tick;
  }
});

it('prioritizes queued foreground ACP work and promptly withdraws a different cancelled waiter', async () => {
  await setup();
  const active = new AbortController(), withdrawn = new AbortController();
  const start = (name: string, prompt: string, background: boolean, signal?: AbortSignal) => manager.runTurn({
    generationId: name, agentId: agent, conversationId: name, model: 'claude-sonnet-4.5',
    mode: 'new', cwd: join(dir, 'workspaces', name), systemPrompt: '合成单路测量',
    promptText: prompt, background, signal,
  });
  const holding = start('holding', '[p3-hold-call]', false, active.signal);
  await expect.poll(async () => (await wires().catch(() => [])).length, { timeout: 7000 }).toBe(1);
  const bg = start('bg', '合成后台等待', true);
  const cancel = start('withdrawn', '不会派发的合成消息', true, withdrawn.signal);
  const fg = start('fg', '超过已排队后台的前台消息', false);
  withdrawn.abort();
  await expect(cancel).rejects.toMatchObject({ kind: 'aborted' });
  active.abort();
  await holding;
  const turns = await Promise.all([fg, bg]);
  console.info('P3 synthetic mock process MiB', turns.map(turn => ({ pss: turn.memoryPssMb, rss: turn.memoryRssMb })));
  const frames = await wires();
  expect(frames.map(frame => frame.text)).toEqual(['[p3-hold-call]', '超过已排队后台的前台消息', '合成后台等待']);
});
