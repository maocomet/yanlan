import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { createDb, type Database } from '../src/db/db.js';
import { kiroNativeRecallEntries } from '../src/context/native-recall.js';
import { deliveredEpochRecallIds } from '../src/context/recall-epoch-ledger.js';
import { KiroProcessManager } from '../src/kiro-acp/index.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { MemoryCheckService } from '../src/memory-checkup/service.js';
import { DEFAULTS as CHECKUP_DEFAULTS } from '../src/memory-checkup/types.js';
import { MemoryCheckWorker, checkWorkerRoles } from '../src/memory-checkup/worker.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageRepository,
  ProviderModelRepository,
} from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { measureContext, observeCompleted } from '../src/rotation/auto-trigger.js';
import { currentEpoch } from '../src/rotation/epoch.js';
import { RotationService } from '../src/rotation/service.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp, getRotationRunner } from '../src/server/app.js';
import { packageFiles } from '../src/skills/package.js';
import { SkillService } from '../src/skills/service.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { skillDocument } from './helpers/skill-zip.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');
const dbUrl = resolveTestDatabaseUrl();
const runIfDb = dbUrl !== undefined ? describe : describe.skip;
const AUTH = { authorization: 'Bearer test-token' };

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

runIfDb('Kiro CLI P2C rotation, compaction, checkup & epoch lifecycle DB integration', () => {
  let t: TestDb;
  let readerPool: pg.Pool;
  let writerPool: pg.Pool;
  let readerDb: Database;
  let writerDb: Database;
  const suffix = `${process.pid}_${Math.random().toString(16).slice(2, 8)}`;
  const readerRole = `p2c_check_reader_${suffix}`;
  const writerRole = `p2c_check_writer_${suffix}`;
  let tempDir: string;
  const activeApps: Array<{ close: () => Promise<void>; kiroProcessManager: KiroProcessManager }> = [];

  beforeAll(async () => {
    t = await createTestDb(dbUrl!);
    await t.pool.query(`CREATE ROLE ${pg.escapeIdentifier(readerRole)} LOGIN PASSWORD 'fixture-only'`);
    await t.pool.query(`CREATE ROLE ${pg.escapeIdentifier(writerRole)} LOGIN PASSWORD 'fixture-only'`);
    const owner = String((await t.pool.query('SELECT current_user AS name')).rows[0].name);
    execFileSync(
      'psql',
      [dbUrl!, '-v', `reader_role=${readerRole}`, '-v', `worker_role=${writerRole}`, '-v', `app_role=${owner}`, '-f', 'ops/memory-checkup/grant-roles.sql'],
      { stdio: 'pipe' },
    );
    const roleConn = (role: string) => {
      const u = new URL(dbUrl!);
      u.username = role;
      u.password = 'fixture-only';
      return new pg.Pool({ connectionString: u.href, max: 3 });
    };
    readerPool = roleConn(readerRole);
    writerPool = roleConn(writerRole);
    readerDb = createDb(readerPool);
    writerDb = createDb(writerPool);
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2c-db-'));
    await t.truncateAll();
  });

  afterEach(async () => {
    while (activeApps.length > 0) {
      const entry = activeApps.pop()!;
      await entry.close();
      await entry.kiroProcessManager.shutdown();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await readerPool?.end();
    await writerPool?.end();
    if (t) {
      for (const role of [readerRole, writerRole]) {
        await t.pool.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`);
        await t.pool.query(`DROP ROLE ${pg.escapeIdentifier(role)}`);
      }
      await t.pool.end();
    }
  });

  function makeApp(opts: { rotationEnabled?: boolean } = {}) {
    const rotationEnabled = opts.rotationEnabled ?? true;
    const kiroProcessManager = new KiroProcessManager({
      enabled: true,
      toolsEnabled: true,
      memoryEnabled: true,
      rotationEnabled,
      binaryPath: process.execPath,
      binaryArgs: [MOCK_ACP_SCRIPT],
      homeDir: tempDir,
      dataDir: tempDir,
      workspaceRoot: join(tempDir, 'ws'),
      idleTimeoutMs: 60_000,
      memoryMaxMb: 1024,
      turnTimeoutMs: 15_000,
    });
    const secrets = new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=');
    const app = buildApp({
      config: testConfig({
        kiroCliEnabled: true,
        kiroCliToolsEnabled: true,
        kiroCliMemoryEnabled: true,
        kiroCliRotationEnabled: rotationEnabled,
        avatarDataDir: join(tempDir, 'avatars'),
        attachmentDir: join(tempDir, 'attachments'),
      }),
      db: t.db,
      secretStore: secrets,
      logger: false,
      kiroProcessManager,
      providerEndpointPolicy: {
        normalize: (_provider: string, rawUrl: string | null | undefined) => String(rawUrl ?? ''),
      },
    });
    activeApps.push({ close: () => app.close(), kiroProcessManager });
    return { app, kiroProcessManager, secrets };
  }

  async function seedUserAndAgent(
    app: ReturnType<typeof buildApp>,
    opts: { slug?: string; prompt?: string } = {},
  ) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: AUTH,
      payload: { username: 'kirop2c', password: 'TestPassword123!' },
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'kirop2c', password: 'TestPassword123!' },
    });
    const cookie = loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const userId = String((await t.pool.query('SELECT id FROM user_account LIMIT 1')).rows[0].id);

    const slug = opts.slug ?? 'kiro-p2c-agent';
    const actor = await new ActorRepository(t.db).create({ slug, name: slug });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor.id,
      systemPrompt: opts.prompt ?? '你是檐岚，严格保持人设。',
      userManaged: { configuration_state: 'ready' },
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: `${slug} 主对话` });
    const memory = new ManagedMemoryService(t.db);
    await memory.saveSettings(actor.id, { memory: 'managed', tools: {} });
    const skills = new SkillService(t.db);
    const installed = await skills.install(
      userId,
      packageFiles([{ path: 'SKILL.md', data: Buffer.from(skillDocument('kiro-review-skill', '整理测试专用资料。')) }]),
      { type: 'upload' },
      'fixture',
      '127.0.0.1',
    );
    await skills.grant(userId, actor.id, installed.skill.id, true, 'fixture', '127.0.0.1');

    const bindRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    expect(bindRes.statusCode, bindRes.body).toBe(200);
    await app.inject({ method: 'POST', url: `/api/v1/agents/${actor.id}/configuration/complete`, headers: AUTH, payload: {} });

    const rotation = new RotationService(t.db, skills, memory);
    rotation.kiroRotationEnabled = () => true;
    rotation.onEpochRotated = async (conversationId) => {
      for (const a of activeApps) {
        a.kiroProcessManager.invalidateConversationSession(conversationId);
      }
    };
    return { userId, cookie, actor, conv, memory, skills, skillId: installed.skill.id, rotation };
  }

  async function waitTerminal(app: ReturnType<typeof buildApp>, genId: string, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const gen = (res.json() as { generation: { status: string; usage: Record<string, unknown> | null } }).generation;
      if (!['pending', 'running', 'streaming'].includes(gen.status)) {
        return gen;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`timeout waiting generation ${genId}`);
  }

  async function sendTurn(app: ReturnType<typeof buildApp>, convId: string, content: string, key: string) {
    const mRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content },
    });
    expect(mRes.statusCode).toBe(201);
    const msgId = (mRes.json() as { message: { id: string } }).message.id;
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': key },
      payload: { message_ids: [msgId] },
    });
    expect(gRes.statusCode, gRes.body).toBe(202);
    const genId = (gRes.json() as { generation: { generation_id: string } }).generation.generation_id;
    const terminal = await waitTerminal(app, genId);
    const row = (await new GenerationRepository(t.db).findById(genId))!;
    return { genId, msgId, terminal, row };
  }

  function setMockMaintenanceSpecs(specs: unknown) {
    writeFileSync(join(tempDir, 'mock-maintenance-specs.json'), JSON.stringify(specs), 'utf8');
  }

  function clearMockMaintenanceSpecs() {
    rmSync(join(tempDir, 'mock-maintenance-specs.json'), { force: true });
  }

  it('keeps Kiro rotation gated off by default without regressing status or normal chat', async () => {
    const { app } = makeApp({ rotationEnabled: false });
    const { actor, conv, skillId, cookie } = await seedUserAndAgent(app);

    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: { cookie } });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({ enabled: true, rotation_enabled: false });

    const putRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/rotation`,
      headers: { cookie },
      payload: { conversation_id: conv.id, skill_id: skillId, enabled: true, auto_enabled: true },
    });
    expect(putRes.statusCode).toBe(400);
    expect(putRes.body).toContain('暂不支持记忆整理或自动轮换');

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${actor.id}/rotation/run`,
      headers: { cookie },
      payload: {},
    });
    expect([400, 409]).toContain(runRes.statusCode);

    // Normal chat still succeeds normally
    const turn = await sendTurn(app, conv.id, '默认关闭门禁下正常聊天', 'k-default-off-1');
    expect(turn.terminal.status).toBe('completed');
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);
  });

  it('tracks compaction boundary, forces mode=new rebuild, resets native recall boundary, and gates measureContext percent', async () => {
    const { app } = makeApp({ rotationEnabled: true });
    const { actor, conv, skillId, memory, cookie, rotation } = await seedUserAndAgent(app);

    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: { cookie } });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({ enabled: true, rotation_enabled: true });

    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/rotation`,
      headers: { cookie },
      payload: { conversation_id: conv.id, skill_id: skillId, auto_enabled: true, message_interval: 50 },
    });

    const recallMem = (await memory.mutate(
      actor.id,
      'create',
      { section: 'DAILY', title: '压缩边界记忆', content: '虚构海边栈桥秘密', keywords: ['栈桥'], read_policy: 'RECALL' },
      'user:fixture',
    )) as { id: string; version: number };

    const t1 = await sendTurn(app, conv.id, '第一轮 [scenario:usage:72.5]', 'k-comp-1');
    expect(t1.terminal.status).toBe('completed');
    const obs1 = await measureContext(rotation, conv.id);
    expect(obs1).toMatchObject({
      source: 'kiro-context-usage-percent',
      context_usage_percent: 72.5,
      context_usage_threshold_percent: 70,
      trigger_reason: 'context_window',
    });

    // Turn 2 triggers RECALL delivery AND native compaction
    const t2 = await sendTurn(app, conv.id, '栈桥 第二轮 [scenario:compact]', 'k-comp-2');
    expect(t2.terminal.status).toBe('completed');
    const snap2 = t2.row.runtimeSnapshot as unknown as Record<string, unknown>;
    expect(snap2.native_context_visibility).toBe('compacted-unverified');
    expect(snap2.memory_recall).toBeTruthy();

    // After compacted-unverified, measureContext refuses stale Kiro percentage
    const obs2 = await measureContext(rotation, conv.id);
    expect(obs2?.source).not.toBe('kiro-context-usage-percent');

    // Native recall boundary & epoch recall ledger both exclude pre-compaction deliveries for old session
    const binding = (await new KiroSessionBindingRepository(t.db).findByConversation(conv.id))!;
    const nativeEntriesAfterCompact = await kiroNativeRecallEntries(t.db, binding.kiroSessionId!, {
      agentId: actor.id,
      conversationId: conv.id,
    });
    expect(nativeEntriesAfterCompact.some((e) => e.id === recallMem.id)).toBe(false);

    const epochDelivered = await deliveredEpochRecallIds(t.db, {
      agentId: actor.id,
      conversationId: conv.id,
      epochId: null,
      kiroSessionId: binding.kiroSessionId!,
      kiroCompactedRebuild: true,
    });
    expect(epochDelivered.has(recallMem.id)).toBe(false);

    // Turn 3 must force mode=new with rebuildReason=context_compacted; because t2 remains in replayed
    // conversation_history for the new session, RECALL stays deduplicated cleanly without duplicate prompt prose.
    const t3 = await sendTurn(app, conv.id, '栈桥 压缩后新一轮', 'k-comp-3');
    expect(t3.terminal.status).toBe('completed');
    const run3 = (await new KiroGenerationRunRepository(t.db).findByGeneration(t3.genId))!;
    expect(run3.sessionMode).toBe('new');
    const snap3 = t3.row.runtimeSnapshot as RuntimeSnapshot;
    expect(snap3.kiro?.rebuildReason).toBe('context_compacted');
    expect((snap3.memory_recall?.deduplicatedCount ?? 0) >= 1).toBe(true);
  });

  it('executes full manual rotation, atomically rotates epoch, invalidates old Kiro binding, isolates maintenance tools, and resets dedup', async () => {
    const { app } = makeApp({ rotationEnabled: true });
    const { actor, conv, skillId, memory, cookie } = await seedUserAndAgent(app);

    const anchor = (await memory.anchors(actor.id))[0]!;
    await memory.mutate(actor.id, 'update', { id: anchor.id, expected_version: anchor.version, content: 'ALWAYS_INIT_V1' }, 'user:fixture');
    const recallMem = (await memory.mutate(
      actor.id,
      'create',
      { section: 'DAILY', title: '跨Epoch测试记忆', content: '灯塔约定原文', keywords: ['灯塔约定'], read_policy: 'RECALL' },
      'user:fixture',
    )) as { id: string; version: number };

    const c1 = await sendTurn(app, conv.id, '聊聊灯塔约定', 'k-man-1');
    expect(c1.terminal.status).toBe('completed');
    const c1b = await sendTurn(app, conv.id, '同周期再次提到灯塔约定', 'k-man-1b');
    expect((c1b.row.runtimeSnapshot as RuntimeSnapshot).memory_recall?.deduplicatedCount).toBeGreaterThanOrEqual(1);
    const oldSessionId = (await new KiroSessionBindingRepository(t.db).findByConversation(conv.id))!.kiroSessionId!;
    expect(oldSessionId).toBeTruthy();

    // Wait briefly for post-completion hooks before seeding 16 filler rounds (32 messages)
    await new Promise((r) => setTimeout(r, 100));
    const msgRepoMan = new MessageRepository(t.db);
    const linkRepoMan = new GenerationMessageLinkRepository(t.db);
    const manBudget = (c1.row.runtimeSnapshot as RuntimeSnapshot).context_policy!.budget!;
    for (let i = 0; i < 16; i++) {
      const u = await msgRepoMan.create({ conversationId: conv.id, conversationSeq: await msgRepoMan.nextConversationSeq(conv.id), authorKind: 'user', role: 'user', content: `填充轮次${i}` });
      const a = await msgRepoMan.create({ conversationId: conv.id, conversationSeq: await msgRepoMan.nextConversationSeq(conv.id), authorKind: 'ai', authorId: actor.id, role: 'assistant', content: `回复${i}`, status: 'complete' });
      const g = await new GenerationRepository(t.db).create({
        id: ulid(),
        conversationId: conv.id,
        agentId: actor.id,
        status: 'completed',
        runtimeSnapshot: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', params: {}, capabilities: { tools: true }, context_policy: { budget: manBudget, truncatedMessageCount: 0 } },
        systemPromptSnapshot: '',
        createdAt: new Date(),
        finishedAt: new Date(),
      });
      await linkRepoMan.create({ generationId: g.id, messageId: u.id, direction: 'input', seqInGeneration: 1, roleSnapshot: 'user', contentSnapshot: u.content, isTrigger: true });
      await linkRepoMan.create({ generationId: g.id, messageId: a.id, direction: 'output', seqInGeneration: 2, roleSnapshot: 'assistant', contentSnapshot: a.content, isTrigger: false });
    }

    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/rotation`,
      headers: { cookie },
      payload: { conversation_id: conv.id, skill_id: skillId, auto_enabled: true, enabled: true, message_interval: 31 },
    });

    // Instruct mock maintenance agent to attempt a forbidden social_* tool AND call valid memory_create
    setMockMaintenanceSpecs([
      { toolName: 'social_person_create', args: { owner: 'ASSISTANT', name: '越权测试' } },
      { toolName: 'memory_create', args: { section: 'DAILY', title: 'Kiro人工轮换提案', content: '轮换整理保存的新记忆', read_policy: 'MANUAL' } },
    ]);

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${actor.id}/rotation/run`,
      headers: { cookie },
      payload: {},
    });
    expect(runRes.statusCode, runRes.body).toBe(200);
    const taskId = String((runRes.json() as { task: { id: string } }).task.id);

    await getRotationRunner(app)!.tick();
    await expect
      .poll(
        async () => {
          const r = await app.inject({ method: 'GET', url: `/api/v1/agents/${actor.id}/rotation/runs/${taskId}`, headers: { cookie } });
          return (r.json() as { task: { status: string } }).task.status;
        },
        { timeout: 15_000 },
      )
      .toBe('completed');
    clearMockMaintenanceSpecs();

    const runsRes = await app.inject({ method: 'GET', url: `/api/v1/agents/${actor.id}/rotation/runs/${taskId}`, headers: { cookie } });
    expect(runsRes.json().task.status).toBe('completed');

    // Old epoch rotated atomically & old Kiro session binding invalidated
    const epoch1 = await currentEpoch(t.db, conv.id);
    expect(epoch1).toBeTruthy();
    expect(epoch1!.ordinal).toBe(1);
    const invalidatedBinding = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(invalidatedBinding?.status).toBe('invalidated');
    expect(invalidatedBinding?.kiroSessionId).toBeNull();

    // Forbidden social_* tool must be rejected by 4-tuple ticket + live authorization (never reaches bridge/tool_call),
    // while memory_create stages pending proposal in memory_review_v1.
    const maintToolCalls = (
      await t.pool.query(
        `SELECT tc.tool_name, tc.status FROM tool_call tc JOIN generation g ON g.id=tc.generation_id JOIN conversation c ON c.id=g.conversation_id WHERE c.internal_task_id=$1 ORDER BY tc.call_seq`,
        [taskId],
      )
    ).rows as Array<{ tool_name: string; status: string }>;
    expect(maintToolCalls.some((r) => r.tool_name === 'social_person_create')).toBe(false);
    expect(await countRows(t.pool, 'social_person_v03')).toBe(0);
    const maintUsage = (
      await t.pool.query(
        `SELECT u.usage_provenance FROM generation_usage u JOIN generation g ON g.id=u.generation_id JOIN conversation c ON c.id=g.conversation_id WHERE c.internal_task_id=$1 LIMIT 1`,
        [taskId],
      )
    ).rows[0]?.usage_provenance as { permission_denials?: number } | undefined;
    expect((maintUsage?.permission_denials ?? 0) >= 1).toBe(true);
    expect(maintToolCalls.find((r) => r.tool_name === 'memory_create')?.status).toBe('completed');

    // Formal memory untouched until user approves
    expect(await memory.search(actor.id, { query: 'Kiro人工轮换提案' })).toHaveLength(0);
    const reviewList = (await app.inject({ method: 'GET', url: `/api/v1/agents/${actor.id}/memory-review`, headers: { cookie } })).json();
    expect(reviewList.proposals).toHaveLength(1);
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${actor.id}/memory-review/${reviewList.proposals[0].id}/approve`,
      headers: { cookie },
      payload: { expected_version: reviewList.proposals[0].version },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(await memory.search(actor.id, { query: 'Kiro人工轮换提案' })).toHaveLength(1);

    // Update ALWAYS card after rotation & verify next turn creates NEW Kiro session, carries new ALWAYS, resets RECALL dedup
    await memory.mutate(actor.id, 'update', { id: anchor.id, expected_version: anchor.version + 1, content: 'ALWAYS_POST_EPOCH_V2' }, 'user:fixture');
    const c2 = await sendTurn(app, conv.id, '灯塔约定 新周期第一句', 'k-man-2');
    expect(c2.terminal.status).toBe('completed');
    const runAfter = (await new KiroGenerationRunRepository(t.db).findByGeneration(c2.genId))!;
    expect(runAfter.sessionMode).toBe('new');
    expect(runAfter.resolvedSessionId).not.toBe(oldSessionId);
    expect(c2.row.systemPromptSnapshot).toContain('ALWAYS_POST_EPOCH_V2');
    expect((c2.row.runtimeSnapshot as RuntimeSnapshot).memory_recall?.items.some((i) => i.id === recallMem.id)).toBe(true);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);
  });

  it('runs auto-trigger rotation, midnight Asia/Shanghai schedule, cancel/edit draft isolation, foreground preemption, restricted checkup worker, and cross-provider switch', async () => {
    const { app, kiroProcessManager } = makeApp({ rotationEnabled: true });
    const mockApiServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'API回复正常' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((r) => mockApiServer.listen(0, '127.0.0.1', r));
    const mockApiAddr = mockApiServer.address() as { port: number };
    const mockApiUrl = `http://127.0.0.1:${mockApiAddr.port}/api/v1`;
    try {
    const { actor, conv, skillId, memory, cookie, rotation } = await seedUserAndAgent(app);

    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/rotation`,
      headers: { cookie },
      payload: { conversation_id: conv.id, skill_id: skillId, enabled: true, auto_enabled: true, message_interval: 31 },
    });

    // 1. Auto rotation on usage >= 70% + duplicate observeCompleted dedup
    const gHigh = await sendTurn(app, conv.id, '触发自动阈值 [scenario:usage:74]', 'k-auto-1');
    await Promise.all([observeCompleted(rotation, gHigh.genId), observeCompleted(rotation, gHigh.genId)]);
    const autoTasks = (await t.pool.query("SELECT * FROM rotation_task_v1 WHERE agent_id=$1 AND mode='auto'", [actor.id])).rows;
    expect(autoTasks).toHaveLength(1);
    setMockMaintenanceSpecs([{ toolName: 'memory_create', args: { section: 'DAILY', title: '自动轮换提案', content: '74%阈值触发', read_policy: 'MANUAL' } }]);
    await getRotationRunner(app)!.tick();
    clearMockMaintenanceSpecs();
    expect((await currentEpoch(t.db, conv.id))?.ordinal).toBe(1);

    // 2. Midnight Asia/Shanghai schedule on empty day -> no_new_chat via legacy skill_read + maintenance_finish
    await t.pool.query("UPDATE rotation_config_v1 SET next_target_day='2026-10-21' WHERE agent_id=$1", [actor.id]);
    setMockMaintenanceSpecs([
      { toolName: 'skill_read', args: { skill_id: skillId } },
      { toolName: 'maintenance_finish', args: { summary: '', source_ids: [], no_new_chat: true } },
    ]);
    await rotation.schedule(new Date('2026-10-22T12:00:00Z'));
    await getRotationRunner(app)!.tick();
    clearMockMaintenanceSpecs();
    const midnightRow = (await t.pool.query("SELECT id, status, stage, error_code, snapshot->'last_failure' AS last_failure FROM rotation_task_v1 WHERE agent_id=$1 AND mode='midnight' AND target_day='2026-10-21'", [actor.id])).rows[0];
    expect(midnightRow.status, JSON.stringify(midnightRow)).toBe('no_new_chat');

    // 3. Stale manual draft cancelled/edited keeps epoch 1 intact
    const gCancel = await sendTurn(app, conv.id, '将被取消的任务消息', 'k-cancel-seed');
    const queuedRes = await app.inject({ method: 'POST', url: `/api/v1/agents/${actor.id}/rotation/run`, headers: { cookie }, payload: {} });
    const queuedId = String(queuedRes.json().task.id);
    await app.inject({ method: 'POST', url: `/api/v1/agents/${actor.id}/rotation/runs/${queuedId}/cancel`, headers: { cookie }, payload: {} });
    await getRotationRunner(app)!.tick();
    const cancelledTask = await rotation.task(queuedId);
    expect(cancelledTask.status).toBe('cancelled');
    expect((await currentEpoch(t.db, conv.id))?.ordinal).toBe(1);
    void gCancel;

    // 4. Slow maintenance yields to foreground chat (single lane concurrency & no deadlock)
    setMockMaintenanceSpecs({
      delayMs: 1800,
      specs: [{ toolName: 'memory_create', args: { section: 'DAILY', title: '慢整理', content: '不应提前抢占主对话', read_policy: 'MANUAL' } }],
    });
    const slowRes = await app.inject({ method: 'POST', url: `/api/v1/agents/${actor.id}/rotation/run`, headers: { cookie }, payload: {} });
    const slowId = String(slowRes.json().task.id);
    const runnerTick = getRotationRunner(app)!.tick();
    await new Promise((r) => setTimeout(r, 150));
    const fgTurn = await sendTurn(app, conv.id, '前台优先回复验证', 'k-fg-prio');
    expect(fgTurn.terminal.status).toBe('completed');
    await runnerTick;
    clearMockMaintenanceSpecs();
    expect(['completed', 'cancelled', 'failed', 'waiting']).toContain((await rotation.task(slowId)).status);

    // 5. MemoryCheckWorker with restricted roles on Kiro-bound agent generates memory_todo_v2
    await checkWorkerRoles(readerDb, writerDb);
    const oldMemId = (
      await memory.mutate(
        actor.id,
        'create',
        { section: 'DAILY', title: '陈旧长记忆', content: '猫'.repeat(900), keywords: ['陈旧关键词'], read_policy: 'RECALL' },
        'user:fixture',
      ) as { id: string }
    ).id;
    await t.pool.query("UPDATE managed_memory SET created_at='2026-10-01T00:00:00Z' WHERE id=$1", [oldMemId]);
    const checkSvc = new MemoryCheckService(t.db);
    const { next_due_at: _omitDue, ...checkDefaults } = CHECKUP_DEFAULTS;
    void _omitDue;
    const cfg = await checkSvc.config(actor.id);
    await checkSvc.save(actor.id, { ...checkDefaults, version: cfg.version, enabled: true, pair_quota: 0 }, new Date('2026-11-02T15:59:00Z'));
    const checkWorker = new MemoryCheckWorker(
      readerDb,
      writerDb,
      async () => ({ text: '{"todo_memory_ids":[]}', finish_reason: 'stop', output_tokens: 1, reasoning_tokens: 0 }),
      () => new Date('2026-11-02T16:05:00Z'),
    );
    await checkWorker.tick();
    const todos = (await checkSvc.list(actor.id, { limit: 20, status: 'pending' })).items;
    expect(todos.length).toBeGreaterThanOrEqual(1);

    // 6. Cross-provider switch: kiro-cli -> openrouter -> kiro-cli with zero cc_* rows
    const connRes = await app.inject({
      method: 'POST',
      url: '/api/v1/provider-connections',
      headers: { cookie },
      payload: { provider: 'openrouter', name: 'fixture-switch', base_url: mockApiUrl, api_key: 'sk-or-fixture-key-123456' },
    });
    expect(connRes.statusCode, connRes.body).toBe(201);
    const conn = (connRes.json() as { provider_connection: { id: string } }).provider_connection;
    await new ProviderModelRepository(t.db).upsertMany(
      conn.id,
      [{ modelId: 'fixture-chat', contextLength: 32768, supportsStreaming: true }],
      new Date(),
    );
    const putRuntimeRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'openrouter', provider_connection_id: conn.id, model: 'fixture-chat', capabilities: { tools: true } },
    });
    expect(putRuntimeRes.statusCode, putRuntimeRes.body).toBe(200);
    const apiTurn = await sendTurn(app, conv.id, '切到API回复', 'k-switch-api');
    expect(apiTurn.terminal.status).toBe('completed');

    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    const kiroBackTurn = await sendTurn(app, conv.id, '切回Kiro回复', 'k-switch-kiro');
    expect(kiroBackTurn.terminal.status).toBe('completed');
    const backRun = (await new KiroGenerationRunRepository(t.db).findByGeneration(kiroBackTurn.genId))!;
    expect(backRun.sessionMode).toBe('new');

    expect(existsSync(join(tempDir, 'ws'))).toBe(true);
    expect(kiroProcessManager.isRotationEnabled()).toBe(true);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);
    } finally {
      mockApiServer.closeAllConnections();
      await new Promise<void>((r) => mockApiServer.close(() => r()));
    }
  });
});
