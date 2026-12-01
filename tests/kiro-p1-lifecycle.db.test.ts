import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { KiroProcessManager } from '../src/kiro-acp/index.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AttachmentAssetRepository,
  ConversationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageAttachmentRepository,
  MessageRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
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

runIfDb('Kiro CLI P1 isolated PostgreSQL lifecycle & security integration', () => {
  let t: TestDb;
  let tempDir: string;
  const activeApps: Array<{ close: () => Promise<void> }> = [];

  beforeAll(async () => {
    t = await createTestDb(url!);
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kiro-db-test-'));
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

  function makeApp(enabled = true) {
    const kiroProcessManager = new KiroProcessManager({
      enabled,
      binaryPath: process.execPath,
      binaryArgs: [MOCK_ACP_SCRIPT],
      homeDir: tempDir,
      dataDir: tempDir,
      workspaceRoot: join(tempDir, 'ws'),
      idleTimeoutMs: 60_000,
      memoryMaxMb: 1024,
      turnTimeoutMs: 15_000,
    });
    const app = buildApp({
      config: testConfig({ kiroCliEnabled: enabled, readingEnabled: true }),
      db: t.db,
      secretStore: new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='),
      logger: false,
      kiroProcessManager,
    });
    activeApps.push(app);
    return { app, kiroProcessManager };
  }

  async function setupCookieHeaders(app: ReturnType<typeof buildApp>) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: AUTH,
      payload: { username: 'kirotest', password: 'TestPassword123!' },
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'kirotest', password: 'TestPassword123!' },
    });
    const cookie = loginRes.cookies.find((c) => c.value)?.name
      ? loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      : '';
    return { cookie };
  }

  async function seedAgentAndConv(opts: { systemPrompt?: string } = {}) {
    const actor = await new ActorRepository(t.db).create({
      slug: `kiro-${Math.random().toString(36).slice(2)}`,
      name: 'Kiro 测试助手',
    });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor.id,
      systemPrompt: opts.systemPrompt ?? '你是檐岚，严格保留温和陪伴人格。',
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: 'Kiro 会话' });
    return { actor, conv };
  }

  async function waitTerminal(app: ReturnType<typeof buildApp>, genId: string, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = res.json() as { generation: { status: string; usage: Record<string, unknown> | null; error_code?: string | null } };
      if (!['pending', 'running', 'streaming'].includes(body.generation.status)) {
        return body.generation;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`timeout waiting generation ${genId}`);
  }

  it('toggle OFF fails closed on status/models/runtime/generation and keeps zero processes', async () => {
    const { app, kiroProcessManager } = makeApp(false);
    const cookieHeaders = await setupCookieHeaders(app);
    const { actor } = await seedAgentAndConv();

    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({ enabled: false, process_state: 'stopped' });

    const modelsRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/models', headers: cookieHeaders });
    expect(modelsRes.statusCode).toBe(500);
    expect(modelsRes.json().error.code).toBe('provider_unconfigured');

    const bindRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5' },
    });
    expect(bindRes.statusCode).toBe(500);
    expect(bindRes.json().error.code).toBe('provider_unconfigured');
    expect((await kiroProcessManager.getStatus()).process_state).toBe('stopped');
  });

  it('runs end-to-end streaming, Credits persistence, delta continuation, edit rebuild, retry rebuild, crash & cancel', async () => {
    const { app } = makeApp(true);
    const { actor, conv } = await seedAgentAndConv();

    // Reject tools:true and unknown model
    const toolsReject = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    expect(toolsReject.statusCode).toBe(400);

    const invalidModelReject = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'nonexistent-model' },
    });
    expect(invalidModelReject.statusCode).toBe(400);

    // Valid runtime bind
    const okBind = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5' },
    });
    expect(okBind.statusCode).toBe(200);

    // Turn 1
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '第一句问候' },
    });
    const g1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-g1' },
      payload: {},
    });
    expect(g1Res.statusCode).toBe(202);
    const g1Id = g1Res.json().generation.generation_id;
    const g1 = await waitTerminal(app, g1Id);
    expect(g1.status).toBe('completed');
    expect(g1.usage).toMatchObject({
      provider: 'kiro-cli',
      credits: '0.04',
      runtime_elapsed_ms: 2100,
      context_usage_percent: 12.5,
      input_tokens: null,
      output_tokens: null,
      cost_currency: null,
    });

    // Claude Code tables remain completely untouched!
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);

    const binding1 = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(binding1?.status).toBe('idle');
    expect(binding1?.kiroSessionId).toBeTruthy();

    // Check usageForMessages on GET /messages
    const msgList = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
    });
    const messagesJson = msgList.json().messages as Array<{ id: string; role: string; content: string; usage?: Record<string, unknown> }>;
    const aiMsg1 = messagesJson.find((m) => m.role === 'assistant');
    expect(aiMsg1?.usage).toMatchObject({
      provider: 'kiro-cli',
      credits: '0.04',
      runtime_elapsed_ms: 2100,
    });

    // Turn 2: steady-state delta continuation
    const m2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '第二句续聊' },
    });
    const m2Id = m2Res.json().message.id;
    const g2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-g2' },
      payload: {},
    });
    const g2Id = g2Res.json().generation.generation_id;
    const g2RunPlan = g2Res.json().generation.runtime_snapshot.kiro;
    expect(g2RunPlan.mode).toBe('load');
    await waitTerminal(app, g2Id);
    const msgsAfter2 = (
      (await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH })).json()
        .messages as Array<{ conversation_seq: number; role: string; content: string }>
    ).sort((a, b) => a.conversation_seq - b.conversation_seq);
    const aiMsg2 = msgsAfter2.filter((m) => m.role === 'assistant')[1]!;
    expect(aiMsg2.content).toContain('第二句续聊');
    expect(aiMsg2.content).not.toContain('第一句问候');

    // Edit turn 2 user message (PR #69 edit version change) -> must rebuild new session!
    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${m2Id}`,
      headers: AUTH,
      payload: { content: '修改后的第二句' },
    });
    expect(editRes.statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '编辑后的第三句' },
    });
    const g3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-g3' },
      payload: {},
    });
    expect(g3Res.statusCode).toBe(202);
    expect(g3Res.json().generation.runtime_snapshot.kiro.mode).toBe('new');
    expect(g3Res.json().generation.runtime_snapshot.kiro.rebuildReason).toBe('configuration_changed');
    await waitTerminal(app, g3Res.json().generation.generation_id);

    // Retry rebuilds fresh session
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${g3Res.json().generation.generation_id}/retry`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-retry' },
      payload: {},
    });
    expect(retryRes.statusCode).toBe(202);
    expect(retryRes.json().generation.runtime_snapshot.kiro.mode).toBe('new');
    expect(retryRes.json().generation.runtime_snapshot.kiro.rebuildReason).toBe('retry');
    await waitTerminal(app, retryRes.json().generation.generation_id);

    // Crash scenario -> fails cleanly, zero auto-retry, releases active lease
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '[scenario:crash]' },
    });
    const crashGen = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-crash' },
      payload: {},
    });
    const crashId = crashGen.json().generation.generation_id;
    const crashTerminal = await waitTerminal(app, crashId);
    expect(crashTerminal.status).toBe('failed');
    const crashRun = await new KiroGenerationRunRepository(t.db).findByGeneration(crashId);
    expect(crashRun?.status).toBe('failed');
    const bindingAfterCrash = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(bindingAfterCrash?.activeGenerationId).toBeNull();
  });

  it('rejects unsupported P1 features explicitly (attachments, wakeup, call, abort-no-credits)', async () => {
    const { app } = makeApp(true);
    const cookieHeaders = await setupCookieHeaders(app);
    const { actor, conv } = await seedAgentAndConv();
    await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5' },
    });

    // Create a user message with an attachment and assert 422 unsupported_attachment locally
    const primaryUser = await new UserAccountRepository(t.db).getPrimary();
    const asset = await new AttachmentAssetRepository(t.db).create({
      id: 'att-kiro-1',
      ownerUserId: primaryUser!.id,
      originalName: 'photo.png',
      mimeType: 'image/png',
      sizeBytes: 128,
      kind: 'image',
      storageKey: 'test/photo.png',
      sha256: 'abc',
      status: 'ready',
      metadata: {},
      createdAt: new Date(),
    });
    const msgWithAtt = await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      contentType: 'text',
      content: '看看这张图',
      status: 'complete',
      createdAt: new Date(),
    });
    await new MessageAttachmentRepository(t.db).create({
      messageId: msgWithAtt.id,
      attachmentId: asset.id,
      ordinal: 1,
      role: 'user',
      createdAt: new Date(),
    });

    const attGenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-att-reject' },
      payload: { message_ids: [msgWithAtt.id] },
    });
    expect(attGenRes.statusCode).toBe(422);
    expect(attGenRes.json().error.code).toBe('unsupported_attachment');

    // Wakeup rejected
    const wakeupRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${actor.id}/wakeups`,
      headers: cookieHeaders,
      payload: {
        config: {
          enabled: true,
          conversation_id: conv.id,
          mode: 'idle',
          idle: { min_minutes: 30, max_minutes: 60 },
          timezone: 'Asia/Shanghai',
        },
      },
    });
    expect(wakeupRes.statusCode).toBe(400);

    // Voice call rejected
    const callRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/calls`,
      headers: cookieHeaders,
      payload: { operation_key: 'k-call-1' },
    });
    expect(callRes.statusCode).toBe(400);

    // Mid-stream DB abort via POST /generations/:id/abort releases lease and leaves credits absent
    const cancelMsgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '[scenario:cancel]' },
    });
    const cancelMsgId = cancelMsgRes.json().message.id;
    const cancelGenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'k-db-cancel' },
      payload: { message_ids: [cancelMsgId] },
    });
    const cancelGenId = cancelGenRes.json().generation.generation_id;
    await new Promise((r) => setTimeout(r, 120));
    const abortRes = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${cancelGenId}/abort`,
      headers: AUTH,
      payload: {},
    });
    expect(abortRes.statusCode).toBe(200);
    const aborted = await waitTerminal(app, cancelGenId);
    expect(aborted.status).toBe('aborted');
    expect(aborted.usage?.credits ?? null).toBeNull();
    const binding = await new KiroSessionBindingRepository(t.db).findByConversation(conv.id);
    expect(binding?.activeGenerationId).toBeNull();
  });
});
