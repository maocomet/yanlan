import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { TODO_TOOL_NAMES } from '../src/memory-checkup/tools.js';
import { KIRO_MANAGED_BRIDGE_SERVER_NAME, KiroProcessManager } from '../src/kiro-acp/index.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { MemoryCheckService } from '../src/memory-checkup/service.js';
import { CheckRun, DEFAULTS as CHECKUP_DEFAULTS, localDay, ref } from '../src/memory-checkup/types.js';
import { selectCandidates, sources } from '../src/memory-checkup/sources.js';
import { REVIEWER_OUTPUT_POLICY, reviewerConsentFingerprint } from '../src/memory-retrieval/reviewer/budget.js';
import { ReviewerError, type ReviewInput, type ReviewerRunner } from '../src/memory-retrieval/reviewer/core.js';
import { RecallReviewerService } from '../src/memory-retrieval/reviewer/service.js';
import { RecallReviewerWorker } from '../src/memory-retrieval/reviewer/worker.js';
import { MemoryRetrievalService } from '../src/memory-retrieval/service.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');
const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;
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

function encodeSpec(steps: unknown[]): string {
  return `[scenario:mcp_spec:${Buffer.from(JSON.stringify(steps), 'utf8').toString('base64')}]`;
}

runIfDb('Kiro CLI P2B memory system full lifecycle & isolated PostgreSQL integration', () => {
  let t: TestDb;
  let tempDir: string;
  const activeApps: Array<{ close: () => Promise<void> }> = [];

  beforeAll(async () => {
    t = await createTestDb(url!);
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2b-db-'));
    await t.truncateAll();
  });

  afterEach(async () => {
    while (activeApps.length > 0) {
      await activeApps.pop()!.close();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await t?.pool.end();
  });

  function makeApp(opts: {
    enabled?: boolean;
    toolsEnabled?: boolean;
    memoryEnabled?: boolean;
    reviewerRunner?: ReviewerRunner;
  } = {}) {
    const kiroProcessManager = new KiroProcessManager({
      enabled: opts.enabled ?? true,
      toolsEnabled: opts.toolsEnabled ?? true,
      memoryEnabled: opts.memoryEnabled ?? true,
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
        kiroCliEnabled: opts.enabled ?? true,
        kiroCliToolsEnabled: opts.toolsEnabled ?? true,
        kiroCliMemoryEnabled: opts.memoryEnabled ?? true,
        avatarDataDir: join(tempDir, 'avatars'),
        attachmentDir: join(tempDir, 'attachments'),
      }),
      db: t.db,
      secretStore: secrets,
      logger: false,
      kiroProcessManager,
      memoryReviewerRunner: opts.reviewerRunner,
    });
    activeApps.push(app);
    return { app, kiroProcessManager, secrets };
  }

  async function seedAuthUser(app: ReturnType<typeof buildApp>) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: AUTH,
      payload: { username: 'kirop2b', password: 'TestPassword123!' },
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'kirop2b', password: 'TestPassword123!' },
    });
    const cookie = loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    return { cookie };
  }

  async function seedKiroAgent(app: ReturnType<typeof buildApp>, slug: string, prompt = '你是檐岚。') {
    const actor = await new ActorRepository(t.db).create({ slug, name: slug });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor.id,
      systemPrompt: prompt,
      userManaged: { configuration_state: 'ready' },
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: `${slug} 会话` });
    const bindRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    expect(bindRes.statusCode, bindRes.body).toBe(200);
    return { actor, conv };
  }

  async function waitTerminal(app: ReturnType<typeof buildApp>, genId: string, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const gen = (res.json() as { generation: { status: string; usage: Record<string, unknown> | null; error?: unknown } }).generation;
      if (!['pending', 'running', 'streaming'].includes(gen.status)) {
        return gen;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`timeout waiting generation ${genId}`);
  }

  async function sendTurn(app: ReturnType<typeof buildApp>, convId: string, content: string, key: string) {
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content },
    });
    expect(msgRes.statusCode).toBe(201);
    const msgId = (msgRes.json() as { message: { id: string } }).message.id;
    const gRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': key },
      payload: { message_ids: [msgId] },
    });
    expect(gRes.statusCode, gRes.body).toBe(202);
    const created = (gRes.json() as { generation: { generation_id: string; runtime_snapshot: Record<string, unknown> } }).generation;
    const terminal = await waitTerminal(app, created.generation_id);
    const msgsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
    });
    const assistantMsg = (msgsRes.json() as { messages: Array<{ conversation_seq: number; role: string; content: string }> }).messages
      .sort((a, b) => a.conversation_seq - b.conversation_seq)
      .filter((m) => m.role === 'assistant')
      .at(-1);
    const genRow = await new GenerationRepository(t.db).findById(created.generation_id);
    return { msgId, created, terminal, assistantContent: assistantMsg?.content ?? '', genRow };
  }

  it('preserves P1/P2A default-closed behavior when KIRO_CLI_MEMORY_ENABLED=false', async () => {
    const { app, kiroProcessManager } = makeApp({ enabled: true, toolsEnabled: true, memoryEnabled: false });
    const { cookie } = await seedAuthUser(app);
    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: { cookie } });
    expect(statusRes.json()).toMatchObject({ enabled: true, tools_enabled: true, memory_enabled: false });
    expect(kiroProcessManager.isMemoryEnabled()).toBe(false);

    const { actor, conv } = await seedKiroAgent(app, 'kiro-p2b-closed');
    const memorySvc = new ManagedMemoryService(t.db);
    await memorySvc.saveSettings(actor.id, { memory: 'managed', tools: {} });
    await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '封闭期记忆',
      content: 'SECRET-CLOSED-NONCE-111',
      keywords: ['封闭关键词'],
      read_policy: 'RECALL',
    });

    const turn = await sendTurn(app, conv.id, '聊聊封闭关键词', 'p2b-closed-1');
    expect(turn.terminal.status).toBe('completed');
    const snap = turn.genRow?.runtimeSnapshot as { memory_recall?: unknown; tools?: Array<{ name: string }> };
    expect(snap.memory_recall).toBeUndefined();
    const toolNames = (snap.tools ?? []).map((x) => x.name);
    expect(toolNames).toEqual(['list_avatar_gallery', 'set_my_avatar']);
    expect(toolNames.some((n) => n.startsWith('memory_') || TODO_TOOL_NAMES.has(n))).toBe(false);
    expect(turn.assistantContent).not.toContain('SECRET-CLOSED-NONCE-111');
    expect(await countRows(t.pool, 'memory_recall_epoch_delivery_v1')).toBe(0);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
  });

  it('injects 4 fixed cards + ALWAYS into isolated steering and deduplicates RECALL across new, reuse, load, and rebuild', async () => {
    const { app, kiroProcessManager } = makeApp({ enabled: true, toolsEnabled: true, memoryEnabled: true });
    await seedAuthUser(app);
    const { actor, conv } = await seedKiroAgent(app, 'kiro-p2b-recall');
    const memorySvc = new ManagedMemoryService(t.db);
    await memorySvc.saveSettings(actor.id, { memory: 'managed', tools: {} });

    const anchors = await memorySvc.anchors(actor.id);
    expect(anchors.length).toBeGreaterThanOrEqual(4);
    for (const anchor of anchors) {
      await memorySvc.mutate(actor.id, 'update', {
        id: anchor.id,
        expected_version: anchor.version,
        content: `ANCHOR-${anchor.section}-NONCE-901`,
      });
    }
    await memorySvc.mutate(actor.id, 'create', {
      section: 'AGREEMENTS',
      title: '常驻约定',
      content: 'ALWAYS-RULE-NONCE-902',
      keywords: [],
      read_policy: 'ALWAYS',
    });
    const r1 = (await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '草莓约定',
      content: 'RECALL-BERRY-NONCE-101',
      keywords: ['草莓'],
      read_policy: 'RECALL',
    })) as { id: string };
    await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '风铃约定',
      content: 'RECALL-CHIME-NONCE-202',
      keywords: ['风铃'],
      read_policy: 'RECALL',
    });
    await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '银杏约定',
      content: 'RECALL-GINKGO-NONCE-303',
      keywords: ['银杏'],
      read_policy: 'RECALL',
    });

    // Turn 1 (new): 4 fixed + ALWAYS in steering; r1 in prompt; r2 & r3 absent
    const t1 = await sendTurn(app, conv.id, '今天想吃草莓蛋糕', 'p2b-rec-1');
    expect(t1.terminal.status).toBe('completed');
    const run1 = await new KiroGenerationRunRepository(t.db).findByGeneration(t1.created.generation_id);
    expect(run1?.sessionMode).toBe('new');
    expect(t1.assistantContent).toContain('RECALL-BERRY-NONCE-101');
    expect(t1.assistantContent).toContain('我想起……');
    expect(t1.assistantContent).not.toContain('RECALL-CHIME-NONCE-202');
    expect(t1.assistantContent).not.toContain('RECALL-GINKGO-NONCE-303');

    const steeringPath = join(tempDir, 'ws', `agent-${actor.id}`, `conv-${conv.id}`, '.kiro', 'steering', 'yanlan-persona.md');
    const steeringText = readFileSync(steeringPath, 'utf8');
    expect(steeringText).toContain('ANCHOR-AI_PROFILE-NONCE-901');
    expect(steeringText).toContain('ANCHOR-USER_PROFILE-NONCE-901');
    expect(steeringText).toContain('ANCHOR-ANNIVERSARIES-NONCE-901');
    expect(steeringText).toContain('ANCHOR-INTIMACY-NONCE-901');
    expect(steeringText).toContain('ALWAYS-RULE-NONCE-902');

    const ledger1 = (await t.pool.query('SELECT memory_id, generation_id FROM memory_recall_epoch_delivery_v1 ORDER BY delivered_at')).rows;
    expect(ledger1).toEqual([{ memory_id: r1.id, generation_id: t1.created.generation_id }]);

    // Turn 2 (reuse): trigger matches BOTH 草莓 (already delivered) and 风铃 (new) -> r1 deduped, r2 delivered!
    const t2 = await sendTurn(app, conv.id, '草莓和风铃一起买吧', 'p2b-rec-2');
    expect(t2.terminal.status).toBe('completed');
    const run2 = await new KiroGenerationRunRepository(t.db).findByGeneration(t2.created.generation_id);
    expect(run2?.sessionMode).toBe('reuse');
    expect(t2.assistantContent).toContain('RECALL-CHIME-NONCE-202');
    expect(t2.assistantContent).not.toContain('RECALL-BERRY-NONCE-101');
    expect(t2.assistantContent).not.toContain('<conversation_history>');

    // Recycle Kiro process -> Turn 3 (load): r1/r2 deduped, r3 delivered!
    await kiroProcessManager.stopChild('test_recycle');
    const t3 = await sendTurn(app, conv.id, '再去看看草莓、风铃和银杏', 'p2b-rec-3');
    expect(t3.terminal.status).toBe('completed');
    const run3 = await new KiroGenerationRunRepository(t.db).findByGeneration(t3.created.generation_id);
    expect(run3?.sessionMode).toBe('load');
    expect(t3.assistantContent).toContain('RECALL-GINKGO-NONCE-303');
    expect(t3.assistantContent).not.toContain('RECALL-BERRY-NONCE-101');
    expect(t3.assistantContent).not.toContain('RECALL-CHIME-NONCE-202');

    // Update USER_PROFILE fixed card -> Turn 4 triggers new (configuration_changed), steering updated,
    // and previously delivered RECALL stays only in bounded <conversation_history> without a new RECALL event!
    const userCard = (await memorySvc.anchors(actor.id)).find((x) => x.section === 'USER_PROFILE')!;
    await memorySvc.mutate(actor.id, 'update', {
      id: userCard.id,
      expected_version: userCard.version,
      content: 'ANCHOR-USER_PROFILE-UPDATED-999',
    });
    const t4 = await sendTurn(app, conv.id, '再聊一次草莓蛋糕', 'p2b-rec-4');
    expect(t4.terminal.status).toBe('completed');
    expect((t4.created.runtime_snapshot as { kiro?: { mode: string; rebuildReason: string } }).kiro).toMatchObject({
      mode: 'new',
      rebuildReason: 'configuration_changed',
    });
    expect(readFileSync(steeringPath, 'utf8')).toContain('ANCHOR-USER_PROFILE-UPDATED-999');
    expect(t4.assistantContent).toContain('<conversation_history>');
    expect(t4.assistantContent).toContain('RECALL-BERRY-NONCE-101');
    // r1 was NOT re-recorded as a new recall delivery on t4
    const t4Snap = t4.genRow?.runtimeSnapshot as { memory_recall?: { items?: Array<{ policy?: string }> } };
    expect((t4Snap.memory_recall?.items ?? []).filter((i) => i.policy === 'RECALL')).toEqual([]);
    const r1Ledger = (
      await t.pool.query('SELECT generation_id FROM memory_recall_epoch_delivery_v1 WHERE memory_id = $1', [r1.id])
    ).rows[0] as { generation_id: string };
    expect(r1Ledger.generation_id).toBe(t1.created.generation_id);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);
  });

  it('supports active & shadow reviewer flows, ALWAYS exemption, fallback, and stale-source guard', async () => {
    const reviewerInputs: ReviewInput[] = [];
    let reviewerMode: 'select_first' | 'throw' = 'select_first';
    const runner: ReviewerRunner = async (input, _signal, beforeSend) => {
      reviewerInputs.push(input);
      await beforeSend(400, 128);
      if (reviewerMode === 'throw') {
        throw new ReviewerError('reviewer_provider_failed');
      }
      return {
        selected_ids: input.candidates.length > 0 ? [input.candidates[0]!.id] : [],
        status: input.candidates.length > 0 ? 'selected' : 'empty',
        durationMs: 12,
        inputTokens: 40,
        outputTokens: 12,
        finishReason: 'stop',
        estimatedInput: 400,
        outputLimit: 128,
      };
    };

    const { app, secrets } = makeApp({ enabled: true, toolsEnabled: true, memoryEnabled: true, reviewerRunner: runner });
    await seedAuthUser(app);
    const { actor, conv } = await seedKiroAgent(app, 'kiro-p2b-reviewer');
    const memorySvc = new ManagedMemoryService(t.db);
    await memorySvc.saveSettings(actor.id, { memory: 'managed', tools: {} });
    await memorySvc.mutate(actor.id, 'create', {
      section: 'AGREEMENTS',
      title: '常驻规则',
      content: 'ALWAYS-EXEMPT-NONCE-777',
      keywords: ['蓝莓'],
      read_policy: 'ALWAYS',
    });
    const rec = (await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '蓝莓松饼',
      content: 'ACTIVE-REVIEW-BLUEBERRY-NONCE-888',
      keywords: ['蓝莓'],
      read_policy: 'RECALL',
    })) as { id: string };

    // Configure reviewer model + active retrieval + shadow config
    const conn = await new ProviderConnectionRepository(t.db).create({
      provider: 'openai-compatible',
      name: 'reviewer-conn',
      baseUrl: 'https://fictional.example/v1',
      keyRef: 'fixture-rev-key',
      apiKeyCiphertext: Buffer.from(await secrets.encrypt('fixture-secret')),
    });
    await new ProviderModelRepository(t.db).upsertMany(conn.id, [{ modelId: 'rev-model', contextLength: 32768 }], new Date());
    const retrieval = new MemoryRetrievalService(t.db, secrets);
    await retrieval.saveModel('reviewer', { connection_id: conn.id, model: 'rev-model' }, 0);
    const revModel = await retrieval.resolved('reviewer');
    const reviewerSvc = new RecallReviewerService(retrieval, runner);
    await reviewerSvc.save(actor.id, {
      version: 0,
      mode: 'shadow',
      formal_mode: 'v1',
      retrieval_version: 0,
      consent: true,
      output_policy: REVIEWER_OUTPUT_POLICY,
      fingerprint: reviewerConsentFingerprint(revModel!.fingerprint),
      daily_requests: 20,
      daily_tokens: 40000,
    });

    // Turn 1 (active reviewer, new): final approved RECALL injected into Kiro prompt, ALWAYS exempt from candidates!
    const t1 = await sendTurn(app, conv.id, '好想吃蓝莓松饼', 'p2b-act-1');
    expect(t1.terminal.status).toBe('completed');
    expect(reviewerInputs).toHaveLength(1);
    expect(reviewerInputs[0]!.candidates.map((c) => c.id)).toEqual([rec.id]);
    expect(t1.assistantContent).toContain('ACTIVE-REVIEW-BLUEBERRY-NONCE-888');

    // Turn 2 (active reviewer, reuse): rec already delivered in this Kiro session -> suppressed (no_candidates)
    const t2 = await sendTurn(app, conv.id, '蓝莓味道怎么样', 'p2b-act-2');
    expect(t2.terminal.status).toBe('completed');
    expect(t2.assistantContent).not.toContain('ACTIVE-REVIEW-BLUEBERRY-NONCE-888');

    // Turn 3 (fallback when reviewer fails on new RECALL item)
    reviewerMode = 'throw';
    await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '柠檬派',
      content: 'FALLBACK-LEMON-NONCE-999',
      keywords: ['柠檬'],
      read_policy: 'RECALL',
    });
    const t3 = await sendTurn(app, conv.id, '今天想吃柠檬派', 'p2b-act-3');
    expect(t3.terminal.status).toBe('completed');
    expect(t3.assistantContent).toContain('FALLBACK-LEMON-NONCE-999');
    expect((t3.genRow?.runtimeSnapshot as { memory_recall?: { retrieval?: { reason?: string } } }).memory_recall?.retrieval?.reason).toContain('keyword_fallback');

    // Shadow mode check on completed generation when formal_mode is classic
    reviewerMode = 'select_first';
    await t.pool.query("UPDATE memory_retrieval_config_v2 SET mode = 'off', version = version + 1 WHERE agent_id = $1", [actor.id]);
    const t4 = await sendTurn(app, conv.id, '聊聊普通话题', 'p2b-shd-4');
    expect(t4.terminal.status).toBe('completed');
    const worker = new RecallReviewerWorker(reviewerSvc);
    await worker.tick();
    const shadowRow = (
      await t.pool.query('SELECT status, execution_mode FROM memory_reviewer_run_v1 WHERE generation_id = $1', [t4.created.generation_id])
    ).rows[0] as { status: string; execution_mode: string } | undefined;
    expect(shadowRow).toMatchObject({ status: 'completed', execution_mode: 'shadow' });
  });

  it('handles abort before/after dispatch, crash, same-turn write anti-re-recall, retry, edit, and epoch rotation', async () => {
    let holdReviewer: (() => void) | undefined;
    const runner: ReviewerRunner = async (input, signal, beforeSend) => {
      await beforeSend(200, 64);
      if (input.currentUserText.includes('HOLD_REVIEW')) {
        await new Promise<void>((resolveHold) => {
          holdReviewer = resolveHold;
          signal.addEventListener('abort', () => resolveHold(), { once: true });
        });
        if (signal.aborted) throw new ReviewerError('reviewer_cancelled');
      }
      return {
        selected_ids: input.candidates.map((c) => c.id),
        status: input.candidates.length > 0 ? 'selected' : 'empty',
        durationMs: 5,
        inputTokens: 10,
        outputTokens: 5,
        finishReason: 'stop',
        estimatedInput: 200,
        outputLimit: 64,
      };
    };

    const { app, secrets } = makeApp({ enabled: true, toolsEnabled: true, memoryEnabled: true, reviewerRunner: runner });
    await seedAuthUser(app);
    const { actor, conv } = await seedKiroAgent(app, 'kiro-p2b-edge');
    const memorySvc = new ManagedMemoryService(t.db);
    await memorySvc.saveSettings(actor.id, { memory: 'managed', tools: {} });
    const rec = (await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '橘子糖',
      content: 'RECALL-ORANGE-NONCE-555',
      keywords: ['橘子糖'],
      read_policy: 'RECALL',
    })) as { id: string };

    // Turn 1 establishes a live Kiro session (sessId)
    const t1 = await sendTurn(app, conv.id, '吃一颗橘子糖', 'p2b-edge-1');
    expect(t1.terminal.status).toBe('completed');
    const binding1 = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(binding1?.status).toBe('idle');
    const originalSessionId = binding1?.kiroSessionId;
    expect(originalSessionId).toBeTruthy();

    // Enable active reviewer and test abort BEFORE prompt dispatch (while reviewer is held) -> keeps session idle!
    const conn = await new ProviderConnectionRepository(t.db).create({
      provider: 'openai-compatible',
      name: 'edge-rev',
      baseUrl: 'https://fictional.example/v1',
      keyRef: 'fixture-edge-rev',
      apiKeyCiphertext: Buffer.from(await secrets.encrypt('sec')),
    });
    await new ProviderModelRepository(t.db).upsertMany(conn.id, [{ modelId: 'rev-edge', contextLength: 32768 }], new Date());
    const retrieval = new MemoryRetrievalService(t.db, secrets);
    await retrieval.saveModel('reviewer', { connection_id: conn.id, model: 'rev-edge' }, 0);
    await new RecallReviewerService(retrieval, runner).save(actor.id, {
      version: 0,
      mode: 'off',
      formal_mode: 'v1',
      retrieval_version: 0,
    });

    await memorySvc.mutate(actor.id, 'create', {
      section: 'DAILY',
      title: '核桃仁',
      content: 'RECALL-WALNUT-NONCE-556',
      keywords: ['核桃'],
      read_policy: 'RECALL',
    });

    const mHold = (
      await (
        await app.inject({
          method: 'POST',
          url: `/api/v1/conversations/${conv.id}/messages`,
          headers: AUTH,
          payload: { content: 'HOLD_REVIEW 核桃' },
        })
      ).json()
    ).message.id as string;
    const gHoldRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2b-hold-abort' },
      payload: { message_ids: [mHold] },
    });
    const gHoldId = (gHoldRes.json() as { generation: { generation_id: string } }).generation.generation_id;
    await expect.poll(() => Boolean(holdReviewer), { timeout: 5_000 }).toBe(true);
    const abortHold = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${gHoldId}/abort`,
      headers: AUTH,
      payload: {},
    });
    expect(abortHold.statusCode).toBe(200);
    holdReviewer?.();
    await waitTerminal(app, gHoldId);
    const bindingAfterPreAbort = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(bindingAfterPreAbort?.status).toBe('idle');
    expect(bindingAfterPreAbort?.kiroSessionId).toBe(originalSessionId);

    // Disable active reviewer back to classic for deterministic cancel-after-dispatch & same-turn write tests
    await t.pool.query("UPDATE memory_retrieval_config_v2 SET mode = 'off', version = version + 1 WHERE agent_id = $1", [actor.id]);

    // Abort AFTER prompt dispatch -> invalidates Kiro session so next turn rebuilds cleanly!
    const mCancel = (
      await (
        await app.inject({
          method: 'POST',
          url: `/api/v1/conversations/${conv.id}/messages`,
          headers: AUTH,
          payload: { content: '[scenario:cancel]' },
        })
      ).json()
    ).message.id as string;
    const gCancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2b-post-abort' },
      payload: { message_ids: [mCancel] },
    });
    const gCancelId = (gCancelRes.json() as { generation: { generation_id: string } }).generation.generation_id;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const kiroRun = await new KiroGenerationRunRepository(t.db).findByGeneration(gCancelId);
      const genRow = await new GenerationRepository(t.db).findById(gCancelId);
      if (kiroRun?.status === 'running' && genRow?.status === 'streaming') {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    await app.inject({ method: 'POST', url: `/api/v1/generations/${gCancelId}/abort`, headers: AUTH, payload: {} });
    await waitTerminal(app, gCancelId);
    const bindingAfterPostAbort = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(bindingAfterPostAbort?.status).toBe('invalidated');
    expect(bindingAfterPostAbort?.kiroSessionId).toBeNull();

    // Crash mid-turn -> failed generation & invalidated Kiro binding -> next turn rebuilds cleanly
    const tCrash = await sendTurn(app, conv.id, '[scenario:crash]', 'p2b-crash-1');
    expect(tCrash.terminal.status).toBe('failed');
    const bindingAfterCrash = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(bindingAfterCrash?.status).toBe('invalidated');
    expect(bindingAfterCrash?.kiroSessionId).toBeNull();

    // Same-turn write via Kiro bridge (`memory_create`) + retry (`prior_tool_results` read-only, zero duplicate write!)
    const createPrompt =
      '写入并聊聊樱桃派 ' +
      encodeSpec([
        {
          serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
          toolName: 'memory_create',
          skipIfPriorToolResults: true,
          args: {
            section: 'DAILY',
            title: '樱桃派笔记',
            content: 'SAME-TURN-CHERRY-NONCE-444',
            keywords: ['樱桃派'],
            read_policy: 'RECALL',
          },
        },
      ]);
    const tWrite = await sendTurn(app, conv.id, createPrompt, 'p2b-write-1');
    expect(tWrite.terminal.status).toBe('completed');
    expect((tWrite.created.runtime_snapshot as { kiro?: { mode: string } }).kiro?.mode).toBe('new');
    // Newly written memory was NOT recalled in tWrite
    expect((tWrite.genRow?.runtimeSnapshot as { memory_recall?: { items?: Array<{ title?: string }> } }).memory_recall?.items?.some((i) => i.title === '樱桃派笔记')).toBe(false);
    const cherriesBeforeRetry = await memorySvc.search(actor.id, { query: '樱桃派笔记' });
    expect(cherriesBeforeRetry).toHaveLength(1);

    // Retry tWrite -> uses mode='new' with <prior_tool_results>, does NOT re-execute memory_create!
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${tWrite.created.generation_id}/retry`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2b-retry-write-1' },
      payload: {},
    });
    expect(retryRes.statusCode).toBe(202);
    const retryGenId = (retryRes.json() as { generation: { generation_id: string } }).generation.generation_id;
    const retryTerm = await waitTerminal(app, retryGenId);
    expect(retryTerm.status).toBe('completed');
    expect(await memorySvc.search(actor.id, { query: '樱桃派笔记' })).toHaveLength(1);

    // Edit last user message (`GET /api/v1/conversations/:id/last-turn` + `POST /last-turn/generate`)
    const lastTurnStateRes = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/last-turn`,
      headers: AUTH,
    });
    expect(lastTurnStateRes.statusCode, lastTurnStateRes.body).toBe(200);
    const lastTurnState = lastTurnStateRes.json() as { version: number };
    const lastTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/last-turn/generate`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2b-edit-last-turn-1' },
      payload: {
        message_id: tWrite.msgId,
        expected_content: createPrompt,
        expected_version: lastTurnState.version,
        content: '编辑后的消息：聊聊普通事情',
      },
    });
    expect(lastTurnRes.statusCode, lastTurnRes.body).toBe(202);
    const regenId = (lastTurnRes.json() as { generation: { generation_id: string } }).generation.generation_id;
    const regenTerm = await waitTerminal(app, regenId);
    expect(regenTerm.status).toBe('completed');

    // Simulate Epoch rotation -> context_epoch_changed rebuilds Kiro session and allows rec (橘子糖) to recall again!
    const newEpochId = ulid();
    const maxSeqRow = (await t.pool.query('SELECT coalesce(max(conversation_seq), 0)::int AS m FROM message WHERE conversation_id = $1', [conv.id])).rows[0] as { m: number };
    await t.pool.query(
      'INSERT INTO context_epoch_v1(id, conversation_id, ordinal, boundary_user_seq, basis_message_ids, basis_generation_ids, task_id, created_at) VALUES($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, now())',
      [newEpochId, conv.id, 1, maxSeqRow.m, JSON.stringify([]), JSON.stringify([]), ulid()],
    );
    await t.pool.query('UPDATE conversation SET current_epoch_id = $1 WHERE id = $2', [newEpochId, conv.id]);

    const tNewEpoch = await sendTurn(app, conv.id, '新周期再吃一颗橘子糖', 'p2b-epoch-1');
    expect(tNewEpoch.terminal.status).toBe('completed');
    expect((tNewEpoch.created.runtime_snapshot as { kiro?: { mode: string; rebuildReason: string } }).kiro).toMatchObject({
      mode: 'new',
      rebuildReason: 'context_epoch_changed',
    });
    expect(tNewEpoch.assistantContent).toContain('RECALL-ORANGE-NONCE-555');
    expect(
      (await t.pool.query('SELECT count(*)::int AS c FROM memory_recall_epoch_delivery_v1 WHERE memory_id = $1', [rec.id])).rows[0],
    ).toMatchObject({ c: 2 });
  });

  it('isolates multi-conversation, cross-assistant, provider switching, and executes all memory_* + todo tools with checkup worker', async () => {
    const { app, secrets } = makeApp({
      enabled: true,
      toolsEnabled: true,
      memoryEnabled: true,
    });
    const { cookie } = await seedAuthUser(app);
    const { actor: agentA, conv: convA1 } = await seedKiroAgent(app, 'kiro-p2b-agent-a');
    const convA2 = await new ConversationRepository(t.db).create({ agentId: agentA.id, title: 'Agent A 会话2' });
    const { actor: agentB, conv: convB } = await seedKiroAgent(app, 'kiro-p2b-agent-b');

    const memorySvc = new ManagedMemoryService(t.db);
    await memorySvc.saveSettings(agentA.id, { memory: 'managed', tools: {} });
    await memorySvc.saveSettings(agentB.id, { memory: 'managed', tools: {} });

    const memA = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: 'A的独有记忆',
      content: 'AGENT-A-ONLY-NONCE',
      keywords: ['独有'],
      read_policy: 'RECALL',
    })) as { id: string };
    const memB = (await memorySvc.mutate(agentB.id, 'create', {
      section: 'DAILY',
      title: 'B的私密记忆',
      content: 'AGENT-B-SECRET-NONCE',
      keywords: ['独有'],
      read_policy: 'RECALL',
    })) as { id: string };

    // ConvA1 receives memA; ConvA2 (same agent, different conversation) MUST still receive memA!
    const ta1 = await sendTurn(app, convA1.id, '聊聊独有', 'p2b-iso-a1');
    const ta2 = await sendTurn(app, convA2.id, '聊聊独有', 'p2b-iso-a2');
    expect(ta1.assistantContent).toContain('AGENT-A-ONLY-NONCE');
    expect(ta1.assistantContent).not.toContain('AGENT-B-SECRET-NONCE');
    expect(ta2.assistantContent).toContain('AGENT-A-ONLY-NONCE');

    // Cross-assistant tool isolation: Agent A attempting memory_get on memB fails, social_person_get denied!
    const tIsoTool = await sendTurn(
      app,
      convA1.id,
      encodeSpec([
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'social_person_get', args: { id: memB.id } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_get', args: { id: memB.id } },
      ]),
      'p2b-iso-tool',
    );
    expect(tIsoTool.terminal.status).toBe('completed');
    const callsIso = await new ToolCallRepository(t.db).listByGeneration(tIsoTool.created.generation_id);
    expect(callsIso.some((c) => c.toolName === 'social_person_get')).toBe(false);
    expect(callsIso.find((c) => c.toolName === 'memory_get')?.status).toBe('failed');

    // Full 11 core memory_* tool coverage on Agent A
    const mOp = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'AI_OPINIONS',
      title: 'AI观点卡',
      content: '初始观点内容',
      keywords: ['观点'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const mSplit = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '待拆分卡',
      content: '第一段事件；第二段事件。',
      keywords: ['拆分'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const mMerge1 = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '合并源1',
      content: '源1正文',
      keywords: ['合并'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const mMerge2 = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '合并源2',
      content: '源2正文',
      keywords: ['合并'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const mDel = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '待删卡',
      content: '即将删除',
      keywords: ['删除'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const fixedAnchor = (await memorySvc.anchors(agentA.id)).find((x) => x.section === 'ANNIVERSARIES')!;

    const tAllMemTools = await sendTurn(
      app,
      convA1.id,
      encodeSpec([
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_search', args: { query: '独有' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_get', args: { id: memA.id } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_update', args: { id: memA.id, edits: [{ append_to_body: '补充细节' }], reason: '补全' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_append', args: { id: memA.id, content: '追加内容' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_get', args: { id: mOp.id } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_change_opinion', args: { id: mOp.id, new_content: '更新后的观点', change_kind: 'change', reason: '新理解' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_link', args: { from_id: memA.id, to_id: mOp.id, kind: 'same_topic' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_split', args: { id: mSplit.id, retain_sources: false, reason: '分开记录', parts: [{ title: '拆A', content: '段1', keywords: ['a'], read_policy: 'MANUAL' }, { title: '拆B', content: '段2', keywords: ['b'], read_policy: 'MANUAL' }] } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_merge', args: { sources: [{ id: mMerge1.id }, { id: mMerge2.id }], retain_sources: false, reason: '合并主题', result: { title: '合并结果', content: '合并后正文', keywords: ['合'], read_policy: 'MANUAL' } } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_clear', args: { id: fixedAnchor.id, reason: '测试清空' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'memory_delete', args: { id: mDel.id, reason: '测试删除' } },
      ]),
      'p2b-all-11-mem',
    );
    expect(tAllMemTools.terminal.status).toBe('completed');
    const calls11 = await new ToolCallRepository(t.db).listByGeneration(tAllMemTools.created.generation_id);
    expect(calls11).toHaveLength(11);
    expect(calls11.every((c) => c.status === 'completed')).toBe(true);
    expect((await memorySvc.get(agentA.id, fixedAnchor.id)).content).toBe('');

    // Checkup worker + all 4 memory todo tools for Kiro agent!
    const oldMem1 = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '陈旧记忆1',
      content: '很久以前的日常事件',
      keywords: ['陈旧1'],
      read_policy: 'MANUAL',
    })) as { id: string };
    const oldMem2 = (await memorySvc.mutate(agentA.id, 'create', {
      section: 'DAILY',
      title: '陈旧记忆2',
      content: '另一条需要保留的日常事件',
      keywords: ['陈旧2'],
      read_policy: 'MANUAL',
    })) as { id: string };
    // Verify selectCandidates excludes fixed cards / ALWAYS anchors
    const nowCheck = new Date();
    await t.pool.query('UPDATE managed_memory SET created_at = $1 WHERE id = $2', [new Date(nowCheck.getTime() - 20 * 86400000), oldMem1.id]);
    const selectedCheck = await selectCandidates(
      t.db,
      agentA.id,
      { agent_id: agentA.id, ...CHECKUP_DEFAULTS },
      localDay(nowCheck, 'Asia/Shanghai'),
      nowCheck,
    );
    expect(selectedCheck.items.some((c) => c.refs.some((r) => r.id === fixedAnchor.id))).toBe(false);
    expect(selectedCheck.items.some((c) => c.refs.some((r) => r.id === oldMem1.id))).toBe(true);

    const checkSvc = new MemoryCheckService(t.db);
    const runId = ulid();
    await t.pool.query(
      "INSERT INTO memory_check_run_v2(id, agent_id, target_day, timezone, config_version, status) VALUES($1, $2, (now() AT TIME ZONE 'Asia/Shanghai')::date, 'Asia/Shanghai', 0, 'completed')",
      [runId, agentA.id],
    );
    const checkRun = (await t.pool.query('SELECT *, target_day::text AS target_day FROM memory_check_run_v2 WHERE id = $1', [runId])).rows[0] as CheckRun;
    const srcs = await sources(t.db, agentA.id, [oldMem1.id, oldMem2.id]);
    await t.db.transaction(async (db) => {
      await checkSvc.publish(db, checkRun, { refs: [ref(srcs[0]!)], kinds: ['stale_review'], check_kind: 'stale_review', evidence: {} }, new Date());
      await checkSvc.publish(db, checkRun, { refs: [ref(srcs[1]!)], kinds: ['stale_review'], check_kind: 'stale_review', evidence: {} }, new Date());
    });
    const todosRes = await app.inject({ method: 'GET', url: `/api/v1/agents/${agentA.id}/memory-todos`, headers: { cookie } });
    expect(todosRes.statusCode).toBe(200);
    const todos = (todosRes.json() as { items: Array<{ id: string }> }).items;
    expect(todos).toHaveLength(2);

    const tTodos = await sendTurn(
      app,
      convA1.id,
      encodeSpec([
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'list_memory_todos', args: {} },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'get_memory_todo', args: { id: todos[0]!.id } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'apply_memory_todo', args: { id: todos[0]!.id, action: 'update', content: '待办更新后的正文' } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'get_memory_todo', args: { id: todos[1]!.id } },
        { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'resolve_memory_todo', args: { id: todos[1]!.id, outcome: 'kept', reason: '确认仍然准确，保留原样' } },
      ]),
      'p2b-todos-1',
    );
    expect(tTodos.terminal.status).toBe('completed');
    const todoCalls = await new ToolCallRepository(t.db).listByGeneration(tTodos.created.generation_id);
    expect(todoCalls.every((c) => c.status === 'completed')).toBe(true);
    expect((await checkSvc.todo(agentA.id, todos[0]!.id)).status).toBe('handled');
    expect((await checkSvc.todo(agentA.id, todos[1]!.id)).status).toBe('kept');

    // Provider switch check: switch convB's agentB from kiro-cli -> openrouter -> kiro-cli (triggers history_diverged rebuild)
    const orConn = await new ProviderConnectionRepository(t.db).create({
      provider: 'openrouter',
      name: 'or-switch',
      baseUrl: 'https://openrouter.ai/api/v1',
      keyRef: 'fixture-or-key',
      apiKeyCiphertext: Buffer.from(await secrets.encrypt('or-sec')),
    });
    await new ProviderModelRepository(t.db).upsertMany(orConn.id, [{ modelId: 'openai/gpt-4o-mini', contextLength: 32768 }], new Date());
    const tb1 = await sendTurn(app, convB.id, 'Kiro 第一轮', 'p2b-sw-1');
    expect(tb1.terminal.status).toBe('completed');
    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agentB.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'openrouter', provider_connection_id: orConn.id, model: 'openai/gpt-4o-mini' },
    });
    // Switch back to kiro-cli -> new generation still succeeds cleanly
    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agentB.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    const tb2 = await sendTurn(app, convB.id, '切回 Kiro', 'p2b-sw-2');
    expect(tb2.terminal.status).toBe('completed');
    expect((tb2.created.runtime_snapshot as { kiro?: { mode: string } }).kiro?.mode).toBe('load');

    // Long conversation send check: 20 prior turns -> reuse sends only delta prompt without replaying 20 turns
    for (let i = 0; i < 10; i++) {
      const r = await sendTurn(app, convB.id, `长对话轮次 ${i} `.repeat(20), `p2b-long-${i}`);
      expect(r.terminal.status).toBe('completed');
    }
    const tReuseLong = await sendTurn(app, convB.id, '最后一句短消息', 'p2b-long-final');
    expect(tReuseLong.terminal.status).toBe('completed');
    expect(tReuseLong.assistantContent).not.toContain('长对话轮次 0');
    expect(tReuseLong.assistantContent).toContain('最后一句短消息');
    expect(existsSync(join(tempDir, 'ws', `agent-${agentA.id}`, `conv-${convA1.id}`, '.kiro', 'steering', 'yanlan-persona.md'))).toBe(true);
  }, 60_000);
});
