import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  RuntimeConfigRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { ContextAssembler, HistoryBuilder, TriggerSelector } from '../src/context/index.js';
import { GenerationCreateService } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.3 Generation 创建（chat_backend_test）：Trigger 选择 + 创建即快照 +
 * single-active（应用层 + DB partial unique index）+ Idempotency 重放先于并发。
 * 验证真实 SQL：findActiveByConversation、generation_single_active_idx 冲突捕获、
 * generation + generation_message_link 单事务原子性、Idempotency replay 短路。
 */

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

runIfDb('5.3 · Generation 创建（chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t.pool.end();
  });

  async function makeApp(executor?: (id: string) => void) {
    return buildApp({ config: testConfig(), db: t.db, logger: false, generationExecutor: executor });
  }

  async function seedAgent(): Promise<ActorRow> {
    const repo = new ActorRepository(t.db);
    return repo.create({ slug: `ag-${Math.random().toString(36).slice(2)}`, name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  async function seedRuntimeConfig(agentId: string): Promise<void> {
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: 'mock',
      params: { mock_scenario: 'echo' },
      capabilities: {},
    });
  }

  /** 直接落库用户消息（conversation_seq 自动分配；输入侧 API 已在 5.1 验证）。 */
  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
    });
  }

  async function seedBase(agentId: string): Promise<ConversationRow> {
    await seedProfile(agentId, '你是檐岚');
    await seedRuntimeConfig(agentId);
    return seedConversation(agentId);
  }

  /** 完整 seed：agent + profile + runtime_config + conversation + N 条用户消息。 */
  async function seedChain(n: number): Promise<{ conv: ConversationRow; messages: Array<{ id: string }> }> {
    const agent = await seedAgent();
    const conv = await seedBase(agent.id);
    const messages = [];
    for (let i = 1; i <= n; i += 1) {
      messages.push(await userMsg(conv.id, `M${i}`));
    }
    return { conv, messages };
  }

  async function postGeneration(
    app: Awaited<ReturnType<typeof makeApp>>,
    convId: string,
    opts: { body?: unknown; key?: string } = {},
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: opts.key !== undefined ? { ...AUTH, 'idempotency-key': opts.key } : AUTH,
      payload: opts.body !== undefined ? (opts.body as Record<string, unknown>) : undefined,
    });
  }

  it('POST /generations → 202：创建即快照（generation + input links + trigger_messages + context）', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(2);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const body = res.json() as GenerationCreated;
    const gen = body.generation;
    expect(gen.generation_id).toBeTruthy();
    expect(gen.status).toBe('pending');
    expect(gen.trigger_messages.map((m) => m.message_id)).toEqual([messages[0]!.id, messages[1]!.id]);
    expect(gen.trigger_messages.map((m) => m.conversation_seq)).toEqual([1, 2]);
    expect(gen.trigger_messages.map((m) => m.content)).toEqual(['M1', 'M2']);
    expect(gen.runtime_snapshot).toEqual({
      runtime_type: 'external',
      model: 'mock',
      params: { mock_scenario: 'echo' },
      capabilities: {},
      provider_connection_id: null,
      external_runtime_config_id: null,
    });
    expect(gen.system_prompt_snapshot).toBe('你是檐岚');
    expect(gen.context.system_prompt).toBe('你是檐岚');
    expect(gen.context.message_count).toBe(2);
    expect(gen.context.assembled_by).toBe('ContextAssembler');

    // DB 断言：generation 行 + 2 条 input link（seq 1..2、is_trigger=true、content_snapshot）。
    const genRow = await new GenerationRepository(t.db).findById(gen.generation_id);
    expect(genRow).toBeDefined();
    expect(genRow!.status).toBe('pending');
    expect(genRow!.systemPromptSnapshot).toBe('你是檐岚');
    expect(genRow!.runtimeSnapshot).toEqual(gen.runtime_snapshot);
    expect(genRow!.conversationId).toBe(conv.id);

    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(gen.generation_id);
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.messageId)).toEqual([messages[0]!.id, messages[1]!.id]);
    expect(links.map((l) => l.seqInGeneration)).toEqual([1, 2]);
    expect(links.every((l) => l.direction === 'input' && l.isTrigger === true)).toBe(true);
    expect(links.map((l) => l.contentSnapshot)).toEqual(['M1', 'M2']);
    expect(links.every((l) => l.roleSnapshot === 'user')).toBe(true);
    await app.close();
  });

  it('single-active：同会话第二次创建（无幂等键）→ 409 generation_in_progress', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    expect((await postGeneration(app, conv.id)).statusCode).toBe(202);
    const res2 = await postGeneration(app, conv.id);
    expect(res2.statusCode).toBe(409);
    expect((res2.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    await app.close();
  });

  it('并发：两条并发 POST → 一条 202 一条 409；DB 仅一条 active Generation', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    const results = await Promise.all([postGeneration(app, conv.id), postGeneration(app, conv.id)]);
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([202, 409]);
    const genRepo = new GenerationRepository(t.db);
    expect((await genRepo.findByStatus(['pending', 'running', 'streaming'])).items).toHaveLength(1);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    await app.close();
  });

  it('幂等：同 key 同 body 重放原 202 + 原 generation_id（即使原 Generation running 也不 409）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);

    const key = 'idem-gen-1';
    const res1 = await postGeneration(app, conv.id, { key });
    expect(res1.statusCode).toBe(202);
    const genId = (res1.json() as GenerationCreated).generation.generation_id;

    // 幂等记录：resource_type=generation、resource_id=genId
    const recs = await t.pool.query<{ resource_type: string; resource_id: string }>(
      `SELECT resource_type, resource_id FROM idempotency_record WHERE scope = $1`,
      [`POST /api/v1/conversations/:conversation_id/generations`],
    );
    expect(recs.rows).toHaveLength(1);
    expect(recs.rows[0]!.resource_type).toBe('generation');
    expect(recs.rows[0]!.resource_id).toBe(genId);

    // 把原 Generation 置为 running → 重放仍 202 + 原 id（不 409）
    await new GenerationRepository(t.db).updateStatus(genId, 'running');
    const res2 = await postGeneration(app, conv.id, { key });
    expect(res2.statusCode).toBe(202);
    const body2 = res2.json() as GenerationCreated;
    expect(body2.generation.generation_id).toBe(genId);
    expect(await countRows(t.pool, 'generation')).toBe(1);

    // 同 key 异 body → 409 conflict（不重放）
    const res3 = await postGeneration(app, conv.id, { key, body: { message_ids: ['some-other-message'] } });
    expect(res3.statusCode).toBe(409);
    expect((res3.json() as { error: { code: string } }).error.code).toBe('conflict');
    await app.close();
  });

  it('显式 message_ids 只回答选中项（B 不进上下文、不落 link）', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(2);
    const [a, b] = messages;

    const res = await postGeneration(app, conv.id, { body: { message_ids: [a!.id] } });
    expect(res.statusCode).toBe(202);
    const body = res.json() as GenerationCreated;
    expect(body.generation.trigger_messages.map((m) => m.message_id)).toEqual([a!.id]);
    expect(body.generation.context.message_count).toBe(1);

    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(body.generation.generation_id);
    expect(links).toHaveLength(1);
    expect(links[0]!.messageId).toBe(a!.id);
    expect(links[0]!.isTrigger).toBe(true);
    expect(links.some((l) => l.messageId === b!.id)).toBe(false);
    await app.close();
  });

  it('显式 message_ids 全不匹配（属其他会话/已答复）→ 409 invalid_state（无待答复）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(2);
    const res = await postGeneration(app, conv.id, {
      body: { message_ids: ['01J00000000000000000000000'] },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('无待答复消息（全部已 completed）→ 409 invalid_state', async () => {
    const app = await makeApp();
    const { conv, messages } = await seedChain(1);
    // 把消息标为"已答复"：completed Generation + is_trigger=true input link
    const g = await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', provider: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: g.id,
      messageId: messages[0]!.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: 'M1',
    });

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('conversation 不存在 → 404', async () => {
    const app = await makeApp();
    const res = await postGeneration(app, '01J00000000000000000000000');
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('not_found');
    await app.close();
  });

  it('deleted conversation → 409 invalid_state（历史只读，不建新 Generation）', async () => {
    const app = await makeApp();
    const { conv } = await seedChain(1);
    await new ConversationRepository(t.db).softDelete(conv.id);
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('无 runtime_config → 500 provider_unconfigured（fail-closed，不创建）', async () => {
    const app = await makeApp();
    const agent = await seedAgent();
    await seedProfile(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: { code: string } }).error.code).toBe('provider_unconfigured');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    await app.close();
  });

  it('创建后调度执行：注入 executor 证明被调用（生成 id 一致）', async () => {
    const calls: string[] = [];
    const app = await makeApp((id) => {
      calls.push(id);
    });
    const { conv } = await seedChain(1);
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as GenerationCreated).generation.generation_id;
    expect(calls).toEqual([genId]);
    await app.close();
  });

  it('事务回滚：link 写入失败 → generation 不回写（无脏数据）', async () => {
    const agent = await seedAgent();
    const conv = await seedBase(agent.id);
    await userMsg(conv.id, 'M1');

    const assembler = new ContextAssembler({
      agentProfile: new AgentProfileRepository(t.db),
      triggerSelector: new TriggerSelector({ messages: new MessageRepository(t.db) }),
      historyBuilder: new HistoryBuilder({
        generations: new GenerationRepository(t.db),
        links: new GenerationMessageLinkRepository(t.db),
      }),
    });
    const service = new GenerationCreateService({
      tx: new TransactionManager(t.db),
      conversationRepo: new ConversationRepository(t.db),
      generationRepo: new GenerationRepository(t.db),
      runtimeConfigRepo: new RuntimeConfigRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      assembler,
      // 测试注入：link 写入必失败 → generation + link 必须整体回滚
      linkRepoFactory: () => ({
        create: async () => {
          throw new Error('link write failed (test injection)');
        },
      }),
    });

    await expect(service.create({ conversationId: conv.id })).rejects.toThrow('link write failed');
    expect(await countRows(t.pool, 'generation')).toBe(0);
    expect(await countRows(t.pool, 'generation_message_link')).toBe(0);
  });
});
