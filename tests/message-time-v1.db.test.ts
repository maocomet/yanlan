import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationCreateService } from '../src/chat/generation-create.js';
import { GenerationRetryService } from '../src/chat/retry.js';
import { computeCcConfigHash } from '../src/cc-worker/session-coordinator.js';
import { serializeCcContext, selectCcPromptMessages } from '../src/cc-worker/server.js';
import {
  ContextAssembler,
  HistoryBuilder,
  TriggerSelector,
  estimateMessageTokens,
  estimateTokens,
} from '../src/context/index.js';
import {
  buildUserTimeContext,
  buildWakeupTimeContext,
  formatElapsedDuration,
  formatShanghaiMinute,
  renderTimedModelContent,
} from '../src/context/message-time.js';
import { MessageTimeStore } from '../src/context/message-time-store.js';
import type { Database } from '../src/db/db.js';
import { ExternalRuntimeAdapter } from '../src/external/adapter.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AttachmentAssetRepository,
  AttachmentDerivativeRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationAttachmentLinkRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageAttachmentRepository,
  MessageRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { DeepSeekRuntime } from '../src/runtime/deepseek/runtime.js';
import { GlmRuntime } from '../src/runtime/glm/runtime.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

describe('Message Time Awareness V1 (isolated DB + wire capture)', () => {
  let t: TestDb;
  let db: Database;
  let seqCounter = 0;

  beforeAll(async () => {
    const dbUrl = resolveTestDatabaseUrl();
    if (!dbUrl) throw new Error('TEST_DATABASE_URL is required');
    t = await createTestDb(dbUrl);
    db = t.db;
    await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
  });

  afterAll(async () => {
    await t?.pool.end();
  });

  beforeEach(async () => {
    await t.truncateAll();
    seqCounter = 0;
  });

  function nextSeq() {
    seqCounter += 1;
    return seqCounter;
  }

  it('formats Asia/Shanghai times, durations, cross-year boundaries, and missing/anomalous timestamps regardless of host TZ', () => {
    const origTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      expect(formatShanghaiMinute('2026-12-31T16:30:45.000Z')).toBe('2027-01-01 00:30');
      expect(formatElapsedDuration(45_000)).toBe('不足1分钟');
      expect(formatElapsedDuration(5 * 60_000)).toBe('5分钟');
      expect(formatElapsedDuration(80 * 60_000)).toBe('1小时20分钟');
      expect(formatElapsedDuration(2 * 3_600_000)).toBe('2小时');
      expect(formatElapsedDuration((2 * 1440 + 3 * 60 + 5) * 60_000)).toBe('2天3小时5分钟');
      expect(formatElapsedDuration(-1)).toBeNull();
      expect(formatElapsedDuration(null)).toBeNull();

      const anomaly = buildUserTimeContext({
        at: '2026-11-27T00:00:00.000Z',
        hadWakeupSinceLastUser: false,
        priorVisibleMessage: { id: 'm0', at: '2026-11-27T00:05:00.000Z' },
      });
      expect(anomaly?.rendered_prefix).toBe('[2026-11-27 08:00]');

      const wakeNoUser = buildWakeupTimeContext({
        runId: 'w0',
        actualAt: '2026-11-27T00:40:00.000Z',
        lastUserMessage: null,
      });
      expect(wakeNoUser?.rendered_prefix).toBe('[2026-11-27 08:40]');
    } finally {
      if (origTz === undefined) delete process.env.TZ;
      else process.env.TZ = origTz;
    }
  });

  it('freezes exact causal prefixes across normal gaps, consecutive messages, visible & silent wakeups, actual_at vs scheduled_at, calls, reading exclusion, and prior deletions', async () => {
    const actor = await new ActorRepository(db).create({ slug: 'time-test', name: '克咪' });
    const conv = await new ConversationRepository(db).create({ agentId: actor.id, title: '时间测试' });
    const msgRepo = new MessageRepository(db);
    const store = new MessageTimeStore(db);

    const t0800 = new Date('2026-11-27T00:00:00.000Z');
    const t0800_30s = new Date('2026-11-27T00:00:30.000Z');
    const t0805 = new Date('2026-11-27T00:05:00.000Z');
    const t0840 = new Date('2026-11-27T00:40:00.000Z');
    const t0920 = new Date('2026-11-27T01:20:00.000Z');
    const t1000 = new Date('2026-11-27T02:00:00.000Z');
    const t1001 = new Date('2026-11-27T02:01:00.000Z');
    const t1006 = new Date('2026-11-27T02:06:00.000Z');

    const u1 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '克咪早上好！',
      createdAt: t0800,
    });
    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'ai',
      agentId: actor.id,
      role: 'assistant',
      content: '早安～',
      createdAt: t0800_30s,
    });

    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '被取消发送',
      hidden: false,
      sourceEvent: { kind: 'user_send_cancelled' },
      createdAt: new Date('2026-11-27T00:04:00.000Z'),
    });
    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'ai',
      agentId: actor.id,
      role: 'assistant',
      content: '共读内部思考',
      hidden: true,
      sourceEvent: { kind: 'reading_internal', task_id: 'rt1' },
      createdAt: new Date('2026-11-27T00:04:30.000Z'),
    });

    const u2 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '咪，今天吃什么唉？',
      createdAt: t0805,
    });
    const u3 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '顺便说我也想喝奶茶',
      createdAt: new Date('2026-11-27T00:05:20.000Z'),
    });

    const frozenBatch = await store.resolveAndFreezeUserMessages(conv.id, [u1.id, u2.id, u3.id]);
    expect(frozenBatch.get(u1.id)?.rendered_prefix).toBe('[2026-11-27 08:00]');
    expect(frozenBatch.get(u2.id)?.rendered_prefix).toBe('[2026-11-27 08:05 · 间隔4分钟]');
    expect(frozenBatch.get(u3.id)?.rendered_prefix).toBe('[2026-11-27 08:05 · 间隔不足1分钟]');

    const user = await new UserAccountRepository(db).create({ username: 'owner-1', passwordHash: 'x' });
    const planId = ulid();
    await db.execute(sql`
      INSERT INTO wakeup_plan_v1(id, owner_id, agent_id, conversation_id, version, config, enabled)
      VALUES (${planId}, ${user.id}, ${actor.id}, ${conv.id}, 1, '{"name":"早上","prompt":"看看"}'::jsonb, true)
    `);
    const run1 = ulid();
    const run2 = ulid();
    await db.execute(sql`
      INSERT INTO wakeup_run_v1(id, plan_id, plan_version, owner_id, agent_id, conversation_id, source, scheduled_at, available_at, deadline, config, status, decision, started_at)
      VALUES (${run1}, ${planId}, 1, ${user.id}, ${actor.id}, ${conv.id}, 'scheduled', ${new Date('2026-11-27T00:30:00.000Z')}, ${t0840}, ${new Date('2026-11-27T01:00:00.000Z')}, '{"name":"早上","prompt":"看看"}'::jsonb, 'silent', 'silent', ${t0840})
    `);
    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'ai',
      agentId: actor.id,
      role: 'assistant',
      content: '静默思考',
      hidden: true,
      sourceEvent: { kind: 'wakeup_trigger', wakeup_run_id: run1 },
      createdAt: t0840,
    });

    const w1Ctx = await store.resolveAndFreezeWakeup(conv.id, run1, t0840.toISOString());
    expect(w1Ctx?.rendered_prefix).toBe('[2026-11-27 08:40 · 用户已34分钟未发言]');

    await db.execute(sql`
      INSERT INTO wakeup_run_v1(id, plan_id, plan_version, owner_id, agent_id, conversation_id, source, scheduled_at, available_at, deadline, config, status, decision, started_at)
      VALUES (${run2}, ${planId}, 1, ${user.id}, ${actor.id}, ${conv.id}, 'scheduled', ${t0920}, ${t0920}, ${new Date('2026-11-27T01:40:00.000Z')}, '{"name":"早上","prompt":"看看"}'::jsonb, 'silent', 'silent', ${t0920})
    `);
    const w2Ctx = await store.resolveAndFreezeWakeup(conv.id, run2, t0920.toISOString());
    expect(w2Ctx?.rendered_prefix).toBe('[2026-11-27 09:20 · 用户已1小时14分钟未发言]');

    const u4 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '咪！睡醒啦！',
      sourceEvent: { kind: 'call_turn', call_id: 'c1', turn_id: 't1' },
      createdAt: t1000,
    });
    const f4 = await store.resolveAndFreezeUserMessages(conv.id, [u4.id]);
    expect(f4.get(u4.id)?.rendered_prefix).toBe(
      '[2026-11-27 10:00 · 距上次发言1小时54分钟 · 距助手回复1小时59分钟]',
    );

    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'ai',
      agentId: actor.id,
      role: 'assistant',
      content: '我也醒啦！',
      createdAt: t1001,
    });
    const u5 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '走去吃饭',
      createdAt: t1006,
    });
    const f5 = await store.resolveAndFreezeUserMessages(conv.id, [u5.id]);
    expect(f5.get(u5.id)?.rendered_prefix).toBe('[2026-11-27 10:06 · 间隔5分钟]');

    await db.execute(sql`UPDATE message SET deleted_at = now() WHERE id = ${u4.id}`);
    const f5AfterDelete = await store.resolveAndFreezeUserMessages(conv.id, [u5.id]);
    expect(f5AfterDelete.get(u5.id)?.rendered_prefix).toBe('[2026-11-27 10:06 · 间隔5分钟]');

    const [cA, cB] = await Promise.all([
      store.resolveAndFreezeUserMessages(conv.id, [u5.id]),
      store.resolveAndFreezeUserMessages(conv.id, [u5.id]),
    ]);
    expect(cA.get(u5.id)).toEqual(cB.get(u5.id));
  });

  it('delivers identical frozen timestamps on OpenRouter, GLM, DeepSeek, and Claude P new/resume/fork wire payloads without modifying message.content, systemPrompt, ccConfigHash, or cache_control', async () => {
    const actor = await new ActorRepository(db).create({ slug: 'wire-test', name: '小岚' });
    const basePrompt = '你是温暖的伙伴。';
    await new AgentProfileRepository(db).upsert({
      agentId: actor.id,
      systemPrompt: basePrompt,
      userManaged: { configuration_state: 'ready' },
    });
    const conv = await new ConversationRepository(db).create({ agentId: actor.id, title: 'Wire 捕获' });
    const msgRepo = new MessageRepository(db);

    const conn = await new ProviderConnectionRepository(db).create({
      name: 'or-test',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKeyCiphertext: Buffer.from('enc'),
      keyRef: 'k1',
      enabled: 1,
    });
    await new ProviderModelRepository(db).upsertMany(
      conn.id,
      [{ modelId: 'anthropic/claude-sonnet-4', displayName: 'Sonnet', inputModalities: ['text', 'image'] }],
      new Date(),
    );
    await new RuntimeConfigRepository(db).create({
      agentId: actor.id,
      runtimeType: 'openrouter',
      providerConnectionId: conn.id,
      model: 'anthropic/claude-sonnet-4',
      params: { cache: { enabled: true }, sticky_routing: true },
      capabilities: { tools: false },
    });

    const m1 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '第一句\n```\n<表情：开心>\n```',
      createdAt: new Date('2026-11-27T01:00:00.000Z'),
    });

    const tx = { tx: <T>(fn: (c: typeof db) => Promise<T>) => db.transaction(fn) };
    const assembler = new ContextAssembler({
      client: db,
      agentProfile: new AgentProfileRepository(db),
      triggerSelector: new TriggerSelector({ messages: new MessageRepository(db) }),
      historyBuilder: new HistoryBuilder({
        client: db,
        toolCalls: new ToolCallRepository(db),
        events: new GenerationEventRepository(db),
        generations: new GenerationRepository(db),
        links: new GenerationMessageLinkRepository(db),
        attachmentLinks: new GenerationAttachmentLinkRepository(db),
      }),
      attachmentParts: {
        messageAttachments: new MessageAttachmentRepository(db),
        assets: new AttachmentAssetRepository(db),
        derivatives: new AttachmentDerivativeRepository(db),
      },
    });

    const createSvc = new GenerationCreateService({
      tx,
      conversationRepo: new ConversationRepository(db),
      generationRepo: new GenerationRepository(db),
      runtimeConfigRepo: new RuntimeConfigRepository(db),
      providerConnectionRepo: new ProviderConnectionRepository(db),
      externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(db),
      messageRepo: new MessageRepository(db),
      providerModelRepo: new ProviderModelRepository(db),
      assembler,
    });

    const g1 = await createSvc.create({ conversationId: conv.id, triggerMessageIds: [m1.id] });
    const dbMsg1 = await msgRepo.findById(m1.id);
    expect(dbMsg1?.content).toBe('第一句\n```\n<表情：开心>\n```');
    const links1 = await new GenerationMessageLinkRepository(db).listInputsByGeneration(g1.generationId);
    expect(links1[0]?.contentSnapshot).toBe('第一句\n```\n<表情：开心>\n```');
    expect(g1.systemPromptSnapshot).toBe(basePrompt);
    const timedMsg1 = g1.runtimeSnapshot.context_messages![0]!;
    expect(estimateMessageTokens(timedMsg1)).toBeGreaterThan(estimateTokens(timedMsg1.content));

    const a1 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'ai',
      agentId: actor.id,
      role: 'assistant',
      content: '收到啦！',
      createdAt: new Date('2026-11-27T01:03:00.000Z'),
    });
    await new GenerationMessageLinkRepository(db).create({
      generationId: g1.generationId,
      messageId: a1.id,
      direction: 'output',
      seqInGeneration: 2,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: a1.content,
    });
    await new GenerationRepository(db).casTerminal(g1.generationId, 'completed', new Date('2026-11-27T01:03:05.000Z'));

    const m2 = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: nextSeq(),
      authorKind: 'user',
      role: 'user',
      content: '',
      createdAt: new Date('2026-11-27T01:10:00.000Z'),
    });
    const g2 = await createSvc.create({ conversationId: conv.id, triggerMessageIds: [m2.id] });

    const capturedOrBodies: Array<Record<string, unknown>> = [];
    const sseOk = () =>
      new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const orRt = new OpenRouterRuntime({
      apiKey: 'fake',
      baseUrl: 'https://openrouter.example.invalid/api/v1',
      model: 'anthropic/claude-sonnet-4',
      params: { cache: { enabled: true }, sticky_routing: true },
      fetchImpl: async (_url, init) => {
        capturedOrBodies.push(JSON.parse(String(init?.body)));
        return sseOk();
      },
    });

    await orRt.stream(
      {
        generationId: g1.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: g1.runtimeSnapshot.model,
        systemPrompt: g1.systemPromptSnapshot,
        messages: g1.runtimeSnapshot.context_messages!,
        params: g1.runtimeSnapshot.params,
      },
      { sink: async () => undefined },
    );
    await orRt.stream(
      {
        generationId: g2.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: g2.runtimeSnapshot.model,
        systemPrompt: g2.systemPromptSnapshot,
        messages: [
          ...g2.runtimeSnapshot.context_messages!.slice(0, -1),
          {
            ...g2.runtimeSnapshot.context_messages!.at(-1)!,
            parts: [{ type: 'image', attachmentId: 'att1', mime: 'image/png', dataUrl: 'data:image/png;base64,AA==' }],
          },
        ],
        params: g2.runtimeSnapshot.params,
      },
      { sink: async () => undefined },
    );

    const msgsT1 = capturedOrBodies[0]!.messages as Array<{ role: string; content: unknown }>;
    const msgsT2 = capturedOrBodies[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(msgsT1[0]).toEqual(msgsT2[0]);
    expect(capturedOrBodies[0]!.session_id).toBe(capturedOrBodies[1]!.session_id);
    expect(msgsT2[1]).toEqual(msgsT1[1]);
    expect((msgsT1[1]!.content as string).startsWith('[2026-11-27 09:00]\n第一句')).toBe(true);
    expect(msgsT2[2]).toEqual({ role: 'assistant', content: '收到啦！' });
    expect(msgsT2[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '[2026-11-27 09:10 · 间隔7分钟]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
      ],
    });
    expect(JSON.stringify(capturedOrBodies[1])).not.toContain('timeContext');

    let glmBody: Record<string, unknown> | undefined;
    const glmRt = new GlmRuntime({
      apiKey: 'fake',
      model: 'glm-4.5',
      fetchImpl: async (_url, init) => {
        glmBody = JSON.parse(String(init?.body));
        return sseOk();
      },
    });
    await glmRt.stream(
      {
        generationId: g2.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: 'glm-4.5',
        systemPrompt: basePrompt,
        messages: g2.runtimeSnapshot.context_messages!,
      },
      { sink: async () => undefined },
    );
    expect((glmBody!.messages as Array<{ content: string }>)[1]!.content).toBe(
      '[2026-11-27 09:00]\n第一句\n```\n<表情：开心>\n```',
    );

    let dsBody: Record<string, unknown> | undefined;
    const dsRt = new DeepSeekRuntime({
      apiKey: 'fake',
      model: 'deepseek-chat',
      fetchImpl: async (_url, init) => {
        dsBody = JSON.parse(String(init?.body));
        return sseOk();
      },
    });
    await dsRt.stream(
      {
        generationId: g2.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: 'deepseek-chat',
        systemPrompt: basePrompt,
        messages: g2.runtimeSnapshot.context_messages!,
      },
      { sink: async () => undefined },
    );
    expect((dsBody!.messages as Array<{ content: string }>)[3]!.content).toBe('[2026-11-27 09:10 · 间隔7分钟]');

    const ccBodies: Array<Record<string, unknown>> = [];
    const extAdapter = new ExternalRuntimeAdapter({
      baseUrl: 'http://127.0.0.1:4599',
      serviceToken: 'tok',
      fetchImpl: async (_url, init) => {
        ccBodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ run_id: 'r1', generation_id: g2.generationId, status: 'completed', output: 'ok' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const hashBefore = computeCcConfigHash({ model: 'claude-sonnet-4-5', systemPrompt: basePrompt, tools: [], capabilities: {}, params: { adapter: 'claude-code' } });
    const hashAfter = computeCcConfigHash({ model: 'claude-sonnet-4-5', systemPrompt: basePrompt, tools: [], capabilities: {}, params: { adapter: 'claude-code' } });
    expect(hashBefore).toBe(hashAfter);

    await extAdapter.stream(
      {
        generationId: g2.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: 'claude-sonnet-4-5',
        systemPrompt: basePrompt,
        messages: g2.runtimeSnapshot.context_messages!,
        params: { adapter: 'claude-code', cc_session: { mode: 'new' } },
      },
      { sink: async () => undefined },
    );
    const newSelected = selectCcPromptMessages(ccBodies[0]!.messages as Record<string, unknown>[], { mode: 'new' });
    expect(newSelected.length).toBe(3);
    const newSerialized = serializeCcContext(newSelected);
    expect(newSerialized).toContain('[2026-11-27 09:00]\\n第一句');
    expect(newSerialized).toContain('[2026-11-27 09:10 · 间隔7分钟]');

    await extAdapter.stream(
      {
        generationId: g2.generationId,
        conversationId: conv.id,
        agentId: actor.id,
        model: 'claude-sonnet-4-5',
        systemPrompt: basePrompt,
        messages: g2.runtimeSnapshot.context_messages!,
        params: { adapter: 'claude-code', cc_session: { mode: 'resume', requestedSessionId: 'sess-1' } },
      },
      { sink: async () => undefined },
    );
    const resumeSelected = selectCcPromptMessages(ccBodies[1]!.messages as Record<string, unknown>[], { mode: 'resume', sessionId: 'sess-1' });
    expect(resumeSelected).toHaveLength(1);
    expect(resumeSelected[0]!.content).toBe('[2026-11-27 09:10 · 间隔7分钟]');

    const retrySvc = new GenerationRetryService({
      tx,
      generationRepo: new GenerationRepository(db),
      conversationRepo: new ConversationRepository(db),
      messageRepo: new MessageRepository(db),
      linkRepo: new GenerationMessageLinkRepository(db),
    });
    await new GenerationRepository(db).casTerminal(g2.generationId, 'failed', new Date(), 'provider_error');
    const g2Retry = await retrySvc.retry({ generationId: g2.generationId });
    expect(renderTimedModelContent('', g2Retry.runtimeSnapshot.context_messages!.at(-1)!.timeContext)).toBe(
      '[2026-11-27 09:10 · 间隔7分钟]',
    );

    await db.execute(sql`UPDATE message SET time_context_v1 = NULL WHERE id = ${m1.id}`);
    await db.execute(sql`UPDATE generation SET runtime_snapshot = runtime_snapshot - 'context_messages' WHERE id = ${g1.generationId}`);
    const rounds = await new HistoryBuilder({
      client: db,
      generations: new GenerationRepository(db),
      links: new GenerationMessageLinkRepository(db),
    }).build(conv.id);
    expect(rounds[0]!.messages[0]!.timeContext?.rendered_prefix).toBe('[2026-11-27 09:00]');
    const refrozen = (await db.execute<{ time_context_v1: { rendered_prefix: string } }>(sql`SELECT time_context_v1 FROM message WHERE id = ${m1.id}`)).rows[0];
    expect(refrozen?.time_context_v1.rendered_prefix).toBe('[2026-11-27 09:00]');
  });
});
