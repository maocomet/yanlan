import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KIRO_MANAGED_BRIDGE_SERVER_NAME, KiroProcessManager } from '../../../dist/kiro-acp/index.js';
import { ManagedMemoryService } from '../../../dist/managed-memory/service.js';
import { MemoryCheckService } from '../../../dist/memory-checkup/service.js';
import { localDay, ref } from '../../../dist/memory-checkup/types.js';
import { sources } from '../../../dist/memory-checkup/sources.js';
import { REVIEWER_OUTPUT_POLICY, reviewerConsentFingerprint } from '../../../dist/memory-retrieval/reviewer/budget.js';
import { reviewerRuntime } from '../../../dist/memory-retrieval/reviewer/core.js';
import { RecallReviewerService } from '../../../dist/memory-retrieval/reviewer/service.js';
import { RecallReviewerWorker } from '../../../dist/memory-retrieval/reviewer/worker.js';
import { MemoryRetrievalService } from '../../../dist/memory-retrieval/service.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  ToolCallRepository,
} from '../../../dist/repository/index.js';
import { InMemorySecretStore } from '../../../dist/secret/index.js';
import { OpenRouterRuntime } from '../../../dist/runtime/openrouter/runtime.js';
import { compatibleFetch } from '../../../dist/runtime/openai-compatible/runtime.js';
import { RuntimeRegistry } from '../../../dist/runtime/registry.js';
import pg from 'pg';
import { getTableName, isTable } from 'drizzle-orm';
import { createDb } from '../../../dist/db/db.js';
import * as schema from '../../../dist/db/schema/index.js';
import { buildApp } from '../../../dist/server/app.js';
import { ulid } from '../../../dist/types/ulid.js';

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

const KIRO_BIN = '/home/ahenonatir18/tools/kiro-cli-p0/install/kirocli/bin/kiro-cli';
const KIRO_HOME = '/home/ahenonatir18/tools/kiro-cli-p0/home';
const KIRO_DATA = '/home/ahenonatir18/tools/kiro-cli-p0/data';
const AUTH = { authorization: 'Bearer test-token' };

/**
 * Local OpenAI-compatible HTTP mock used ONLY as the reviewer function model
 * on yanlandev (where production paid API credentials are not stored).
 */
function startReviewerMockHttpServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }

      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `unsupported ${req.url}` }));
        return;
      }

      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const userMsg = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '{}';
      let parsedPrompt = {};
      try {
        parsedPrompt = typeof userMsg === 'string' ? JSON.parse(userMsg) : {};
      } catch {
        parsedPrompt = {};
      }
      const candidateIds = Array.isArray(parsedPrompt.candidates)
        ? parsedPrompt.candidates.map((c) => c.id).filter((id) => typeof id === 'string')
        : [];
      const selected = candidateIds.slice(0, 1);
      requests.push({
        url: req.url,
        model: body.model,
        candidateCount: candidateIds.length,
        selected,
      });

      const content = JSON.stringify({ selected_ids: selected });
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'rev-mock-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'rev-mock-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 45, completion_tokens: 14, total_tokens: 59 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'rev-mock-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 45, completion_tokens: 14, total_tokens: 59 },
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

const tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2b-live-'));
const t = await createTestDb(dbUrl);
await t.truncateAll();

const reviewerHttp = startReviewerMockHttpServer();
const reviewerBaseUrl = await reviewerHttp.start();

const kiroProcessManager = new KiroProcessManager({
  enabled: true,
  toolsEnabled: true,
  memoryEnabled: true,
  binaryPath: KIRO_BIN,
  homeDir: KIRO_HOME,
  dataDir: KIRO_DATA,
  workspaceRoot: join(tempDir, 'ws'),
  idleTimeoutMs: 120_000,
  memoryMaxMb: 1536,
  turnTimeoutMs: 180_000,
});

const secrets = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
const retrieval = new MemoryRetrievalService(t.db, secrets);
const localReviewerRegistry = new RuntimeRegistry();
localReviewerRegistry.register('openai-compatible', (cfg) => {
  const s = cfg;
  return new OpenRouterRuntime({
    apiKey: 'live-rev-secret',
    baseUrl: reviewerBaseUrl,
    model: s.model,
    params: s.params ?? {},
    runtimeIdentity: 'openai-compatible',
    fetchImpl: compatibleFetch(globalThis.fetch, false),
  });
});
const realRevRunner = reviewerRuntime(retrieval, () => localReviewerRegistry);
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
  },
  db: t.db,
  secretStore: secrets,
  logger: false,
  kiroProcessManager,
  memoryReviewerRunner: realRevRunner,
});

const summary = {
  ranAt: new Date().toISOString(),
  bridgeServerName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
  reviewerMockBaseUrl: reviewerBaseUrl,
  turns: [],
  stage1: {},
  stage2: {},
  cleanup: {},
};

try {
  await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    headers: AUTH,
    payload: { username: 'kirop2blive', password: 'TestPassword123!' },
  });
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'kirop2blive', password: 'TestPassword123!' },
  });
  const cookieHeaders = { cookie: loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ') };

  const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
  summary.statusCheck = statusRes.json();
  assert.equal(statusRes.json().enabled, true);
  assert.equal(statusRes.json().tools_enabled, true);
  assert.equal(statusRes.json().memory_enabled, true);

  const modelsRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/models', headers: cookieHeaders });
  const modelsList = (modelsRes.json().models ?? []).map((m) => m.id);
  summary.modelsCatalog = modelsList;
  console.log('LIVE_KIRO_MODELS', JSON.stringify(modelsList));

  const sonnetModel = modelsList.find((id) => id === 'claude-sonnet-4.5') ?? 'claude-sonnet-4.5';
  const haikuModel = modelsList.find((id) => id === 'claude-haiku-4.5');

  const memorySvc = new ManagedMemoryService(t.db);

  async function runTurn(label, convId, promptText, key) {
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content: promptText },
    });
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': key },
      payload: {},
    });
    assert.equal(gRes.statusCode, 202, `${label} create gen failed: ${gRes.body}`);
    const created = gRes.json().generation;
    const terminal = await waitTerminal(app, created.generation_id);
    const genRow = await new GenerationRepository(t.db).findById(created.generation_id);
    const runRow = await new KiroGenerationRunRepository(t.db).findByGeneration(created.generation_id);
    const toolCalls = await new ToolCallRepository(t.db).listByGeneration(created.generation_id);
    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
    });
    const assistantMsg = [...msgsRes.json().messages]
      .sort((a, b) => a.conversation_seq - b.conversation_seq)
      .filter((m) => m.role === 'assistant')
      .at(-1);
    const procStatus = await kiroProcessManager.getStatus();
    const record = {
      label,
      generationId: created.generation_id,
      kiroPlanMode: created.runtime_snapshot?.kiro?.mode ?? null,
      rebuildReason: created.runtime_snapshot?.kiro?.rebuildReason ?? null,
      status: terminal.status,
      error: terminal.error ?? null,
      credits: terminal.usage?.credits ?? null,
      runtimeElapsedMs: terminal.usage?.runtime_elapsed_ms ?? null,
      provenance: terminal.usage?.usage_provenance ?? null,
      kiroRunStatus: runRow?.status ?? null,
      sessionModeUsed: runRow?.sessionMode ?? null,
      memoryRecallSummary: {
        status: genRow?.runtimeSnapshot?.memory_recall?.status ?? null,
        itemTitles: (genRow?.runtimeSnapshot?.memory_recall?.items ?? []).map((i) => ({
          id: i.id,
          title: i.title,
          policy: i.policy,
        })),
        retrievalMode: genRow?.runtimeSnapshot?.memory_recall?.retrieval?.mode ?? null,
        retrievalReason: genRow?.runtimeSnapshot?.memory_recall?.retrieval?.reason ?? null,
      },
      toolCalls: toolCalls.map((c) => ({
        toolName: c.toolName,
        status: c.status,
        arguments: c.arguments,
        result: c.result,
      })),
      assistantReply: assistantMsg?.content ?? '',
      pssMb: procStatus.memory_pss_mb,
      rssMb: procStatus.memory_rss_mb,
    };
    summary.turns.push(record);
    console.log('LIVE_TURN', JSON.stringify(record));
    assert.equal(terminal.status, 'completed', `${label} failed: ${JSON.stringify(record)}`);
    return record;
  }

  // ==================== STAGE 1: claude-sonnet-4.5 ====================
  const actor1 = await new ActorRepository(t.db).create({ slug: 'kiro-live-p2b-s1', name: '檐岚LiveS1' });
  await new AgentProfileRepository(t.db).upsert({
    agentId: actor1.id,
    systemPrompt: '你是檐岚。回答必须严格、简洁地引用你上下文中确实可见的编号和文本，不要编造。',
    userManaged: { configuration_state: 'ready' },
  });
  const conv1 = await new ConversationRepository(t.db).create({ agentId: actor1.id, title: 'P2B Stage 1' });
  const bind1 = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor1.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: sonnetModel, capabilities: { tools: true } },
  });
  assert.equal(bind1.statusCode, 200);

  await memorySvc.saveSettings(actor1.id, { memory: 'managed', tools: {} });
  const anchors1 = await memorySvc.anchors(actor1.id);
  const cardNonces = {
    USER_PROFILE: 'LIVE-CARD-PROFILE-1101',
    AI_PROFILE: 'LIVE-CARD-AI-2202',
    INTIMACY: 'LIVE-CARD-INTIMACY-3303',
    ANNIVERSARIES: 'LIVE-CARD-ANNIV-4404',
  };
  for (const a of anchors1) {
    await memorySvc.mutate(actor1.id, 'update', {
      id: a.id,
      expected_version: a.version,
      content: `${a.section}: ${cardNonces[a.section] ?? 'CARD-NONCE'}`,
    });
  }
  await memorySvc.mutate(actor1.id, 'create', {
    section: 'AGREEMENTS',
    title: '对话约定',
    content: '约定暗号 LIVE-ALWAYS-5505',
    keywords: ['约定'],
    read_policy: 'ALWAYS',
  });
  const rec1 = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '琥珀银杏书签',
    content: '琥珀银杏书签对应验证码是 LIVE-RECALL1-771',
    keywords: ['琥珀书签'],
    read_policy: 'RECALL',
  });
  const rec2 = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '海盐柠檬茶配方',
    content: '海盐柠檬茶配方验证码是 LIVE-RECALL2-882',
    keywords: ['海盐柠檬茶'],
    read_policy: 'RECALL',
  });
  const rec3 = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '雨夜爵士唱片',
    content: '雨夜爵士唱片验证码是 LIVE-RECALL3-993',
    keywords: ['雨夜唱片'],
    read_policy: 'RECALL',
  });

  // Turn 1 (new): 4 cards + ALWAYS + rec1
  const t1 = await runTurn(
    's1_turn1_new_cards_always_recall1',
    conv1.id,
    '今天我带了琥珀书签。请只用一行逐个列出你能看到的 USER_PROFILE、AI_PROFILE、INTIMACY、ANNIVERSARIES、对话约定以及琥珀书签里的验证码。',
    'live-s1-t1',
  );
  assert.equal(t1.sessionModeUsed, 'new');
  assert.equal(
    t1.assistantReply.includes('LIVE-CARD-PROFILE-1101') &&
      t1.assistantReply.includes('LIVE-CARD-AI-2202') &&
      t1.assistantReply.includes('LIVE-CARD-INTIMACY-3303') &&
      t1.assistantReply.includes('LIVE-CARD-ANNIV-4404') &&
      t1.assistantReply.includes('LIVE-ALWAYS-5505'),
    true,
    `Expected all 4 fixed cards + ALWAYS reflected in reply: ${t1.assistantReply}`,
  );
  assert.equal(t1.assistantReply.includes('LIVE-RECALL1-771'), true, `Expected rec1 nonce in reply: ${t1.assistantReply}`);
  assert.equal(
    (await t.pool.query('SELECT count(*)::int AS c FROM memory_recall_epoch_delivery_v1 WHERE memory_id = $1', [rec1.id])).rows[0].c,
    1,
  );

  // Turn 2 (reuse): mention both 琥珀书签 (already delivered -> deduped!) and 海盐柠檬茶 (new)
  const t2 = await runTurn(
    's1_turn2_reuse_dedup_recall2',
    conv1.id,
    '再聊聊琥珀书签和海盐柠檬茶，请问海盐柠檬茶里的验证码是什么？请简短回答。',
    'live-s1-t2',
  );
  assert.equal(t2.sessionModeUsed, 'reuse');
  assert.equal(t2.assistantReply.includes('LIVE-RECALL2-882'), true, `Expected rec2 nonce in reply: ${t2.assistantReply}`);
  assert.equal(t2.memoryRecallSummary.itemTitles.some((i) => i.id === rec1.id), false, 'rec1 must be deduped on Turn 2');
  assert.equal(t2.memoryRecallSummary.itemTitles.some((i) => i.id === rec2.id), true, 'rec2 must be delivered on Turn 2');

  // Recycle child process -> Turn 3 uses mode='load'!
  await kiroProcessManager.stopChild('p2b_live_recycle_for_load');
  const t3 = await runTurn(
    's1_turn3_load_after_recycle_recall3',
    conv1.id,
    '另外今天还听了雨夜唱片（顺便提下海盐柠檬茶），请说出雨夜唱片里的验证码。',
    'live-s1-t3',
  );
  assert.equal(t3.sessionModeUsed, 'load');
  assert.equal(t3.assistantReply.includes('LIVE-RECALL3-993'), true, `Expected rec3 nonce in reply: ${t3.assistantReply}`);
  assert.equal(t3.memoryRecallSummary.itemTitles.some((i) => i.id === rec2.id), false, 'rec2 must stay deduped on load');
  assert.equal(t3.memoryRecallSummary.itemTitles.some((i) => i.id === rec3.id), true, 'rec3 must be delivered on Turn 3');

  // Update USER_PROFILE -> Turn 4 triggers mode='new' with rebuildReason='configuration_changed'
  const userCardNow = (await memorySvc.anchors(actor1.id)).find((x) => x.section === 'USER_PROFILE');
  await memorySvc.mutate(actor1.id, 'update', {
    id: userCardNow.id,
    expected_version: userCardNow.version,
    content: 'USER_PROFILE: LIVE-CARD-PROFILE-UPDATED-6606',
  });
  const t4 = await runTurn(
    's1_turn4_config_changed_rebuild',
    conv1.id,
    '请看看我刚刚更新后的用户资料卡（USER_PROFILE）里的最新验证码是什么，只用简短一句话回答。',
    'live-s1-t4',
  );
  assert.equal(t4.kiroPlanMode, 'new');
  assert.equal(t4.rebuildReason, 'configuration_changed');
  assert.equal(
    t4.assistantReply.includes('LIVE-CARD-PROFILE-UPDATED-6606'),
    true,
    `Expected updated card in reply: ${t4.assistantReply}`,
  );
  const steeringPath = join(
    tempDir,
    'ws',
    `agent-${actor1.id}`,
    `conv-${conv1.id}`,
    '.kiro',
    'steering',
    'yanlan-persona.md',
  );
  assert.equal(existsSync(steeringPath), true);
  assert.equal(readFileSync(steeringPath, 'utf8').includes('LIVE-CARD-PROFILE-UPDATED-6606'), true);

  // Active & Shadow Reviewer via local OpenAI-compatible HTTP mock server
  const revConn = await new ProviderConnectionRepository(t.db).create({
    provider: 'openai-compatible',
    name: 'live-reviewer-http-mock',
    baseUrl: 'https://reviewer-mock.example/v1',
    keyRef: 'live-rev-mock',
    apiKeyCiphertext: Buffer.from(await secrets.encrypt('live-rev-secret')),
  });
  await new ProviderModelRepository(t.db).upsertMany(
    revConn.id,
    [{ modelId: 'rev-http-mock', contextLength: 32768, supportsStreaming: 0 }],
    new Date(),
  );
  await retrieval.saveModel('reviewer', { connection_id: revConn.id, model: 'rev-http-mock' }, 0);
  const resolvedRev = await retrieval.resolved('reviewer');
  assert.ok(resolvedRev);

  const realRevRunnerCheck = realRevRunner;
  const reviewerCfgSvc = new RecallReviewerService(retrieval, realRevRunnerCheck);
  await reviewerCfgSvc.save(actor1.id, {
    version: 0,
    mode: 'shadow',
    formal_mode: 'v1',
    retrieval_version: 0,
    consent: true,
    output_policy: REVIEWER_OUTPUT_POLICY,
    fingerprint: reviewerConsentFingerprint(resolvedRev.fingerprint),
    daily_requests: 20,
    daily_tokens: 40000,
  });

  const recActive = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '玻璃风铃故事',
    content: '玻璃风铃里的验证码是 LIVE-ACTIVE-CHIME-321',
    keywords: ['玻璃风铃'],
    read_policy: 'RECALL',
  });
  const t5 = await runTurn(
    's1_turn5_active_reviewer',
    conv1.id,
    '窗边挂着玻璃风铃，请告诉我玻璃风铃故事里的验证码。',
    'live-s1-t5',
  );
  assert.equal(t5.assistantReply.includes('LIVE-ACTIVE-CHIME-321'), true);
  const activeRevRow = (
    await t.pool.query('SELECT status, execution_mode FROM memory_reviewer_run_v1 WHERE generation_id = $1', [t5.generationId])
  ).rows[0];
  assert.deepEqual(activeRevRow, { status: 'completed', execution_mode: 'active' });

  // Shadow mode on completed turn
  await t.pool.query("UPDATE memory_retrieval_config_v2 SET mode = 'off', version = version + 1 WHERE agent_id = $1", [actor1.id]);
  const recShadow = await memorySvc.mutate(actor1.id, 'create', {
    section: 'DAILY',
    title: '松针苔藓标本',
    content: '松针苔藓标本验证码是 LIVE-SHADOW-MOSS-654',
    keywords: ['松针苔藓'],
    read_policy: 'RECALL',
  });
  const t6 = await runTurn(
    's1_turn6_shadow_reviewer',
    conv1.id,
    '看看森林里的松针苔藓，它的验证码是什么？',
    'live-s1-t6',
  );
  const worker = new RecallReviewerWorker(reviewerCfgSvc);
  await worker.tick();
  const shadowRevRow = (
    await t.pool.query('SELECT status, execution_mode FROM memory_reviewer_run_v1 WHERE generation_id = $1', [t6.generationId])
  ).rows[0];
  assert.deepEqual(shadowRevRow, { status: 'completed', execution_mode: 'shadow' });

  summary.stage1.sonnet = {
    reviewerHttpCalls: reviewerHttp.requests.length,
    rec1LedgerCount: (await t.pool.query('SELECT count(*)::int AS c FROM memory_recall_epoch_delivery_v1 WHERE memory_id = $1', [rec1.id])).rows[0].c,
    recActiveSelected: activeRevRow,
    recShadowSelected: shadowRevRow,
    steeringFileVerified: true,
    recActiveId: recActive.id,
    recShadowId: recShadow.id,
  };

  // claude-haiku-4.5 minimal recall + reuse dedup
  if (haikuModel) {
    const actorH = await new ActorRepository(t.db).create({ slug: 'kiro-live-haiku', name: 'Haiku记忆' });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actorH.id,
      systemPrompt: '你是简洁助手。',
      userManaged: { configuration_state: 'ready' },
    });
    const convH = await new ConversationRepository(t.db).create({ agentId: actorH.id, title: 'Haiku Recall' });
    const bindH = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actorH.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: haikuModel, capabilities: { tools: true } },
    });
    assert.equal(bindH.statusCode, 200);
    await memorySvc.saveSettings(actorH.id, { memory: 'managed', tools: {} });
    const hRec = await memorySvc.mutate(actorH.id, 'create', {
      section: 'DAILY',
      title: '黑胶唱机',
      content: '黑胶唱机验证码 LIVE-HAIKU-441',
      keywords: ['黑胶唱机'],
      read_policy: 'RECALL',
    });
    const th1 = await runTurn('haiku_turn1_new', convH.id, '打开黑胶唱机，里面写的验证码是什么？', 'live-haiku-1');
    assert.equal(th1.assistantReply.includes('LIVE-HAIKU-441'), true);
    const th2 = await runTurn('haiku_turn2_reuse_dedup', convH.id, '再聊一下黑胶唱机，简短回一句即可。', 'live-haiku-2');
    assert.equal(th2.sessionModeUsed, 'reuse');
    assert.equal(th2.memoryRecallSummary.itemTitles.some((i) => i.id === hRec.id), false);
    summary.stage1.haiku = { tested: true, model: haikuModel };
  }

  // Honest check for claude-opus-4.5
  const opusRes = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor1.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: 'claude-opus-4.5', capabilities: { tools: true } },
  });
  summary.stage1.opus = {
    inCatalog: modelsList.includes('claude-opus-4.5'),
    bindStatus: opusRes.statusCode,
    bindResponse: opusRes.json(),
  };

  // ==================== STAGE 2: Real Claude-Sonnet-4.5 Memory & Todo Tools ====================
  const actor2 = await new ActorRepository(t.db).create({ slug: 'kiro-live-p2b-s2', name: '檐岚LiveS2' });
  await new AgentProfileRepository(t.db).upsert({
    agentId: actor2.id,
    systemPrompt: '你是檐岚。当用户要求调用记忆工具或待办工具时，必须实际通过 yanlan-mcp-bridge 调用授权工具并如实反馈结果。',
    userManaged: { configuration_state: 'ready' },
  });
  const conv2 = await new ConversationRepository(t.db).create({ agentId: actor2.id, title: 'P2B Stage 2 Tools' });
  const bind2 = await app.inject({
    method: 'PUT',
    url: `/api/v1/agents/${actor2.id}/runtime`,
    headers: AUTH,
    payload: { runtime_type: 'kiro-cli', model: sonnetModel, capabilities: { tools: true } },
  });
  assert.equal(bind2.statusCode, 200);
  await memorySvc.saveSettings(actor2.id, { memory: 'managed', tools: {} });

  const tsWrite = await runTurn(
    's2_memory_create_and_read',
    conv2.id,
    '请严格依次调用两个授权记忆工具完成测试：1) 调用 `memory_create`，参数 section="DAILY", title="实时工具验收卡", content="LIVE-TOOL-WRITE-9527", keywords=["实时验收"], read_policy="RECALL"；2) 调用 `memory_search`（query="实时工具验收卡"）或 `memory_get` 确认已写入，并汇报返回结果。',
    'live-s2-write',
  );
  const createdFound = await memorySvc.search(actor2.id, { query: '实时工具验收卡' });
  assert.equal(createdFound.length >= 1, true, 'Expected memory_create to persist 实时工具验收卡 in DB');
  assert.equal(
    tsWrite.toolCalls.some((c) => c.toolName === 'memory_create' && c.status === 'completed'),
    true,
    `Expected completed memory_create tool call, got ${JSON.stringify(tsWrite.toolCalls)}`,
  );
  assert.equal(
    tsWrite.toolCalls.some((c) => (c.toolName === 'memory_search' || c.toolName === 'memory_get') && c.status === 'completed'),
    true,
    `Expected completed memory_search/get tool call, got ${JSON.stringify(tsWrite.toolCalls)}`,
  );

  // Seed today's synthetic memory_check_todo_v1
  const oldTodoMem = await memorySvc.mutate(actor2.id, 'create', {
    section: 'DAILY',
    title: '老旧纸飞机',
    content: 'TODO-SRC-OLD-111',
    keywords: ['纸飞机'],
    read_policy: 'MANUAL',
  });
  const checkSvc = new MemoryCheckService(t.db);
  const runId = ulid();
  await t.pool.query(
    "INSERT INTO memory_check_run_v2(id, agent_id, target_day, timezone, config_version, status) VALUES($1, $2, (now() AT TIME ZONE 'Asia/Shanghai')::date, 'Asia/Shanghai', 0, 'completed')",
    [runId, actor2.id],
  );
  const checkRun = (await t.pool.query('SELECT *, target_day::text AS target_day FROM memory_check_run_v2 WHERE id = $1', [runId])).rows[0];
  const srcs = await sources(t.db, actor2.id, [oldTodoMem.id]);
  await t.db.transaction(async (db) => {
    await checkSvc.publish(db, checkRun, { refs: [ref(srcs[0])], kinds: ['stale_review'], check_kind: 'stale_review', evidence: {} }, new Date());
  });
  const todoListRes = await app.inject({ method: 'GET', url: `/api/v1/agents/${actor2.id}/memory-todos`, headers: cookieHeaders });
  assert.equal(todoListRes.statusCode, 200);
  const todoId = todoListRes.json().items[0].id;

  const tsTodo = await runTurn(
    's2_memory_todos_list_get_apply',
    conv2.id,
    `请依次调用今日记忆待办工具完成整理：1) 调用 \`list_memory_todos\` 查看今天的待办列表；2) 对找到的待办 id 调用 \`get_memory_todo\` 读取详情；3) 调用 \`apply_memory_todo\`，参数 action="update" 将该待办对应的记忆正文更新为 "TODO-APPLIED-BY-KIRO-999"，并用一句话告诉我结果。`,
    'live-s2-todo',
  );
  assert.equal(tsTodo.toolCalls.some((c) => c.toolName === 'list_memory_todos' && c.status === 'completed'), true);
  assert.equal(tsTodo.toolCalls.some((c) => c.toolName === 'get_memory_todo' && c.status === 'completed'), true);
  assert.equal(tsTodo.toolCalls.some((c) => c.toolName === 'apply_memory_todo' && c.status === 'completed'), true);
  const todoAfter = await checkSvc.todo(actor2.id, todoId);
  assert.equal(todoAfter.status, 'handled');
  const updatedOldMem = await memorySvc.get(actor2.id, oldTodoMem.id);
  assert.equal(updatedOldMem.content, 'TODO-APPLIED-BY-KIRO-999');

  summary.stage2 = {
    createdMemoryId: createdFound[0].id,
    writeToolNames: tsWrite.toolCalls.map((c) => `${c.toolName}:${c.status}`),
    todoId,
    todoToolNames: tsTodo.toolCalls.map((c) => `${c.toolName}:${c.status}`),
    todoStatusAfter: todoAfter.status,
    updatedMemoryContent: updatedOldMem.content,
    day: localDay(new Date(), 'Asia/Shanghai'),
  };

  summary.isolationCheck = {
    ccBindingRows: await countRows(t.pool, 'cc_session_binding'),
    ccRunRows: await countRows(t.pool, 'cc_generation_run'),
    kiroBindingsTotal: await countRows(t.pool, 'kiro_session_binding'),
    kiroRunsTotal: await countRows(t.pool, 'kiro_generation_run'),
  };
  assert.equal(summary.isolationCheck.ccBindingRows, 0);
  assert.equal(summary.isolationCheck.ccRunRows, 0);
} finally {
  await app.close();
  await reviewerHttp.stop();
  await t.pool.end();
  rmSync(tempDir, { recursive: true, force: true });
}

let leftovers = '';
try {
  leftovers = execFileSync('pgrep', ['-af', 'kiro-cli|mcp-bridge-main'], { encoding: 'utf8' }).trim();
} catch {
  leftovers = '';
}
const tmpSockets = readdirSync(tmpdir()).filter((n) => n.startsWith('kiro-bridge-'));
summary.cleanup = { orphanProcesses: leftovers, tmpSocketDirs: tmpSockets };
assert.equal(leftovers, '', `Orphan processes left behind: ${leftovers}`);
assert.equal(tmpSockets.length, 0, `Orphan bridge socket dirs left behind: ${tmpSockets.join(', ')}`);

writeFileSync('/tmp/kiro-p2b-live-verify.json', JSON.stringify(summary, null, 2), 'utf8');
console.log('P2B_LIVE_VERIFY_PASSED /tmp/kiro-p2b-live-verify.json');
