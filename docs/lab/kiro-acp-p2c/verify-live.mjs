import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTableName, isTable } from 'drizzle-orm';
import pg from 'pg';
import { createDb } from '../../../dist/db/db.js';
import * as schema from '../../../dist/db/schema/index.js';
import { KIRO_MANAGED_BRIDGE_SERVER_NAME, KiroProcessManager } from '../../../dist/kiro-acp/index.js';
import { ManagedMemoryService } from '../../../dist/managed-memory/service.js';
import { MemoryCheckService } from '../../../dist/memory-checkup/service.js';
import { DEFAULTS as CHECKUP_DEFAULTS } from '../../../dist/memory-checkup/types.js';
import { MemoryCheckWorker, checkWorkerRoles } from '../../../dist/memory-checkup/worker.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageRepository,
  ToolCallRepository,
} from '../../../dist/repository/index.js';
import { observeCompleted } from '../../../dist/rotation/auto-trigger.js';
import { currentEpoch } from '../../../dist/rotation/epoch.js';
import { RotationService } from '../../../dist/rotation/service.js';
import { InMemorySecretStore } from '../../../dist/secret/index.js';
import { buildApp, getRotationRunner } from '../../../dist/server/app.js';
import { packageFiles } from '../../../dist/skills/package.js';
import { SkillService } from '../../../dist/skills/service.js';
import { ulid } from '../../../dist/types/ulid.js';

const KIRO_BIN = '/home/ahenonatir18/tools/kiro-cli-p0/install/kirocli/bin/kiro-cli';
const KIRO_HOME = '/home/ahenonatir18/tools/kiro-cli-p0/home';
const KIRO_DATA = '/home/ahenonatir18/tools/kiro-cli-p0/data';
const AUTH = { authorization: 'Bearer test-token' };

function resolveTestDatabaseUrl() {
  return process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
}

async function createTestDb(url) {
  const pool = new pg.Pool({ connectionString: url, max: 5, statement_timeout: 20_000 });
  const { rows } = await pool.query('SELECT current_database() AS db');
  const dbName = String(rows[0]?.db ?? '');
  if (!dbName.includes('_test')) {
    await pool.end();
    throw new Error(`Refusing non-test database: ${dbName}`);
  }
  const tableNames = Object.values(schema)
    .filter((v) => isTable(v))
    .map((v) => getTableName(v));
  return {
    pool,
    db: createDb(pool),
    async truncateAll() {
      await pool.query(`TRUNCATE TABLE ${tableNames.join(', ')} RESTART IDENTITY CASCADE`);
    },
  };
}

async function countRows(pool, table) {
  const { rows } = await pool.query(`SELECT count(*)::text AS count FROM "${table}"`);
  return Number(rows[0]?.count ?? 0);
}

function readProcMemoryMb(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pssKb = Number(raw.match(/^Pss:\s+(\d+)\s+kB/m)?.[1] ?? 0);
    const rssKb = Number(raw.match(/^Rss:\s+(\d+)\s+kB/m)?.[1] ?? 0);
    return {
      pssMb: Number((pssKb / 1024).toFixed(2)),
      rssMb: Number((rssKb / 1024).toFixed(2)),
    };
  } catch {
    return { pssMb: 0, rssMb: 0 };
  }
}

function listMatchingPids(pattern) {
  try {
    const out = execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
    return out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0 && n !== process.pid);
  } catch {
    return [];
  }
}

function dirBytes(dir) {
  try {
    const out = execFileSync('du', ['-sb', dir], { encoding: 'utf8' }).trim();
    return Number(out.split(/\s+/)[0] ?? 0);
  } catch {
    return 0;
  }
}

function sampleProcessGroup() {
  const kiroPids = listMatchingPids('kiro-cli');
  const bridgePids = listMatchingPids('mcp-bridge-main');
  let kiroPssMb = 0;
  let kiroRssMb = 0;
  for (const pid of kiroPids) {
    const m = readProcMemoryMb(pid);
    kiroPssMb += m.pssMb;
    kiroRssMb += m.rssMb;
  }
  let bridgePssMb = 0;
  let bridgeRssMb = 0;
  for (const pid of bridgePids) {
    const m = readProcMemoryMb(pid);
    bridgePssMb += m.pssMb;
    bridgeRssMb += m.rssMb;
  }
  const nodeRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  return {
    at: new Date().toISOString(),
    kiroPids,
    bridgePids,
    kiroPssMb: Number(kiroPssMb.toFixed(2)),
    kiroRssMb: Number(kiroRssMb.toFixed(2)),
    bridgePssMb: Number(bridgePssMb.toFixed(2)),
    bridgeRssMb: Number(bridgeRssMb.toFixed(2)),
    nodeRssMb,
    combinedGroupMb: Number((kiroPssMb + bridgePssMb + nodeRssMb).toFixed(2)),
  };
}

function startFunctionMockHttpServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const content = JSON.stringify({ todo_memory_ids: [] });
      requests.push({ url: req.url, bytes: Buffer.concat(chunks).length });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'fn-mock-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );
    });
  });
  return {
    requests,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}/v1`;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

async function waitTerminal(app, genId, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
    const gen = res.json().generation;
    if (!['pending', 'running', 'streaming'].includes(gen.status)) {
      return gen;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout waiting generation ${genId}`);
}

const dbUrl = resolveTestDatabaseUrl();
if (!dbUrl) {
  throw new Error('TEST_DATABASE_URL / DATABASE_URL missing');
}
if (!existsSync(KIRO_BIN)) {
  throw new Error(`Kiro binary missing at ${KIRO_BIN}`);
}

const tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2c-live-'));
const t = await createTestDb(dbUrl);
await t.truncateAll();

const suffix = `${process.pid}_${Math.random().toString(16).slice(2, 6)}`;
const readerRole = `p2c_live_reader_${suffix}`;
const writerRole = `p2c_live_writer_${suffix}`;
await t.pool.query(`CREATE ROLE ${pg.escapeIdentifier(readerRole)} LOGIN PASSWORD 'fixture-only'`);
await t.pool.query(`CREATE ROLE ${pg.escapeIdentifier(writerRole)} LOGIN PASSWORD 'fixture-only'`);
const owner = String((await t.pool.query('SELECT current_user AS name')).rows[0].name);
execFileSync(
  'psql',
  [dbUrl, '-v', `reader_role=${readerRole}`, '-v', `worker_role=${writerRole}`, '-v', `app_role=${owner}`, '-f', 'ops/memory-checkup/grant-roles.sql'],
  { stdio: 'pipe' },
);
const roleConn = (role) => {
  const u = new URL(dbUrl);
  u.username = role;
  u.password = 'fixture-only';
  return new pg.Pool({ connectionString: u.href, max: 3 });
};
const readerPool = roleConn(readerRole);
const writerPool = roleConn(writerRole);
const readerDb = createDb(readerPool);
const writerDb = createDb(writerPool);

const fnMock = startFunctionMockHttpServer();
const fnMockBaseUrl = await fnMock.start();

const kiroProcessManager = new KiroProcessManager({
  enabled: true,
  toolsEnabled: true,
  memoryEnabled: true,
  rotationEnabled: true,
  binaryPath: KIRO_BIN,
  homeDir: KIRO_HOME,
  dataDir: KIRO_DATA,
  workspaceRoot: join(tempDir, 'ws'),
  idleTimeoutMs: 12_000,
  memoryMaxMb: 1536,
  turnTimeoutMs: 180_000,
});

const secrets = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
const app = buildApp({
  config: {
    host: '127.0.0.1',
    port: 0,
    nodeEnv: 'test',
    logLevel: 'warn',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    avatarDataDir: join(tempDir, 'avatars'),
    attachmentDir: join(tempDir, 'attachments'),
    kiroCliEnabled: true,
    kiroCliToolsEnabled: true,
    kiroCliMemoryEnabled: true,
    kiroCliRotationEnabled: true,
  },
  db: t.db,
  secretStore: secrets,
  logger: false,
  kiroProcessManager,
});

const samples = [];
const peak = {
  kiroPssMb: 0,
  kiroRssMb: 0,
  bridgePssMb: 0,
  bridgeRssMb: 0,
  nodeRssMb: 0,
  combinedGroupMb: 0,
};
const sampler = setInterval(() => {
  const s = sampleProcessGroup();
  samples.push(s);
  peak.kiroPssMb = Math.max(peak.kiroPssMb, s.kiroPssMb);
  peak.kiroRssMb = Math.max(peak.kiroRssMb, s.kiroRssMb);
  peak.bridgePssMb = Math.max(peak.bridgePssMb, s.bridgePssMb);
  peak.bridgeRssMb = Math.max(peak.bridgeRssMb, s.bridgeRssMb);
  peak.nodeRssMb = Math.max(peak.nodeRssMb, s.nodeRssMb);
  peak.combinedGroupMb = Math.max(peak.combinedGroupMb, s.combinedGroupMb);
}, 500);
sampler.unref();

const diskBeforeBytes = dirBytes(KIRO_DATA);

const summary = {
  ranAt: new Date().toISOString(),
  bridgeServerName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
  fnMockBaseUrl,
  turns: [],
  manualRotation: null,
  autoRotation: null,
  midnightTask: null,
  checkupWorker: null,
  haikuComparison: null,
  idleReclaim: null,
  resources: { peak, diskDeltaBytes: 0, sampleCount: 0 },
  isolation: null,
  cleanup: null,
};

try {
  await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    headers: AUTH,
    payload: { username: 'kirop2clive', password: 'TestPassword123!' },
  });
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'kirop2clive', password: 'TestPassword123!' },
  });
  const cookieHeaders = { cookie: loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
  const userId = String((await t.pool.query('SELECT id FROM user_account LIMIT 1')).rows[0].id);

  const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
  assert.equal(statusRes.json().rotation_enabled, true);
  summary.statusCheck = statusRes.json();

  const modelsRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/models', headers: cookieHeaders });
  const modelsCatalog = (modelsRes.json().models ?? []).map((m) => m.id);
  summary.modelsCatalog = modelsCatalog;
  summary.opusAvailable = modelsCatalog.includes('claude-opus-4.5');
  console.log('LIVE_P2C_MODELS', JSON.stringify(modelsCatalog));

  const memorySvc = new ManagedMemoryService(t.db);
  const skillsSvc = new SkillService(t.db);
  const rotationSvc = new RotationService(t.db, skillsSvc, memorySvc);
  rotationSvc.kiroRotationEnabled = () => true;
  rotationSvc.onEpochRotated = async (conversationId) => {
    kiroProcessManager.invalidateConversationSession(conversationId);
  };

  const actor1 = await new ActorRepository(t.db).create({ slug: 'kiro-live-p2c-s1', name: '檐岚P2C验收' });
  await new AgentProfileRepository(t.db).upsert({
    agentId: actor1.id,
    systemPrompt: '你是檐岚。回答必须简短准确，严格基于上下文中真实看到的信息和工具返回，不要编造。',
    userManaged: { configuration_state: 'ready' },
  });
  const conv1 = await new ConversationRepository(t.db).create({ agentId: actor1.id, title: 'P2C Live 主会话' });
  const bindRes = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor1.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
  });
  assert.equal(bindRes.statusCode, 200);
  await app.inject({ method: 'POST', url: `/api/v1/agents/${actor1.id}/configuration/complete`, headers: AUTH, payload: {} });
  await memorySvc.saveSettings(actor1.id, { memory: 'managed', tools: {} });

  const anchors = await memorySvc.anchors(actor1.id);
  for (const a of anchors) {
    await memorySvc.mutate(actor1.id, 'update', {
      id: a.id,
      expected_version: a.version,
      content: `${a.section}: LIVE-P2C-CARD-${a.section}`,
    });
  }
  await memorySvc.mutate(actor1.id, 'create', {
    section: 'AGREEMENTS',
    title: 'P2C固定约定',
    content: 'LIVE-P2C-ALWAYS-9091',
    keywords: ['约定'],
    read_policy: 'ALWAYS',
  });
  await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '金桂灯塔回忆',
    content: '金桂灯塔密码是 LIVE-P2C-RECALL-4488',
    keywords: ['金桂灯塔'],
    read_policy: 'RECALL',
  });

  const installedSkill = await skillsSvc.install(
    userId,
    packageFiles([
      {
        path: 'SKILL.md',
        data: Buffer.from('---\nname: live-p2c-review\ndescription: P2C实测记忆整理指南\n---\n只依据本周期冻结对话生成精简待审核记忆建议。若无新增要点可直接说明无需新增。'),
      },
    ]),
    { type: 'upload' },
    'live-p2c',
    '127.0.0.1',
  );
  await skillsSvc.grant(userId, actor1.id, installedSkill.skill.id, true, 'live-p2c', '127.0.0.1');

  const rotSave = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor1.id}/rotation`,
    headers: cookieHeaders,
    payload: {
      conversation_id: conv1.id,
      skill_id: installedSkill.skill.id,
      enabled: true,
      auto_enabled: true,
      message_interval: 31,
    },
  });
  assert.equal(rotSave.statusCode, 200, rotSave.body);

  async function runTurn(label, convId, promptText, key) {
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content: promptText },
    });
    const startedAt = Date.now();
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': key },
      payload: {},
    });
    assert.equal(gRes.statusCode, 202, `${label} failed: ${gRes.body}`);
    const genId = gRes.json().generation.generation_id;
    const terminal = await waitTerminal(app, genId);
    const totalMs = Date.now() - startedAt;
    const genRow = await new GenerationRepository(t.db).findById(genId);
    const runRow = await new KiroGenerationRunRepository(t.db).findByGeneration(genId);
    const toolCalls = await new ToolCallRepository(t.db).listByGeneration(genId);
    const evts = (
      await t.pool.query("SELECT event_type, created_at FROM generation_event WHERE generation_id=$1 ORDER BY seq LIMIT 30", [genId])
    ).rows;
    const firstDelta = evts.find((e) => e.event_type === 'text.delta');
    const firstTokenMs = firstDelta ? new Date(firstDelta.created_at).getTime() - startedAt : null;
    const msgsRes = await app.inject({ method: 'GET', url: `/api/v1/conversations/${convId}/messages`, headers: AUTH });
    const assistantMsg = [...msgsRes.json().messages]
      .sort((a, b) => a.conversation_seq - b.conversation_seq)
      .filter((m) => m.role === 'assistant')
      .at(-1);
    const rec = {
      label,
      generationId: genId,
      sessionModeUsed: runRow?.sessionMode ?? null,
      resolvedSessionId: runRow?.resolvedSessionId ?? null,
      status: terminal.status,
      credits: terminal.usage?.credits ?? null,
      contextUsagePercent: terminal.usage?.context_usage_percent ?? null,
      firstTokenMs,
      totalMs,
      toolCalls: toolCalls.map((c) => `${c.toolName}:${c.status}`),
      recallTitles: (genRow?.runtimeSnapshot?.memory_recall?.items ?? []).map((i) => `${i.title}(${i.policy})`),
      deduplicatedRecallCount: genRow?.runtimeSnapshot?.memory_recall?.deduplicatedCount ?? 0,
      contextMessageCount: Array.isArray(genRow?.runtimeSnapshot?.context_messages)
        ? genRow.runtimeSnapshot.context_messages.length
        : 0,
      hasPostEpochAlways: String(genRow?.systemPromptSnapshot ?? '').includes('LIVE-P2C-ALWAYS-9091'),
      replyPreview: String(assistantMsg?.content ?? '').slice(0, 180),
    };
    summary.turns.push(rec);
    console.log('LIVE_P2C_TURN', JSON.stringify(rec));
    assert.equal(terminal.status, 'completed', `${label} terminal status=${terminal.status} error=${JSON.stringify(terminal.error)}`);
    return rec;
  }

  // 1. Sonnet 4.5 Turn 1: RECALL + MCP memory_create tool
  const t1 = await runTurn(
    'sonnet_turn1_recall_and_tool',
    conv1.id,
    '请简短完成两件事：1) 说出你看到的“金桂灯塔”验证码和固定约定编号；2) 调用一次 memory_create（section="DAILY", title="实时P2C工具记录", content="LIVE-P2C-TOOL-WRITE", read_policy="MANUAL"），完成后一句话回复。',
    'live-p2c-t1',
  );
  assert.equal(t1.toolCalls.some((x) => x.startsWith('memory_create:completed')), true);
  assert.equal((await memorySvc.search(actor1.id, { query: '实时P2C工具记录' })).length >= 1, true);

  // 2. Real Manual Rotation -> Runner.tick() -> Sonnet 4.5 maintenance -> complete() -> Epoch 1
  const manualRes = await app.inject({
    method: 'POST',
    url: `/api/v1/agents/${actor1.id}/rotation/run`,
    headers: cookieHeaders,
    payload: {},
  });
  assert.equal(manualRes.statusCode, 200, manualRes.body);
  const manualTaskId = String(manualRes.json().task.id);
  await getRotationRunner(app).tick();
  {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const cur = await rotationSvc.task(manualTaskId);
      if (!['queued', 'waiting', 'running'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  const manualTaskRow = await rotationSvc.task(manualTaskId);
  assert.equal(manualTaskRow.status, 'completed', `manual rotation failed: ${JSON.stringify(manualTaskRow)}`);
  const epoch1 = await currentEpoch(t.db, conv1.id);
  assert.equal(epoch1?.ordinal, 1);
  const bindingAfterManual = await new KiroSessionBindingRepository(t.db).findByConversation(conv1.id);
  assert.equal(bindingAfterManual?.status, 'invalidated');
  const pendingReview = (await app.inject({ method: 'GET', url: `/api/v1/agents/${actor1.id}/memory-review`, headers: cookieHeaders })).json();
  for (const p of pendingReview.proposals ?? []) {
    await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${actor1.id}/memory-review/${p.id}/approve`,
      headers: cookieHeaders,
      payload: { expected_version: p.version },
    });
  }
  const manualMaintUsage = (
    await t.pool.query(
      `SELECT u.credits, g.id AS generation_id FROM generation g LEFT JOIN generation_usage u ON u.generation_id=g.id JOIN conversation c ON c.id=g.conversation_id WHERE c.internal_task_id=$1 ORDER BY g.created_at DESC LIMIT 1`,
      [manualTaskId],
    )
  ).rows[0];
  summary.manualRotation = {
    taskId: manualTaskId,
    status: manualTaskRow.status,
    epochId: epoch1.id,
    ordinal: epoch1.ordinal,
    boundaryUserSeq: epoch1.boundary_user_seq,
    proposalCount: (pendingReview.proposals ?? []).length,
    oldBindingStatus: bindingAfterManual?.status,
    maintenanceGenerationId: manualMaintUsage?.generation_id ?? null,
    credits: manualMaintUsage?.credits ?? null,
  };
  console.log('LIVE_P2C_MANUAL_ROTATION', JSON.stringify(summary.manualRotation));

  // 3. Post-epoch continuation turn (new Kiro session + ALWAYS + dedup continuity + tool)
  const t2 = await runTurn(
    'sonnet_turn2_post_epoch',
    conv1.id,
    '这是轮换后的新对话页：请再告诉我金桂灯塔验证码和固定约定编号，并调用一次 memory_search（query="实时P2C工具记录"），一句话汇报结果。',
    'live-p2c-t2',
  );
  assert.equal(t2.sessionModeUsed, 'new');
  assert.notEqual(t2.resolvedSessionId, t1.resolvedSessionId);
  assert.equal(t2.toolCalls.some((x) => x.startsWith('memory_search:completed')), true);
  assert.equal(t2.hasPostEpochAlways, true);

  // 4. Real Auto-triggered Rotation (message_interval = 31) -> observeCompleted -> Runner.tick()
  await new Promise((r) => setTimeout(r, 150));
  const msgRepo = new MessageRepository(t.db);
  const linkRepo = new GenerationMessageLinkRepository(t.db);
  const budgetSnapshot = (await new GenerationRepository(t.db).findById(t2.generationId)).runtimeSnapshot.context_policy.budget;
  for (let i = 0; i < 14; i++) {
    const u = await msgRepo.create({ conversationId: conv1.id, conversationSeq: await msgRepo.nextConversationSeq(conv1.id), authorKind: 'user', role: 'user', content: `合成第${i + 1}轮日常` });
    const a = await msgRepo.create({ conversationId: conv1.id, conversationSeq: await msgRepo.nextConversationSeq(conv1.id), authorKind: 'ai', authorId: actor1.id, role: 'assistant', content: `收到${i + 1}`, status: 'complete' });
    const g = await new GenerationRepository(t.db).create({
      id: ulid(),
      conversationId: conv1.id,
      agentId: actor1.id,
      status: 'completed',
      runtimeSnapshot: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', params: {}, capabilities: { tools: true }, context_policy: { budget: budgetSnapshot, truncatedMessageCount: 0 } },
      systemPromptSnapshot: '',
      createdAt: new Date(),
      finishedAt: new Date(),
    });
    await linkRepo.create({ generationId: g.id, messageId: u.id, direction: 'input', seqInGeneration: 1, roleSnapshot: 'user', contentSnapshot: u.content, isTrigger: true });
    await linkRepo.create({ generationId: g.id, messageId: a.id, direction: 'output', seqInGeneration: 2, roleSnapshot: 'assistant', contentSnapshot: a.content, isTrigger: false });
  }
  const t3 = await runTurn('sonnet_turn3_auto_threshold', conv1.id, '触发自动轮换的合成轮次，请简短回复“已收到”。', 'live-p2c-t3');
  await observeCompleted(rotationSvc, t3.generationId);
  const autoRowBefore = (await t.pool.query("SELECT id, status FROM rotation_task_v1 WHERE agent_id=$1 AND mode='auto' ORDER BY created_at DESC LIMIT 1", [actor1.id])).rows[0];
  assert.ok(autoRowBefore, 'Expected auto rotation task to be enqueued by observeCompleted');
  await getRotationRunner(app).tick();
  {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const cur = await rotationSvc.task(String(autoRowBefore.id));
      if (!['queued', 'waiting', 'running'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const autoRowAfter = await rotationSvc.task(String(autoRowBefore.id));
  assert.equal(autoRowAfter.status, 'completed', `auto rotation failed: ${JSON.stringify(autoRowAfter)}`);
  const epoch2 = await currentEpoch(t.db, conv1.id);
  assert.equal(epoch2?.ordinal, 2);
  summary.autoRotation = {
    taskId: autoRowAfter.id,
    status: autoRowAfter.status,
    epochId: epoch2.id,
    ordinal: epoch2.ordinal,
    boundaryUserSeq: epoch2.boundary_user_seq,
  };
  console.log('LIVE_P2C_AUTO_ROTATION', JSON.stringify(summary.autoRotation));

  // 5. Real MemoryCheckWorker.tick() with restricted roles (Asia/Shanghai clock) -> memory_todo_v2
  await checkWorkerRoles(readerDb, writerDb);
  const oldCheckMem = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: 'P2C待检旧记忆',
    content: '星'.repeat(900),
    read_policy: 'MANUAL',
  });
  await t.pool.query("UPDATE managed_memory SET created_at='2026-10-01T00:00:00Z' WHERE id=$1", [oldCheckMem.id]);
  const checkSvc = new MemoryCheckService(t.db);
  const { next_due_at: _omitDue, ...checkDefaults } = CHECKUP_DEFAULTS;
  void _omitDue;
  const cfgCheck = await checkSvc.config(actor1.id);
  await checkSvc.save(actor1.id, { ...checkDefaults, version: cfgCheck.version, enabled: true, pair_quota: 0 }, new Date('2026-11-02T15:59:00Z'));
  const checkWorker = new MemoryCheckWorker(
    readerDb,
    writerDb,
    async () => ({ text: '{"todo_memory_ids":[]}', finish_reason: 'stop', output_tokens: 1, reasoning_tokens: 0 }),
    () => new Date('2026-11-02T16:05:00Z'),
  );
  await checkWorker.tick();
  const checkRun = (await t.pool.query('SELECT id, target_day::text AS target_day, status FROM memory_check_run_v2 ORDER BY id DESC LIMIT 1')).rows[0];
  const todosAfter = (await checkSvc.list(actor1.id, { limit: 20, status: 'pending' })).items;
  assert.equal(todosAfter.length >= 1, true);
  summary.checkupWorker = {
    runId: checkRun.id,
    targetDay: checkRun.target_day,
    runStatus: checkRun.status,
    generatedTodoIds: todosAfter.map((x) => x.id),
  };
  console.log('LIVE_P2C_CHECKUP_WORKER', JSON.stringify(summary.checkupWorker));

  // 6. Real RotationService.schedule() midnight task (Asia/Shanghai empty day) -> Runner.tick()
  await t.pool.query("UPDATE rotation_config_v1 SET next_target_day='2026-10-21' WHERE agent_id=$1", [actor1.id]);
  await rotationSvc.schedule(new Date('2026-10-22T12:00:00Z'));
  const midRowBefore = (await t.pool.query("SELECT id, status FROM rotation_task_v1 WHERE agent_id=$1 AND mode='midnight' AND target_day='2026-10-21'", [actor1.id])).rows[0];
  assert.ok(midRowBefore, 'Expected midnight task to be scheduled');
  await getRotationRunner(app).tick();
  {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const cur = await rotationSvc.task(String(midRowBefore.id));
      if (!['queued', 'waiting', 'running'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const midRowAfter = await rotationSvc.task(String(midRowBefore.id));
  assert.equal(midRowAfter.status, 'no_new_chat', `midnight failed: ${JSON.stringify(midRowAfter)}`);
  summary.midnightTask = {
    taskId: midRowAfter.id,
    targetDay: midRowAfter.target_day,
    status: midRowAfter.status,
  };
  console.log('LIVE_P2C_MIDNIGHT', JSON.stringify(summary.midnightTask));

  // 7. Haiku 4.5 minimal comparison
  if (modelsCatalog.includes('claude-haiku-4.5')) {
    const actor2 = await new ActorRepository(t.db).create({ slug: 'kiro-live-p2c-haiku', name: '檐岚Haiku对照' });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor2.id,
      systemPrompt: '你是檐岚。只用一句话简洁回答。',
      userManaged: { configuration_state: 'ready' },
    });
    const conv2 = await new ConversationRepository(t.db).create({ agentId: actor2.id, title: 'Haiku对照' });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor2.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-haiku-4.5', capabilities: { tools: false } },
    });
    await app.inject({ method: 'POST', url: `/api/v1/agents/${actor2.id}/configuration/complete`, headers: AUTH, payload: {} });
    const th = await runTurn('haiku_turn_comparison', conv2.id, '请简短回复一句：Haiku 4.5 联调正常。', 'live-p2c-haiku');
    summary.haikuComparison = th;
  }

  // 8. Real idle timeout reclaim verification (idleTimeoutMs = 12_000)
  await new Promise((r) => setTimeout(r, 13_500));
  const afterIdle = sampleProcessGroup();
  summary.idleReclaim = {
    kiroPidsAfterIdle: afterIdle.kiroPids,
    bridgePidsAfterIdle: afterIdle.bridgePids,
    tmpBridgeSocketsAfterIdle: readdirSync(tmpdir()).filter((n) => n.startsWith('kiro-bridge-')),
  };
  assert.equal(afterIdle.kiroPids.length, 0, `Expected kiro-cli idle reclaim, found PIDs ${afterIdle.kiroPids}`);

  summary.isolation = {
    ccBindingRows: await countRows(t.pool, 'cc_session_binding'),
    ccRunRows: await countRows(t.pool, 'cc_generation_run'),
    kiroBindingRows: await countRows(t.pool, 'kiro_session_binding'),
    kiroRunRows: await countRows(t.pool, 'kiro_generation_run'),
  };
  assert.equal(summary.isolation.ccBindingRows, 0);
  assert.equal(summary.isolation.ccRunRows, 0);
} finally {
  clearInterval(sampler);
  await app.close();
  await kiroProcessManager.shutdown();
  await fnMock.stop();
  await readerPool.end();
  await writerPool.end();
  for (const role of [readerRole, writerRole]) {
    await t.pool.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`);
    await t.pool.query(`DROP ROLE ${pg.escapeIdentifier(role)}`);
  }
  await t.pool.end();
  rmSync(tempDir, { recursive: true, force: true });
}

const diskAfterBytes = dirBytes(KIRO_DATA);
summary.resources = {
  peak,
  sampleCount: samples.length,
  diskBeforeBytes,
  diskAfterBytes,
  diskDeltaBytes: diskAfterBytes - diskBeforeBytes,
};

let leftoverProcs = '';
try {
  leftoverProcs = execFileSync('pgrep', ['-af', 'kiro-cli|mcp-bridge-main'], { encoding: 'utf8' }).trim();
} catch {
  leftoverProcs = '';
}
const leftoverSockets = readdirSync(tmpdir()).filter((n) => n.startsWith('kiro-bridge-'));
summary.cleanup = { leftoverProcs, leftoverSockets };
assert.equal(leftoverProcs, '', `Orphan processes left behind: ${leftoverProcs}`);
assert.equal(leftoverSockets.length, 0, `Orphan sockets left behind: ${leftoverSockets.join(', ')}`);

writeFileSync('/tmp/kiro-p2c-live-verify.json', JSON.stringify(summary, null, 2), 'utf8');
console.log('P2C_LIVE_VERIFY_PASSED /tmp/kiro-p2c-live-verify.json');
