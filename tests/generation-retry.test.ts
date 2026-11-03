import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  createMockExternalRuntime,
  type MockExternalRuntimeServer,
} from '../src/external/index.js';
import {
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  RuntimeConfigRepository,
  type ActorRow,
  type ConversationRow,
  type GenerationStatus,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationRetryService } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.6 Generation retry（chat_backend_test）：`POST /api/v1/generations/:id/retry`。
 *
 * 覆盖顺序书 §5.6 验收：
 * - 快照复用：复制 runtime_snapshot / system_prompt_snapshot / 最终 input snapshot / is_trigger，
 *   `parent_generation_id` 正确；**不重读新 Context**（改 system_prompt / runtime_config /
 *   external_runtime_config 后 retry 仍用原快照，并实际跑通原 Runtime）；
 * - 源状态集合（§13 #8 默认建议）：failed / aborted / completed 可 retry；active 源 → 409；
 * - failed/aborted trigger 语义：retry 最终 completed 后对应 trigger 才标已回答；
 * - Idempotency（scope+key）先于并发：同 key 重放原 202 + 原子 id（子代 active 也不 409）；
 * - 单会话 single-active：同会话已有 active → 409 generation_in_progress；
 * - 事务回滚：link 写入失败 → 子 Generation 不回写。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-retry';
const TOKEN_REF = 'mock-retry-token-ref';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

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

interface GenerationCreated {
  generation: {
    generation_id: string;
    status: string;
    trigger_messages: Array<{ message_id: string; conversation_seq: number; content: string }>;
    runtime_snapshot: Record<string, unknown>;
    system_prompt_snapshot: string;
    context: { system_prompt: string; message_count: number; assembled_by: string };
  };
}

runIfDb('5.6 · Generation retry（快照复用，chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockExternalRuntimeServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    if (mock !== undefined) {
      await mock.stop();
      mock = undefined;
    }
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

  async function startMock(opts: Parameters<typeof createMockExternalRuntime>[0] = {}): Promise<MockExternalRuntimeServer> {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, ...opts });
    await mock.start();
    return mock;
  }

  async function seedAgent(): Promise<ActorRow> {
    return new (await import('../src/repository/index.js')).ActorRepository(t.db).create({
      slug: fakeSlug('ag'),
      name: '测试 Agent',
    });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  async function seedExternalRuntime(
    agentId: string,
    opts: { baseUrl?: string; authTokenRef?: string; model?: string; params?: Record<string, unknown> } = {},
  ): Promise<{ external: { id: string }; config: { id: string } }> {
    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl: opts.baseUrl ?? 'http://127.0.0.1:9/mock',
      authTokenRef: opts.authTokenRef ?? TOKEN_REF,
      capabilities: {},
    });
    const config = await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: opts.model ?? 'mock',
      params: opts.params ?? {},
      capabilities: {},
      externalRuntimeConfigId: external.id,
    });
    return { external, config };
  }

  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
      createdAt: new Date(),
    });
  }

  /** seedChain：mock 存在时 runtime_config 指向该 mock（lifecycle 实际运行需要）；否则用不可达占位 URL（仅建链，不运行）。 */
  async function seedChain(n: number, m?: MockExternalRuntimeServer): Promise<{ conv: ConversationRow; messages: Array<{ id: string }> }> {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id, m !== undefined ? { baseUrl: m.baseUrl } : {});
    const conv = await seedConversation(agent.id);
    const messages = [];
    for (let i = 1; i <= n; i += 1) {
      messages.push(await userMsg(conv.id, `M${i}`));
    }
    return { conv, messages };
  }

  interface SeedLink {
    messageId: string;
    isTrigger?: boolean;
    seq: number;
    role?: string;
    content: string;
  }

  /** 直接落库一个 terminal Generation（可选 input links）——seed 父 Generation 快照复制源。 */
  async function seedGeneration(
    convId: string,
    agentId: string,
    opts: {
      status: string;
      systemPrompt?: string;
      runtimeSnapshot?: Record<string, unknown>;
      inputLinks?: SeedLink[];
    },
  ) {
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      agentId,
      runtimeSnapshot: opts.runtimeSnapshot ?? { runtime_type: 'external', provider: 'mock' },
      systemPromptSnapshot: opts.systemPrompt ?? '你是檐岚',
      status: opts.status as GenerationStatus,
    });
    for (const l of opts.inputLinks ?? []) {
      await new GenerationMessageLinkRepository(t.db).create({
        generationId: gen.id,
        messageId: l.messageId,
        direction: 'input',
        seqInGeneration: l.seq,
        isTrigger: l.isTrigger ?? false,
        roleSnapshot: l.role ?? 'user',
        contentSnapshot: l.content,
      });
    }
    return gen;
  }

  /** 生命周期应用（secretStore 注入 → 编排 executor 启用）。refs 覆盖缺省 TOKEN_REF → TOKEN。 */
  async function makeLifecycleApp(refs: Record<string, string> = { [TOKEN_REF]: TOKEN }) {
    const ss = new InMemorySecretStore(KEY_B64);
    for (const [ref, val] of Object.entries(refs)) {
      await ss.set(ref, val);
    }
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      secretStore: ss,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  /** 非生命周期应用（无 secretStore → 无编排 executor，Generation 保持 pending/active）。 */
  async function makeApp() {
    return buildApp({ config: testConfig(), db: t.db, logger: false });
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string) {
    return app.inject({ method: 'POST', url: `/api/v1/conversations/${convId}/generations`, headers: AUTH });
  }

  async function postRetry(app: Awaited<ReturnType<typeof makeApp>>, genId: string, opts: { key?: string } = {}) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/generations/${genId}/retry`,
      headers: opts.key !== undefined ? { ...AUTH, 'idempotency-key': opts.key } : AUTH,
    });
  }

  async function postAbort(app: Awaited<ReturnType<typeof makeApp>>, genId: string) {
    return app.inject({ method: 'POST', url: `/api/v1/generations/${genId}/abort`, headers: AUTH });
  }

  async function waitGenerationTerminal(genId: string, timeoutMs = 5000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it('404：retry 不存在的 Generation', async () => {
    const app = await makeApp();
    const res = await postRetry(app, 'does-not-exist');
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('active 源 → 409 generation_in_progress（不可 retry 进行中的 Generation）', async () => {
    const app = await makeApp(); // 无编排 → Generation 保持 pending（active）
    const { conv } = await seedChain(1);
    const res = await postGeneration(app, conv.id);
    const parentId = (res.json() as GenerationCreated).generation.generation_id;
    expect((await new GenerationRepository(t.db).findById(parentId))!.status).toBe('pending');

    const retry = await postRetry(app, parentId);
    expect(retry.statusCode).toBe(409);
    expect((retry.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    await app.close();
  });

  it('failed → retry：202 创建子代（复制 runtime/system_prompt/input links + parent_generation_id），子代完成 → Trigger 已回答', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const app = await makeLifecycleApp();
    const { conv, messages } = await seedChain(2);
    const [a, b] = messages;

    const snapshot = {
      runtime_type: 'external',
      model: 'mock',
      params: { mock_scenario: 'normal' },
      capabilities: {},
      provider_connection_id: null,
      external_runtime_config_id: null,
      base_url: m.baseUrl,
      auth_token_ref: TOKEN_REF,
    };
    const parent = await seedGeneration(conv.id, conv.agentId, {
      status: 'failed',
      systemPrompt: '你是檐岚',
      runtimeSnapshot: snapshot,
      inputLinks: [
        { messageId: a!.id, isTrigger: true, seq: 1, content: 'M1' },
        { messageId: b!.id, isTrigger: true, seq: 2, content: 'M2' },
      ],
    });
    // failed 不标已回答 → trigger 仍未答复
    let unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).toEqual([a!.id, b!.id]);

    const res = await postRetry(app, parent.id);
    expect(res.statusCode).toBe(202);
    const child = (res.json() as GenerationCreated).generation;
    expect(child.generation_id).not.toBe(parent.id);
    expect(child.status).toBe('pending');
    expect(child.trigger_messages.map((x) => x.message_id)).toEqual([a!.id, b!.id]);
    expect(child.trigger_messages.map((x) => x.content)).toEqual(['M1', 'M2']);
    expect(child.runtime_snapshot).toEqual(snapshot);
    expect(child.system_prompt_snapshot).toBe('你是檐岚');
    expect(child.context.message_count).toBe(2);

    // DB：子代复制快照 + parent_generation_id + input links 原样复制（seq/is_trigger/content_snapshot）
    // 202 已断言 status=pending（服务返回）；DB 行读取时快节奏下 executor 可能已推进（running/streaming/completed）——只断言非失败。
    const childRow = await new GenerationRepository(t.db).findById(child.generation_id);
    expect(childRow!.parentGenerationId).toBe(parent.id);
    expect(['pending', 'running', 'streaming', 'completed']).toContain(childRow!.status);
    expect(childRow!.runtimeSnapshot).toEqual(snapshot);
    expect(childRow!.systemPromptSnapshot).toBe('你是檐岚');
    const childLinks = await new GenerationMessageLinkRepository(t.db).listInputsByGeneration(child.generation_id);
    expect(childLinks).toHaveLength(2);
    expect(childLinks.map((l) => l.messageId)).toEqual([a!.id, b!.id]);
    expect(childLinks.map((l) => l.seqInGeneration)).toEqual([1, 2]);
    expect(childLinks.every((l) => l.isTrigger === true && l.roleSnapshot === 'user')).toBe(true);
    expect(childLinks.map((l) => l.contentSnapshot)).toEqual(['M1', 'M2']);

    // 子代经 5.4 编排执行 → 完成 → trigger 标已回答
    await waitGenerationTerminal(child.generation_id);
    expect((await new GenerationRepository(t.db).findById(child.generation_id))!.status).toBe('completed');
    expect(m.runs.get(child.generation_id)!.status).toBe('completed');
    unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).toEqual([]);
    await app.close();
  });

  it('retry 不重读新 Context：改 system_prompt / runtime_config / external_runtime_config 后子代仍用原快照并跑通原 Runtime', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const app = await makeLifecycleApp({ 'ref-ORIG': TOKEN });
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    const { external, config } = await seedExternalRuntime(agent.id, {
      baseUrl: m.baseUrl,
      authTokenRef: 'ref-ORIG',
      model: 'mock-orig',
      params: { mock_scenario: 'echo-orig' },
    });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    // 父 Generation 创建即冻结快照
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const parentId = (res.json() as GenerationCreated).generation.generation_id;
    await waitGenerationTerminal(parentId); // 父代完成（原 Runtime）

    // 修改 mutable current config（retry 不得据此改变子代）
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '改过的 Prompt' });
    await new RuntimeConfigRepository(t.db).update(config.id, { model: 'other-model', params: { x: 1 } });
    await new ExternalRuntimeConfigRepository(t.db).update(external.id, {
      baseUrl: 'http://changed:9999/v2',
      authTokenRef: 'ref-CHANGED',
    });

    const retry = await postRetry(app, parentId);
    expect(retry.statusCode).toBe(202);
    const child = (retry.json() as GenerationCreated).generation;
    // 子代快照仍为原值（若重读新 config 会指向 changed base_url / 新 model / 新 prompt）
    expect(child.runtime_snapshot).toMatchObject({
      runtime_type: 'external',
      model: 'mock-orig',
      params: { mock_scenario: 'echo-orig' },
      base_url: m.baseUrl,
      auth_token_ref: 'ref-ORIG',
    });
    expect(child.system_prompt_snapshot).toBe('你是檐岚');

    // 子代实际用原 base_url 跑通 → completed（证明执行不重读 mutable config）
    await waitGenerationTerminal(child.generation_id);
    expect((await new GenerationRepository(t.db).findById(child.generation_id))!.status).toBe('completed');
    expect(m.runs.get(child.generation_id)!.status).toBe('completed');
    await app.close();
  });

  it('aborted → retry：子代完成 → Trigger 才标已回答（aborted 源不标）', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 500 });
    const app = await makeLifecycleApp();
    const { conv } = await seedChain(1, m);
    const msg = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items[0]!;

    const res = await postGeneration(app, conv.id);
    const parentId = (res.json() as GenerationCreated).generation.generation_id;
    // 首事件前 abort → aborted（源）
    const ab = await postAbort(app, parentId);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');
    // aborted 不标已回答
    let unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).toContain(msg.id);

    const retry = await postRetry(app, parentId);
    expect(retry.statusCode).toBe(202);
    const childId = (retry.json() as GenerationCreated).generation.generation_id;
    await waitGenerationTerminal(childId);
    const child = await new GenerationRepository(t.db).findById(childId);
    expect(child!.status).toBe('completed');
    expect(child!.parentGenerationId).toBe(parentId);
    // completed 后 → Trigger 已回答
    unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).not.toContain(msg.id);
    await app.close();
  });

  it('completed → retry：可重新生成（regenerate），子代复制快照', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const app = await makeLifecycleApp();
    const { conv } = await seedChain(1, m);

    const res = await postGeneration(app, conv.id);
    const parentId = (res.json() as GenerationCreated).generation.generation_id;
    await waitGenerationTerminal(parentId);
    expect((await new GenerationRepository(t.db).findById(parentId))!.status).toBe('completed');

    const retry = await postRetry(app, parentId);
    expect(retry.statusCode).toBe(202);
    const childId = (retry.json() as GenerationCreated).generation.generation_id;
    expect(childId).not.toBe(parentId);
    const childRow = await new GenerationRepository(t.db).findById(childId);
    expect(childRow!.parentGenerationId).toBe(parentId);
    expect(childRow!.systemPromptSnapshot).toBe('你是檐岚');
    expect(await countRows(t.pool, 'generation')).toBe(2);
    await app.close();
  });

  it('幂等：同 key 重放原 202 + 原子 Generation id（子代 active 也不 409）；异 key → 409（single-active）', async () => {
    const app = await makeApp(); // 无编排 → 子代保持 pending（active）
    const { conv, messages } = await seedChain(1);
    const parent = await seedGeneration(conv.id, conv.agentId, {
      status: 'failed',
      runtimeSnapshot: { runtime_type: 'external', base_url: 'http://127.0.0.1:9/x', auth_token_ref: 'r' },
      inputLinks: [{ messageId: messages[0]!.id, isTrigger: true, seq: 1, content: 'M1' }],
    });

    const key = 'idem-retry-1';
    const r1 = await postRetry(app, parent.id, { key });
    expect(r1.statusCode).toBe(202);
    const child1 = (r1.json() as GenerationCreated).generation.generation_id;

    // 幂等记录：resource_type=generation、resource_id=child1；scope 含实际 parent id
    //（5.6 Review A：scope 必须含 generation_id，不用路由模板）
    const recs = await t.pool.query<{ resource_type: string; resource_id: string }>(
      `SELECT resource_type, resource_id FROM idempotency_record WHERE scope = $1`,
      [`POST /api/v1/generations/${parent.id}/retry`],
    );
    expect(recs.rows).toHaveLength(1);
    expect(recs.rows[0]!.resource_type).toBe('generation');
    expect(recs.rows[0]!.resource_id).toBe(child1);

    // 同 key 重放（子代 active）→ 原 202 + 原 id，不 409（Idempotency 先于 active 检查）
    const r2 = await postRetry(app, parent.id, { key });
    expect(r2.statusCode).toBe(202);
    expect((r2.json() as GenerationCreated).generation.generation_id).toBe(child1);
    expect(await countRows(t.pool, 'generation')).toBe(2); // parent + 1 child

    // 异 key → 再次创建子代，但 child1 仍 active → 409（single-active）
    const r3 = await postRetry(app, parent.id, { key: 'idem-retry-2' });
    expect(r3.statusCode).toBe(409);
    expect((r3.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    await app.close();
  });

  it('幂等 scope 含 parent id：G1+K→C1、G1+K 重放 C1、G2+K 独立执行（不得跨 parent replay）', async () => {
    const app = await makeApp(); // 无编排 → 子代保持 pending（active）
    const seedParent = async (): Promise<{ parentId: string; convId: string }> => {
      const { conv, messages } = await seedChain(1);
      const parent = await seedGeneration(conv.id, conv.agentId, {
        status: 'failed',
        runtimeSnapshot: { runtime_type: 'external', base_url: 'http://127.0.0.1:9/x', auth_token_ref: 'r' },
        inputLinks: [{ messageId: messages[0]!.id, isTrigger: true, seq: 1, content: 'M1' }],
      });
      return { parentId: parent.id, convId: conv.id };
    };
    const g1 = await seedParent();
    const g2 = await seedParent();

    const key = 'idem-cross-parent';
    // 1. G1 + K → C1
    const r1 = await postRetry(app, g1.parentId, { key });
    expect(r1.statusCode).toBe(202);
    const c1 = (r1.json() as GenerationCreated).generation.generation_id;
    // 2. G1 + K → replay C1（同 parent 同 key，子代 active 也不 409）
    const r1b = await postRetry(app, g1.parentId, { key });
    expect(r1b.statusCode).toBe(202);
    expect((r1b.json() as GenerationCreated).generation.generation_id).toBe(c1);
    // 3. G2 + K → 独立执行（不得返回 C1）
    const r2 = await postRetry(app, g2.parentId, { key });
    expect(r2.statusCode).toBe(202);
    const c2 = (r2.json() as GenerationCreated).generation.generation_id;
    expect(c2).not.toBe(c1);

    // 两个独立幂等记录：scope 各含实际 parent id
    const recs = await t.pool.query<{ scope: string; resource_id: string }>(
      `SELECT scope, resource_id FROM idempotency_record WHERE idempotency_key = $1`,
      [key],
    );
    expect(recs.rows).toHaveLength(2);
    const scopes = recs.rows.map((r) => r.scope).sort();
    expect(scopes).toEqual(
      [`POST /api/v1/generations/${g1.parentId}/retry`, `POST /api/v1/generations/${g2.parentId}/retry`].sort(),
    );
    expect(recs.rows.map((r) => r.resource_id).sort()).toEqual([c1, c2].sort());
    expect(await countRows(t.pool, 'generation')).toBe(4); // 2 parents + 2 children
    await app.close();
  });

  it('父终态但会话另有 active Generation → 409 generation_in_progress', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(1);
    const parent = await seedGeneration(conv.id, conv.agentId, {
      status: 'failed',
      runtimeSnapshot: { runtime_type: 'external', base_url: 'http://x' },
      inputLinks: [{ messageId: messages[0]!.id, isTrigger: true, seq: 1, content: 'M1' }],
    });
    // 会话已有一个 active Generation（另一个 run）
    await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', base_url: 'http://y' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });

    const retry = await postRetry(app, parent.id);
    expect(retry.statusCode).toBe(409);
    expect((retry.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    await app.close();
  });

  it('无 input links（无冻结上下文）→ 409 invalid_state', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    const parent = await seedGeneration(conv.id, conv.agentId, { status: 'failed' }); // 无 inputLinks

    const retry = await postRetry(app, parent.id);
    expect(retry.statusCode).toBe(409);
    expect((retry.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('deleted conversation → 409 invalid_state（历史只读）', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(1);
    const parent = await seedGeneration(conv.id, conv.agentId, {
      status: 'failed',
      runtimeSnapshot: { runtime_type: 'external', base_url: 'http://x' },
      inputLinks: [{ messageId: messages[0]!.id, isTrigger: true, seq: 1, content: 'M1' }],
    });
    await new ConversationRepository(t.db).softDelete(conv.id);

    const retry = await postRetry(app, parent.id);
    expect(retry.statusCode).toBe(409);
    expect((retry.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('事务回滚：link 写入失败 → 子 Generation 不回写（无脏数据）', async () => {
    const { conv, messages } = await seedChain(1);
    const parent = await seedGeneration(conv.id, conv.agentId, {
      status: 'failed',
      runtimeSnapshot: { runtime_type: 'external', base_url: 'http://x' },
      inputLinks: [{ messageId: messages[0]!.id, isTrigger: true, seq: 1, content: 'M1' }],
    });

    const service = new GenerationRetryService({
      tx: new TransactionManager(t.db),
      generationRepo: new GenerationRepository(t.db),
      conversationRepo: new ConversationRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
      linkRepoFactory: () => ({
        create: async () => {
          throw new Error('link write failed (test injection)');
        },
      }),
    });

    await expect(service.retry({ generationId: parent.id })).rejects.toThrow('link write failed');
    expect(await countRows(t.pool, 'generation')).toBe(1); // 只有 parent
    expect(await countRows(t.pool, 'generation_message_link')).toBe(1); // 只有 parent 的 link
  });
});
