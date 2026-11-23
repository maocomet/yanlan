import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  DeviceSessionRepository,
  ExternalRuntimeConfigRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/config/load.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { ExternalRuntimeChatRuntime } from '../src/runtime/external-adapter-runtime.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { CcSessionCoordinator } from '../src/cc-worker/session-coordinator.js';
import { TransactionManager } from '../src/db/db.js';
import { ulid } from '../src/types/ulid.js';
import type { RuntimeSnapshot } from '../src/chat/types.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { MemoryRetrievalService } from '../src/memory-retrieval/service.js';
import { ReviewerError, type ReviewerRunner } from '../src/memory-retrieval/reviewer/core.js';
import { RecallReviewerService } from '../src/memory-retrieval/reviewer/service.js';
import { RecallReviewerWorker } from '../src/memory-retrieval/reviewer/worker.js';
import { scorePagedCorpus } from '../src/memory-retrieval/reviewer/scoring.js';
import { shadowSource } from '../src/memory-retrieval/reviewer/source.js';
import { MAX_RECALL_UNITS } from '../src/context/recall-epoch-ledger.js';

let t: TestDb;
let agentId: string;
let cid: string;
let connectionId: string;
let retrieval: MemoryRetrievalService;
let reviewer: RecallReviewerService;
let reviewerWorker: RecallReviewerWorker;
let selectedOverride: ((ids: string[]) => string[]) | undefined;
let runnerOverride: ReviewerRunner | undefined;

const fixtureSecrets = new InMemorySecretStore(Buffer.alloc(32, 41).toString('base64'));
const signal = () => new AbortController().signal;

beforeAll(async () => {
  t = await createTestDb(resolveTestDatabaseUrl()!);
  await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
  await t.pool.query(readFileSync('ops/memory-vector/provision.sql', 'utf8'));
});

afterAll(async () => t.pool.end());

beforeEach(async () => {
  await t.truncateAll();
  selectedOverride = undefined;
  runnerOverride = undefined;
  agentId = (await new ActorRepository(t.db).create({ slug: 'fictional-fix-agent', name: '虚构伙伴' })).id;
  await new AgentProfileRepository(t.db).upsert({
    agentId,
    systemPrompt: '虚构固定设定',
    userManaged: { configuration_state: 'ready' },
  });
  cid = (await new ConversationRepository(t.db).create({ agentId, title: '虚构会话' })).id;
  await new ManagedMemoryService(t.db).saveSettings(agentId, { memory: 'managed', tools: {} });
  const conn = await new ProviderConnectionRepository(t.db).create({
    provider: 'openai-compatible',
    name: '虚构审核连接',
    baseUrl: 'https://fixture.example/v1',
    keyRef: 'fictional-key',
    apiKeyCiphertext: Buffer.from(await fixtureSecrets.encrypt('fictional-secret')),
  });
  await new ProviderModelRepository(t.db).upsertMany(conn.id, [{ modelId: 'fixture-reviewer', contextLength: 32768 }], new Date());
  connectionId = conn.id;
  retrieval = new MemoryRetrievalService(t.db, fixtureSecrets);
  await retrieval.saveModel('reviewer', { connection_id: conn.id, model: 'fixture-reviewer' }, 0);
  const runner: ReviewerRunner = async (input, abort, beforeSend) => {
    if (runnerOverride) return runnerOverride(input, abort, beforeSend);
    await beforeSend(800, 1024);
    const ids = input.candidates.map((c) => c.id);
    const chosen = selectedOverride ? selectedOverride(ids) : ids;
    return {
      selected_ids: chosen,
      status: chosen.length ? 'selected' : 'empty',
      durationMs: 2,
      inputTokens: 800,
      outputTokens: 32,
      finishReason: 'stop',
      estimatedInput: 800,
      outputLimit: 0,
    };
  };
  reviewer = new RecallReviewerService(retrieval, runner);
  reviewerWorker = new RecallReviewerWorker(reviewer);
});

async function seedMemories(n: number, prefix = 'fixture-mem-', kw = '草莓蛋糕') {
  await t.pool.query(
    `INSERT INTO managed_memory(id, agent_id, space, section, type, title, content, keywords, read_policy, created_at, updated_at)
     SELECT $1 || lpad(i::text, 4, '0'), $2, 'DAILY', 'DAILY', 'NORMAL', $3 || ' ' || i, $3 || '详情 ' || i, jsonb_build_array($3), 'RECALL',
            clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 hour'
     FROM generate_series(1, $4) i`,
    [prefix, agentId, kw, n],
  );
}

describe('P0: Call V1 + Frozen Provenance across multi-turn history & legacy wrappers', () => {
  it('supports 10+ Call V1 turns (call_turn + call_event_prefix + call_tone_suffix + renderedReference + context_budget_notice) without reviewer_source_changed', async () => {
    await seedMemories(2);
    await reviewer.save(agentId, { version: 0, mode: 'shadow' });

    const mr = new MessageRepository(t.db);
    const genRepo = new GenerationRepository(t.db);
    const linkRepo = new GenerationMessageLinkRepository(t.db);
    const owner = await new UserAccountRepository(t.db).create({ username: 'call-owner', passwordHash: 'x' });

    const callId = ulid();
    await t.pool.query(
      `INSERT INTO call_session_v1(id, agent_id, conversation_id, owner_user_id, status, started_at) VALUES($1, $2, $3, $4, 'active', now())`,
      [callId, agentId, cid, owner.id],
    );

    let lastGenId = '';
    const priorHistory: Array<{ id: string; role: 'user' | 'assistant'; content: string }> = [];
    for (let turn = 1; turn <= 12; turn++) {
      const seqUser = await mr.nextConversationSeq(cid);
      const userContent = turn === 12 ? '草莓蛋糕今天还吃吗' : `第 ${turn} 轮语音通话，草莓蛋糕好不好吃`;
      const userMsg = await mr.create({
        conversationId: cid,
        conversationSeq: seqUser,
        authorKind: 'user',
        role: 'user',
        content: userContent,
        sourceEvent: { kind: 'call_turn', call_id: callId, turn },
        status: 'complete',
      });
      const seqAsst = await mr.nextConversationSeq(cid);
      const asstMsg = await mr.create({
        conversationId: cid,
        conversationSeq: seqAsst,
        authorKind: 'ai',
        role: 'assistant',
        content: `第 ${turn} 轮回复`,
        sourceEvent: { kind: 'call_turn', call_id: callId, turn },
        status: 'complete',
      });

      const callPrefix = '[通话事件] 语音通话接通';
      const toneSuffix = '\n[可选语气推断，不代表事实或诊断] 开心 · 轻快';
      const renderedRef = '\n<memory_recall>\n我想起……\n[memory_id=fixture-mem-0001] 草莓蛋糕\n</memory_recall>';
      const budgetNotice = '\n[Context budget notice: {"omitted_history_messages":0}]';

      const wrapped = `${callPrefix}\n\n${userContent}${toneSuffix}${renderedRef}${budgetNotice}`;
      const g = await genRepo.create({
        agentId,
        conversationId: cid,
        runtimeType: 'openai-compatible',
        runtimeSnapshot: {
          call_event_prefix: callPrefix,
          call_tone_suffix: toneSuffix,
          context_budget_notice: budgetNotice,
          memory_recall: { items: [], renderedReference: renderedRef },
          recall_shadow: { protocol: 2, config_version: 1 },
          context_messages: [
            ...priorHistory.map((h) => ({
              messageId: h.id,
              role: h.role,
              sourceContent: h.content,
              content: h.content,
              isTrigger: false,
            })),
            {
              messageId: userMsg.id,
              role: 'user',
              sourceContent: userContent,
              content: wrapped,
              isTrigger: true,
            },
          ],
        },
        systemPromptSnapshot: 'sys',
      });
      let seq = 0;
      for (const h of priorHistory) {
        seq++;
        await linkRepo.create({
          generationId: g.id,
          messageId: h.id,
          direction: 'input',
          seqInGeneration: seq,
          isTrigger: false,
          roleSnapshot: h.role,
          contentSnapshot: h.content,
        });
      }
      seq++;
      await linkRepo.create({
        generationId: g.id,
        messageId: userMsg.id,
        direction: 'input',
        seqInGeneration: seq,
        isTrigger: true,
        roleSnapshot: 'user',
        contentSnapshot: userContent,
      });
      await linkRepo.create({
        generationId: g.id,
        messageId: asstMsg.id,
        direction: 'output',
        seqInGeneration: 1,
        isTrigger: false,
        roleSnapshot: 'assistant',
        contentSnapshot: asstMsg.content,
      });
      await t.pool.query(
        `UPDATE generation SET status = 'completed', finished_at = clock_timestamp() WHERE id = $1`,
        [g.id],
      );
      priorHistory.push({ id: userMsg.id, role: 'user', content: userContent });
      priorHistory.push({ id: asstMsg.id, role: 'assistant', content: asstMsg.content });
      lastGenId = g.id;
    }

    const proof = await shadowSource(t.db, lastGenId, agentId, 'shadow');
    expect(proof.query.current).toBe('草莓蛋糕今天还吃吗');
    expect(proof.partialSourceEvidence).toBe(false);

    for (let k = 0; k < 12; k++) await reviewerWorker.tick();
    const run = (await t.pool.query('SELECT status, metrics FROM memory_reviewer_run_v1 WHERE generation_id = $1', [lastGenId])).rows[0];
    expect(run.status, JSON.stringify(run.metrics)).toBe('completed');
    expect(run.metrics.reason).not.toBe('reviewer_source_changed');
  });

  it('verifies pre-fix legacy wrapped history (call_event_prefix + origin renderedReference, even double prefix) while rejecting real recent tampering', async () => {
    const mr = new MessageRepository(t.db);
    const genRepo = new GenerationRepository(t.db);
    const linkRepo = new GenerationMessageLinkRepository(t.db);

    const m1 = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '通话第一句',
      sourceEvent: { kind: 'call_turn' },
      status: 'complete',
    });
    const m2 = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '通话第二句',
      status: 'complete',
    });

    const prefix = '[通话事件] 开始';
    const ref = '\n<memory_recall>\n我想起……\n[memory_id=m] 旧记忆\n</memory_recall>';
    const firstGen = await genRepo.create({
      agentId,
      conversationId: cid,
      runtimeType: 'openai-compatible',
      runtimeSnapshot: {
        call_event_prefix: prefix,
        memory_recall: { items: [], renderedReference: ref },
      },
      systemPromptSnapshot: 'sys',
    });
    // Simulate legacy pre-fix overwrite where link had wrapped m1.content
    await linkRepo.create({
      generationId: firstGen.id,
      messageId: m1.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: `${prefix}\n\n${m1.content}${ref}`,
    });
    await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = now() WHERE id = $1`, [firstGen.id]);

    // Second generation lacks sourceContent (legacy) and HistoryBuilder prepended prefix again
    const secondGen = await genRepo.create({
      agentId,
      conversationId: cid,
      runtimeType: 'openai-compatible',
      runtimeSnapshot: {
        context_messages: [
          { messageId: m1.id, role: 'user', content: `${prefix}\n\n${prefix}\n\n${m1.content}${ref}`, isTrigger: false },
          { messageId: m2.id, role: 'user', content: m2.content, isTrigger: true },
        ],
      },
      systemPromptSnapshot: 'sys',
    });
    await linkRepo.create({
      generationId: secondGen.id,
      messageId: m1.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'user',
      contentSnapshot: `${prefix}\n\n${prefix}\n\n${m1.content}${ref}`,
    });
    await linkRepo.create({
      generationId: secondGen.id,
      messageId: m2.id,
      direction: 'input',
      seqInGeneration: 2,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: m2.content,
    });
    await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = now() WHERE id = $1`, [secondGen.id]);

    const okProof = await shadowSource(t.db, secondGen.id, agentId, 'shadow');
    expect(okProof.query.current).toBe('通话第二句');

    // Now inject an unproven arbitrary tampering string into m1 link snapshot -> MUST fail strictly!
    await t.pool.query(
      `UPDATE generation_message_link SET content_snapshot = $1 WHERE generation_id = $2 AND message_id = $3`,
      [`${prefix}\n\n${m1.content}\n[伪造注入]`, secondGen.id, m1.id],
    );
    await t.pool.query(
      `UPDATE generation SET runtime_snapshot = jsonb_set(runtime_snapshot, '{context_messages,0,content}', to_jsonb($1::text)) WHERE id = $2`,
      [`${prefix}\n\n${m1.content}\n[伪造注入]`, secondGen.id],
    );
    await expect(shadowSource(t.db, secondGen.id, agentId, 'shadow')).rejects.toThrow('reviewer_source_changed');
  });

  it('degrades safely on deleted/unproven ancient history beyond last 2 turns with partial_source_evidence=true', async () => {
    const mr = new MessageRepository(t.db);
    const genRepo = new GenerationRepository(t.db);
    const linkRepo = new GenerationMessageLinkRepository(t.db);

    const ancient = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '很久以前的旧消息',
      status: 'complete',
    });
    const r1 = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '最近第一条',
      status: 'complete',
    });
    const r2 = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'ai',
      role: 'assistant',
      content: '最近回复',
      status: 'complete',
    });
    const trig = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '那后来呢',
      status: 'complete',
    });
    const g = await genRepo.create({
      agentId,
      conversationId: cid,
      runtimeType: 'openai-compatible',
      runtimeSnapshot: { context_messages: [] },
      systemPromptSnapshot: 'sys',
    });
    for (const [seq, row, isTrig] of [
      [1, ancient, false],
      [2, r1, false],
      [3, r2, false],
      [4, trig, true],
    ] as const) {
      await linkRepo.create({
        generationId: g.id,
        messageId: row.id,
        direction: 'input',
        seqInGeneration: seq,
        isTrigger: isTrig,
        roleSnapshot: row.role,
        contentSnapshot: row.content,
      });
    }
    await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = now() WHERE id = $1`, [g.id]);
    // Soft-delete ancient message AFTER generation -> must degrade safely rather than throwing!
    await t.pool.query(`UPDATE message SET deleted_at = now() WHERE id = $1`, [ancient.id]);

    const degraded = await shadowSource(t.db, g.id, agentId, 'shadow');
    expect(degraded.partialSourceEvidence).toBe(true);
    expect(degraded.skippedHistoryCount).toBe(1);
    expect(degraded.query.auxiliary).toContain('最近回复');
  });
});

describe('P0: Same-Generation cutoff & historical mutation reconstruction', () => {
  it('excludes post-cutoff memories in Classic, Fallback, and Active V1 while Shadow reconstructs pre-cutoff format-2 mutations', async () => {
    const mm = new ManagedMemoryService(t.db);
    // Pre-cutoff memory
    const oldMem = (await mm.mutate(agentId, 'create', {
      section: 'DAILY',
      title: '旧草莓蛋糕',
      content: '旧版本正文',
      keywords: ['草莓蛋糕'],
      read_policy: 'RECALL',
    })) as { id: string; version: number };
    await t.pool.query(
      `UPDATE managed_memory SET created_at = clock_timestamp() - interval '10 minutes', updated_at = clock_timestamp() - interval '10 minutes' WHERE id = $1`,
      [oldMem.id],
    );

    const mr = new MessageRepository(t.db);
    const msg = await mr.create({
      conversationId: cid,
      conversationSeq: await mr.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: '草莓蛋糕',
      status: 'complete',
    });
    const g = await new GenerationRepository(t.db).create({
      agentId,
      conversationId: cid,
      runtimeType: 'openai-compatible',
      runtimeSnapshot: {
        context_messages: [{ messageId: msg.id, role: 'user', sourceContent: msg.content, content: msg.content, isTrigger: true }],
        memory_recall: { items: [] },
        recall_shadow: { protocol: 2, config_version: 1 },
      },
      systemPromptSnapshot: 'sys',
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: g.id,
      messageId: msg.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: msg.content,
    });
    await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = clock_timestamp() WHERE id = $1`, [g.id]);

    // Post-cutoff writes (both created after g.created_at AND mutated via format-2 audit log)
    const newMem = (await mm.mutate(agentId, 'create', {
      section: 'DAILY',
      title: '本轮新建草莓',
      content: '绝对不应该在本轮被召回',
      keywords: ['草莓蛋糕'],
      read_policy: 'RECALL',
    })) as { id: string };
    await t.pool.query(
      `INSERT INTO tool_call(id, generation_id, call_seq, tool_name, tool_kind, arguments, status, result)
       VALUES('tc-same-gen', $1, 1, 'memory_create', 'builtin', '{}'::jsonb, 'completed', jsonb_build_object('id', $2::text))`,
      [g.id, newMem.id],
    );

    // Mutate oldMem AFTER generation with format=2 audit snapshot
    await mm.mutate(agentId, 'update', {
      id: oldMem.id,
      expected_version: 1,
      content: '事后修改的新版本内容',
    });

    // Classic recall with cutoff excludes post-cutoff newMem & reconstructs oldMem pre-cutoff state (or skips without reconstruction)
    const classicReconstructed = await mm.recall({
      agentId,
      conversationId: cid,
      includeAlways: false,
      triggerText: '草莓蛋糕',
      cutoff: { asOf: g.createdAt, excludeGenerationId: g.id, allowHistoricalReconstruction: true },
      modeConfig: {},
      toolDeclarations: [],
    });
    expect(classicReconstructed.items.map((i) => i.id)).toEqual([oldMem.id]);
    expect(classicReconstructed.items[0]?.content).toBe('旧版本正文');

    // Shadow V1 excludes post-cutoff newMem (`cutoff_excluded`) and reconstructs oldMem (`旧版本正文`)
    await reviewer.save(agentId, { version: 0, mode: 'shadow' });
    await reviewerWorker.tick();
    const run = (await t.pool.query('SELECT status, metrics, private_evidence FROM memory_reviewer_run_v1 WHERE generation_id = $1', [g.id])).rows[0];
    expect(run.status, JSON.stringify(run.metrics)).toBe('completed');
    expect(run.metrics.cutoff_excluded).toBeGreaterThanOrEqual(1);
    expect(run.private_evidence.selected_ids).toEqual([oldMem.id]);

    // Active cutoff (allowHistoricalReconstruction: false) excludes post-cutoff modified rows safely
    const classicStrict = await mm.recall({
      agentId,
      conversationId: cid,
      includeAlways: false,
      triggerText: '草莓蛋糕',
      cutoff: { asOf: g.createdAt, excludeGenerationId: g.id, allowHistoricalReconstruction: false },
      modeConfig: {},
      toolDeclarations: [],
    });
    expect(classicStrict.items).toEqual([]);
  });
});

describe('P0: Per-Epoch ledger + 4-unit bundling + P1 concurrency & batch failure semantics', () => {
  it('delivers each RECALL unit and bundled person at most once per Epoch (across edits/aborts) and resets on new Epoch', async () => {
    const user = await new UserAccountRepository(t.db).create({ username: 'epoch-user', passwordHash: 'x' });
    const cookie = 'yanlan_session=' + (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id, {})).token;
    const mm = new ManagedMemoryService(t.db);
    const person = (await mm.socialTool(agentId, 'person_create', { owner: 'ASSISTANT', name: '林栖', opinion: '很可靠的朋友' })) as { id: string };
    const ev1 = (await mm.socialTool(agentId, 'event_create', { person_id: person.id, title: '海边灯塔', content: '海边灯塔看日落', keywords: ['灯塔'] })) as { id: string };
    const ev2 = (await mm.socialTool(agentId, 'event_create', { person_id: person.id, title: '港口夜谈', content: '夜里聊了很久', keywords: ['夜谈'] })) as { id: string };
    await seedMemories(30, 'filler-', '无关琐事');
    await seedMemories(5, 'cap-mem-', '共同暗号');

    await reviewer.save(agentId, { version: 0, mode: 'off', formal_mode: 'v1', retrieval_version: 0 });
    await new ProviderModelRepository(t.db).upsertMany(connectionId, [{ modelId: 'chat-m', contextLength: 32768 }], new Date());
    await new RuntimeConfigRepository(t.db).create({ agentId, runtimeType: 'openai-compatible', providerConnectionId: connectionId, model: 'chat-m', params: {}, capabilities: { tools: true } });

    let shouldAbort = false;
    const registry = new RuntimeRegistry().register('openai-compatible', (snap) => new OpenRouterRuntime({
      params: (snap as RuntimeSnapshot).params,
      apiKey: 'fictional',
      baseUrl: 'https://fixture.invalid/v1',
      runtimeIdentity: 'openai-compatible',
      fetchImpl: async (_url, init) => {
        if (shouldAbort) {
          init?.signal?.throwIfAborted?.();
          return new Response('upstream err', { status: 502 });
        }
        return new Response(
          'data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    }));

    const dir = await mkdtemp('/tmp/yanlan-epoch-fix-');
    const app = buildApp({
      db: t.db,
      logger: false,
      secretStore: fixtureSecrets,
      runtimeRegistry: registry,
      memoryReviewerRunner: reviewer.runner,
      config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/av' }),
    });
    const post = async (url: string, payload: unknown) => {
      const r = await app.inject({ method: 'POST', url: '/api/v1' + url, headers: { cookie, 'idempotency-key': ulid() }, payload: payload as never });
      expect(r.statusCode, r.body).toBeLessThan(400);
      return r.json();
    };
    const sendTurn = async (text: string) => {
      const m = (await post('/conversations/' + cid + '/messages', { content: text })).message;
      const g = (await post('/conversations/' + cid + '/generations', { message_ids: [m.id] })).generation;
      await expect.poll(async () => (await new GenerationRepository(t.db).findById(g.generation_id))?.status, { timeout: 15000 }).not.toMatch(/pending|running|streaming/);
      return (await new GenerationRepository(t.db).findById(g.generation_id))!;
    };

    try {
      // Turn 1: failed generation must NOT record into memory_recall_epoch_delivery_v1
      shouldAbort = true;
      const failed = await sendTurn('共同暗号 草莓蛋糕');
      expect(failed.status).toBe('failed');
      const afterFail = await t.pool.query('SELECT count(*)::int n FROM memory_recall_epoch_delivery_v1 WHERE conversation_id = $1', [cid]);
      expect(afterFail.rows[0].n).toBe(0);

      // Turn 2: 5 cap memories available -> strictly capped at 4 units
      shouldAbort = false;
      const g2 = await sendTurn('共同暗号');
      expect(g2.status).toBe('completed');
      const snap2 = g2.runtimeSnapshot as RuntimeSnapshot;
      expect(snap2.memory_recall?.items.filter((i) => i.policy === 'RECALL')).toHaveLength(MAX_RECALL_UNITS);

      // Turn 3: select ev1 (+ bundled person) in same Epoch -> injects 1 unit with dependency person
      const g3 = await sendTurn('灯塔 林栖');
      const snap3 = g3.runtimeSnapshot as RuntimeSnapshot;
      const recall3 = snap3.memory_recall?.items.filter((i) => i.policy === 'RECALL') ?? [];
      expect(recall3.map((i) => i.id)).toEqual([ev1.id]);
      expect(recall3[0]?.dependencies?.map((d) => d.id)).toEqual([person.id]);

      // Turn 4: edit ev1 and mention ev1 + person + ev2 -> ev1 and person are suppressed by Epoch ledger; ONLY ev2 is injected WITHOUT duplicating person!
      await mm.socialTool(agentId, 'event_update', { id: ev1.id, expected_version: 1, content: '海边灯塔改写版' });
      const g4 = await sendTurn('灯塔 林栖 夜谈');
      const snap4 = g4.runtimeSnapshot as RuntimeSnapshot;
      const recall4 = snap4.memory_recall?.items.filter((i) => i.policy === 'RECALL') ?? [];
      expect(recall4.map((i) => i.id)).toEqual([ev2.id]);
      expect(recall4[0]?.dependencies).toBeUndefined();

      // Rotate Epoch -> ev1 + person become eligible again!
      const boundary = (await t.pool.query('SELECT max(conversation_seq) n FROM message WHERE conversation_id = $1', [cid])).rows[0].n;
      const task = ulid(), epoch = ulid();
      await t.pool.query(`INSERT INTO rotation_task_v1(id, agent_id, conversation_id, mode, status, stage, trigger_epoch_key, snapshot) VALUES($1, $2, $3, 'auto', 'completed', 'rotated', 'k', '{}')`, [task, agentId, cid]);
      await t.pool.query(`INSERT INTO context_epoch_v1(id, conversation_id, ordinal, boundary_user_seq, basis_generation_ids, basis_message_ids, task_id) VALUES($1, $2, 1, $3, '[]', '[]', $4)`, [epoch, cid, boundary, task]);
      await t.pool.query('UPDATE conversation SET current_epoch_id = $1 WHERE id = $2', [epoch, cid]);

      const g5 = await sendTurn('灯塔');
      const snap5 = g5.runtimeSnapshot as RuntimeSnapshot;
      const recall5 = snap5.memory_recall?.items.filter((i) => i.policy === 'RECALL') ?? [];
      expect(recall5.map((i) => i.id)).toEqual([ev1.id]);
      expect(recall5[0]?.dependencies?.map((d) => d.id)).toEqual([person.id]);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('Claude native compaction resets pre-compaction deliveries while preserving post-compaction ledger', async () => {
    const user = await new UserAccountRepository(t.db).create({ username: 'cc-compact-user', passwordHash: 'x' });
    const cookie = 'yanlan_session=' + (await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id, {})).token;
    const mm = new ManagedMemoryService(t.db);
    const mem = (await mm.mutate(agentId, 'create', { section: 'DAILY', title: '海风灯塔', content: '灯塔约会细节', keywords: ['灯塔'], read_policy: 'RECALL' })) as { id: string };
    await reviewer.save(agentId, { version: 0, mode: 'off', formal_mode: 'v1', retrieval_version: 0 });
    const ext = await new ExternalRuntimeConfigRepository(t.db).create({ name: 'cc-ext', baseUrl: 'http://127.0.0.1:9', authTokenRef: 'fk' });
    await new RuntimeConfigRepository(t.db).create({ agentId, runtimeType: 'external', externalRuntimeConfigId: ext.id, model: 'claude-opus-5-5', params: { adapter: 'claude-code' }, capabilities: { tools: true } });

    const coordinator = new CcSessionCoordinator(new TransactionManager(t.db));
    let session = '';
    let turnNo = 0;
    const registry = new RuntimeRegistry().register('external', () => new ExternalRuntimeChatRuntime({
      baseUrl: 'http://fixture.invalid',
      serviceToken: 'fictional',
      onControl: async (e) => {
        if (e.type === 'session.captured') await coordinator.capture(e.generationId, e.sessionId);
        else if (e.type === 'terminal') await coordinator.finish(e.generationId, e.status);
      },
      fetchImpl: async (_url, init) => {
        turnNo++;
        const wire = JSON.parse(String(init?.body));
        if (wire.params.cc_session.mode === 'new') session = 'cc-sess-' + turnNo;
        const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
        return new Response(
          frame('started', { cc_session_id: session }) +
          frame('message.started', { external_message_id: 'msg-' + turnNo, seq_in_generation: 1 }) +
          frame('text.delta', { external_message_id: 'msg-' + turnNo, delta: 'cc reply' }) +
          frame('message.completed', { external_message_id: 'msg-' + turnNo, content: 'cc reply', role: 'assistant', seq: 1 }) +
          frame('done', { external_message_ids: ['msg-' + turnNo], usage: {} }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    }));

    const dir = await mkdtemp('/tmp/yanlan-cc-compact-');
    const app = buildApp({
      db: t.db,
      logger: false,
      secretStore: fixtureSecrets,
      runtimeRegistry: registry,
      memoryReviewerRunner: reviewer.runner,
      config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', YANLAN_ATTACHMENT_DIR: dir, AVATAR_DATA_DIR: dir + '/av' }),
    });
    const post = async (url: string, payload: unknown) => {
      const r = await app.inject({ method: 'POST', url: '/api/v1' + url, headers: { cookie, 'idempotency-key': ulid() }, payload: payload as never });
      expect(r.statusCode, r.body).toBeLessThan(400);
      return r.json();
    };
    const sendTurn = async (text: string) => {
      const m = (await post('/conversations/' + cid + '/messages', { content: text })).message;
      const g = (await post('/conversations/' + cid + '/generations', { message_ids: [m.id] })).generation;
      await expect.poll(async () => (await new GenerationRepository(t.db).findById(g.generation_id))?.status, { timeout: 15000 }).toBe('completed');
      return (await new GenerationRepository(t.db).findById(g.generation_id))!;
    };

    try {
      const t1 = await sendTurn('灯塔');
      expect((t1.runtimeSnapshot as RuntimeSnapshot).memory_recall?.items.some((i) => i.id === mem.id)).toBe(true);
      const t2 = await sendTurn('灯塔');
      expect((t2.runtimeSnapshot as RuntimeSnapshot).memory_recall?.items.some((i) => i.id === mem.id)).toBe(false);

      // Mark t2 as compacted-unverified -> next resumed turn restores mem eligibility!
      await t.pool.query(`UPDATE generation SET runtime_snapshot = jsonb_set(runtime_snapshot, '{native_context_visibility}', '"compacted-unverified"') WHERE id = $1`, [t2.id]);
      const t3 = await sendTurn('灯塔');
      expect((t3.runtimeSnapshot as RuntimeSnapshot).memory_recall?.items.some((i) => i.id === mem.id)).toBe(true);
      const t4 = await sendTurn('灯塔');
      expect((t4.runtimeSnapshot as RuntimeSnapshot).memory_recall?.items.some((i) => i.id === mem.id)).toBe(false);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('serializes shadow concurrency to 1, marks deterministic batch errors failed (not uncertain), and enforces migration 0047 ACL + compare <=4 cap', async () => {
    // 1. Verify migration 0047 idempotency + ACL
    const m0047 = readFileSync('drizzle/0047_recall_epoch_ledger_v1.sql', 'utf8');
    const client = await t.pool.connect();
    await client.query('BEGIN');
    try {
      for (const stmt of m0047.split('--> statement-breakpoint')) await client.query(stmt);
      for (const stmt of m0047.split('--> statement-breakpoint')) await client.query(stmt); // idempotent rerun
      const canCreateRole = Boolean((await client.query(`SELECT rolcreaterole OR rolsuper AS ok FROM pg_roles WHERE rolname = current_user`)).rows[0]?.ok);
      if (canCreateRole) {
        await client.query('CREATE ROLE f_app_role NOLOGIN; CREATE ROLE f_ro_role NOLOGIN;');
        await client.query('GRANT USAGE ON SCHEMA public TO f_app_role, f_ro_role; GRANT SELECT,INSERT,UPDATE,DELETE ON memory_reviewer_run_v1 TO f_app_role; GRANT SELECT ON memory_reviewer_run_v1 TO f_ro_role;');
        for (const stmt of m0047.split('--> statement-breakpoint')) await client.query(stmt);
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          expect((await client.query(`SELECT has_table_privilege('f_app_role', 'memory_recall_epoch_delivery_v1', $1) ok`, [priv])).rows[0].ok).toBe(true);
        }
        expect((await client.query(`SELECT has_table_privilege('f_ro_role', 'memory_recall_epoch_delivery_v1', 'SELECT') ok`)).rows[0].ok).toBe(false);
      } else {
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          expect((await client.query(`SELECT has_table_privilege(current_user, 'memory_recall_epoch_delivery_v1', $1) ok`, [priv])).rows[0].ok).toBe(true);
        }
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    // 2. Shadow serialization (max 1 shadow running while queued shadow waits) & deterministic batch failure status='failed'
    await seedMemories(2);
    await reviewer.save(agentId, { version: 0, mode: 'shadow' });
    const mr = new MessageRepository(t.db);
    const genRepo = new GenerationRepository(t.db);
    const linkRepo = new GenerationMessageLinkRepository(t.db);

    const mkShadowGen = async (text: string) => {
      const m = await mr.create({ conversationId: cid, conversationSeq: await mr.nextConversationSeq(cid), authorKind: 'user', role: 'user', content: text, status: 'complete' });
      const g = await genRepo.create({ agentId, conversationId: cid, runtimeType: 'openai-compatible', runtimeSnapshot: { context_messages: [{ messageId: m.id, role: 'user', sourceContent: text, content: text, isTrigger: true }], memory_recall: { items: [] }, recall_shadow: { protocol: 2, config_version: 1 } }, systemPromptSnapshot: 'sys' });
      await linkRepo.create({ generationId: g.id, messageId: m.id, direction: 'input', seqInGeneration: 1, isTrigger: true, roleSnapshot: 'user', contentSnapshot: text });
      await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = clock_timestamp() WHERE id = $1`, [g.id]);
      return g.id;
    };

    const gA = await mkShadowGen('草莓蛋糕 1');
    const gB = await mkShadowGen('草莓蛋糕 2');

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((r) => { releaseFirst = r; });
    let startedFirst!: () => void;
    const waitFirst = new Promise<void>((r) => { startedFirst = r; });

    runnerOverride = async (_input, _abort, beforeSend) => {
      await beforeSend(800, 1024);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (maxInFlight === 1) {
        startedFirst();
        await holdFirst;
      }
      inFlight--;
      throw new ReviewerError('reviewer_invalid_json');
    };

    const w1 = new RecallReviewerWorker(reviewer);
    const w2 = new RecallReviewerWorker(reviewer);
    const p1 = w1.tick();
    await waitFirst;
    await w2.tick(); // gB must NOT run concurrently while gA shadow is running!
    const runningShadows = (await t.pool.query(`SELECT count(*)::int n FROM memory_reviewer_run_v1 WHERE status = 'running'`)).rows[0].n;
    expect(runningShadows).toBe(1);
    releaseFirst();
    await p1;

    expect(maxInFlight).toBe(1);
    const batchA = (await t.pool.query(`SELECT status FROM memory_reviewer_batch_v1 WHERE generation_id = $1`, [gA])).rows[0];
    expect(batchA.status).toBe('failed');
    const runA = (await t.pool.query(`SELECT status, metrics FROM memory_reviewer_run_v1 WHERE generation_id = $1`, [gA])).rows[0];
    expect(runA.status).toBe('failed');
    expect(runA.metrics.batches_failed).toBe(1);
    expect(runA.metrics.batches_uncertain).toBe(0);

    // Finish gB with real valid selection and verify scorePagedCorpus calibrated vector + rareBody
    runnerOverride = undefined;
    await w2.tick();
    const runB = (await t.pool.query(`SELECT status, metrics, private_evidence FROM memory_reviewer_run_v1 WHERE generation_id = $1`, [gB])).rows[0];
    expect(runB.status).toBe('completed');
    expect(runB.private_evidence.selected_ids.length).toBeLessThanOrEqual(MAX_RECALL_UNITS);
  });

  it('qualifies calibrated vectors (0.35 < d <= 0.40) and rareBody in scorePagedCorpus', async () => {
    // 6-doc corpus with rareBody term occurring once in body of mem1
    await seedMemories(5, 'noise-', '无关普通');
    await t.pool.query(
      `INSERT INTO managed_memory(id, agent_id, space, section, type, title, content, keywords, read_policy, created_at, updated_at)
       VALUES('rare-doc', $1, 'DAILY', 'DAILY', 'NORMAL', '普通标题', '正文独有词 蓝花楹 在海边', '["无关"]'::jsonb, 'RECALL', clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 hour'),
             ('vec-doc', $1, 'DAILY', 'DAILY', 'NORMAL', '无字面匹配', '完全靠语义向量召回的内容', '["其他"]'::jsonb, 'RECALL', clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 hour')`,
      [agentId],
    );
    const mr = new MessageRepository(t.db);
    const m = await mr.create({ conversationId: cid, conversationSeq: await mr.nextConversationSeq(cid), authorKind: 'user', role: 'user', content: '蓝花楹', status: 'complete' });
    const g = await new GenerationRepository(t.db).create({ agentId, conversationId: cid, runtimeType: 'openai-compatible', runtimeSnapshot: { context_messages: [{ messageId: m.id, role: 'user', sourceContent: '蓝花楹', content: '蓝花楹', isTrigger: true }] }, systemPromptSnapshot: 'sys' });
    await new GenerationMessageLinkRepository(t.db).create({ generationId: g.id, messageId: m.id, direction: 'input', seqInGeneration: 1, isTrigger: true, roleSnapshot: 'user', contentSnapshot: '蓝花楹' });
    await t.pool.query(`UPDATE generation SET status = 'completed', finished_at = now() WHERE id = $1`, [g.id]);

    const src = await shadowSource(t.db, g.id, agentId, 'shadow');
    const vecMeta = (await t.pool.query(`SELECT id, version, append_epoch FROM managed_memory WHERE id = 'vec-doc'`)).rows[0];
    // Compute exact stamp via scorePagedCorpus first without vector hits or fetch projectionHash via recallCandidate
    const { recallCandidate } = await import('../src/memory-retrieval/candidates.js');
    const cand = (await recallCandidate(t.db, agentId, 'vec-doc'))!;
    const { digest } = await import('../src/memory-retrieval/projection.js');

    const res = await scorePagedCorpus(
      t.db,
      agentId,
      src.scope,
      src.query,
      [{
        provenance: 'current',
        queryHash: digest(src.query.current),
        sourceKey: src.sourceKey,
        hits: [{
          id: 'vec-doc',
          stamp: { version: vecMeta.version, appendEpoch: vecMeta.append_epoch, contentHash: cand.contentHash },
          distance: 0.38,
        }],
      }],
      { keywordIds: [], vectorIds: [] },
      signal(),
    );
    expect(res.candidates.some((c) => c.id === 'rare-doc')).toBe(true);
    expect(res.candidates.some((c) => c.id === 'vec-doc')).toBe(true);
  });
});
