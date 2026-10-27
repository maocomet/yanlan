import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  type ActorRow,
  type ConversationRow,
  type ProviderConnectionRow,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import type { ProviderEndpointPolicy } from '../src/provider-endpoint-policy.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockDeepSeekServer, type MockDeepSeekServer } from './helpers/deepseek-mock.js';

/**
 * Gate 2b DeepSeek 真实主链路（fake 端点，chat_backend_test）：
 * seed agent + profile + provider_connection(deepseek) + runtime_config(deepseek) + conversation + messages
 * → 刷新模型（GET /models）→ POST generations → 202 → SSE 完整事件序列 → assistant 落库 + usage 落库
 * → GET generation 终态快照（runtime_snapshot.key_ref 冻结）。
 *
 * 覆盖任务书 §3.3：
 * - 集成：创建 DeepSeek connection → 刷新模型 → 给 Agent 保存 runtime → 发消息 → 创建 Generation → SSE 完成；
 * - Key 轮换语义：轮换后旧 generation 仍按冻结的 key_ref 处理（retry 不从 mutable connection 重读导致快照漂移）。
 *
 * 纯本地 fake 端点，不依赖真实互联网 / 真实 Key。DB 集成经 TEST_DATABASE_URL（chat_backend_test）或隧道。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const DS_KEY = 'sk-ds-fake-key-abcdef123456';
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

function parseSse(body: string): Array<{ id?: string; event: string; data: string }> {
  const out: Array<{ id?: string; event: string; data: string }> = [];
  for (const block of body.split('\n\n')) {
    const frame: { id?: string; event: string; data: string } = { event: '', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) frame.id = line.slice(4);
      else if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = line.slice(6);
    }
    if (frame.event !== '') out.push(frame);
  }
  return out;
}

runIfDb('Gate 2b · DeepSeek 主链路端到端（fake 端点，chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockDeepSeekServer | undefined;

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

  function trustedDeepSeekEndpoint(baseUrl: string): ProviderEndpointPolicy {
    return {
      normalize(provider, candidate) {
        if (provider !== 'deepseek' || candidate !== baseUrl) throw new Error('unexpected test endpoint');
        return baseUrl;
      },
    };
  }

  async function seedChain(
    deepSeekBaseUrl: string,
    messageCount = 3,
    params: Record<string, unknown> = { temperature: 0.7 },
    opts: { key?: string } = {},
  ): Promise<{ conv: ConversationRow; agent: ActorRow; conn: ProviderConnectionRow; rcId: string }> {
    const actorRepo = new ActorRepository(t.db);
    const agent: ActorRow = await actorRepo.create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '你是檐岚，一个友好的 AI 助手。' });

    // 5.7 Secret persistence adapter：真实 encrypt → api_key_ciphertext(BYTEA) 落库 → key_ref 唯一（deepseek:sk_<id>）
    const secretStore = new InMemorySecretStore(KEY_B64);
    const connRepo = new ProviderConnectionRepository(t.db);
    const svc = new ProviderConnectionSecretService(connRepo, secretStore, {
      endpointPolicy: trustedDeepSeekEndpoint(deepSeekBaseUrl),
    });
    const conn = await svc.create({
      provider: 'deepseek',
      name: 'deepseek-test',
      baseUrl: deepSeekBaseUrl,
      apiKey: opts.key ?? DS_KEY,
    });
    expect(conn.keyRef).toContain('deepseek:sk_');

    const rc = await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'deepseek',
      model: 'deepseek-chat',
      params,
      capabilities: {},
      providerConnectionId: conn.id,
    });

    const conv: ConversationRow = await new ConversationRepository(t.db).create({ agentId: agent.id, title: '会话' });
    const msgRepo = new MessageRepository(t.db);
    for (let i = 1; i <= messageCount; i += 1) {
      await msgRepo.create({
        conversationId: conv.id,
        conversationSeq: await msgRepo.nextConversationSeq(conv.id),
        authorKind: 'user',
        role: 'user',
        content: `M${i}`,
        createdAt: new Date(),
      });
    }
    return { conv, agent, conn, rcId: rc.id };
  }

  async function makeApp() {
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore: new InMemorySecretStore(KEY_B64),
      providerEndpointPolicy: trustedDeepSeekEndpoint(mock!.baseUrl),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  /** 等 Generation 到终态（DB 侧就绪）。 */
  async function waitGenerationTerminal(genId: string, timeoutMs = 120000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('端到端 DeepSeek 主链路：connection → 刷新模型 → runtime → messages → generation → 202 → SSE 完整事件 → assistant + usage 落库 → 快照', async () => {
    mock = createMockDeepSeekServer({ defaultScenario: 'normal', chunkDelayMs: 5 });
    await mock.start();
    const { conv, conn } = await seedChain(mock.baseUrl, 3);
    const app = await makeApp();
    try {
      // 刷新模型（GET {base}/models）：DeepSeek 官方响应 data[]（保留真实 ID，不硬编码清单）
      const refresh = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${conn.id}/models:refresh`,
        headers: AUTH,
      });
      expect(refresh.statusCode).toBe(200);
      const refreshBody = refresh.json() as { models: Array<{ id: string }>; stale: boolean };
      expect(refreshBody.stale).toBe(false);
      expect(refreshBody.models.map((m) => m.id)).toEqual(
        expect.arrayContaining(['deepseek-chat', 'deepseek-reasoner']),
      );

      // 创建 Generation
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;

      await waitGenerationTerminal(genId);

      // SSE 完整事件序列（replay 已落库事件）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(streamRes.statusCode).toBe(200);
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);

      // GET generation 终态快照：completed / output_messages / usage / snapshots
      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.status).toBe('completed');
      expect(body.generation.runtime_snapshot.runtime_type).toBe('deepseek');
      expect(body.generation.runtime_snapshot.key_ref).toContain('deepseek:sk_');
      expect(body.generation.system_prompt_snapshot).toBe('你是檐岚，一个友好的 AI 助手。');
      expect(body.generation.output_messages).toHaveLength(1);
      expect(body.generation.output_messages[0].content).toBe('你好，我是 DeepSeek。');
      expect(body.generation.usage.accuracy).toBe('official');
      expect(body.generation.usage.input_tokens).toBe(25);
      expect(body.generation.usage.cost_amount).toBeNull(); // DeepSeek 不返成本
      expect(body.generation.error).toBeNull();

      // 落库：assistant message + output link + usage + 事件
      const allMsgs = await new MessageRepository(t.db).listByConversation(conv.id, {
        includeDeleted: true,
        limit: 200,
      });
      expect(allMsgs.items).toHaveLength(4); // 3 user + 1 assistant
      const aiMsg = allMsgs.items.find((mm) => mm.authorKind === 'ai')!;
      expect(aiMsg.role).toBe('assistant');
      expect(aiMsg.status).toBe('complete');

      const outputs = await new GenerationMessageLinkRepository(t.db).listOutputsByGeneration(genId);
      expect(outputs).toHaveLength(1);
      expect(outputs[0].contentSnapshot).toBe('你好，我是 DeepSeek。');

      const usageRow = await new GenerationUsageRepository(t.db).getByGeneration(genId);
      expect(usageRow).toBeDefined();
      expect(usageRow!.inputTokens).toBe(25);
      expect(usageRow!.accuracy).toBe('official');
      expect(usageRow!.costAmount).toBeNull(); // DeepSeek 无 cost → NULL（不伪造）

      const evts = await new GenerationEventRepository(t.db).listByGeneration(genId);
      expect(evts.map((e) => e.eventType)).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
      const deltaEvt = evts.find((e) => e.eventType === 'text.delta')!;
      expect((deltaEvt.payload as { delta: string }).delta).toBe('你好，我是 DeepSeek。');
    } finally {
      await app.close();
    }
  });

  it('Key 轮换：旧 generation 快照冻结 key_ref，retry 仍按旧 Key（不从 mutable connection 重读导致快照漂移）', async () => {
    // mock 只接受 OLD key；若 retry 重读 mutable config（已被指到 NEW key 的 connection）→ mock 401 → child 失败。
    mock = createMockDeepSeekServer({ defaultScenario: 'normal', expectAuth: DS_KEY, chunkDelayMs: 5 });
    await mock.start();
    const { conv, rcId } = await seedChain(mock.baseUrl, 2, { temperature: 0.7 }, { key: DS_KEY });
    const app = await makeApp();
    try {
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      const parentId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(parentId);
      const parent = await new GenerationRepository(t.db).findById(parentId);
      expect(parent!.status).toBe('completed');
      const parentKeyRef = (parent!.runtimeSnapshot as { key_ref?: string }).key_ref;
      expect(parentKeyRef).toContain('deepseek:sk_');

      // 轮换：新建 connection（NEW key）并把 runtime_config 指过去（mutable config 已变化）。
      const newKey = 'sk-ds-NEW-key-abcdef123456';
      const svc = new ProviderConnectionSecretService(
        new ProviderConnectionRepository(t.db),
        new InMemorySecretStore(KEY_B64),
        { endpointPolicy: trustedDeepSeekEndpoint(mock.baseUrl) },
      );
      const conn2 = await svc.create({
        provider: 'deepseek',
        name: 'deepseek-rotated',
        baseUrl: mock.baseUrl,
        apiKey: newKey,
      });
      await new RuntimeConfigRepository(t.db).update(rcId, { providerConnectionId: conn2.id });

      // retry parent → child：必须仍用旧 Key（snapshot 冻结 key_ref，mock expectAuth=DS_KEY 校验）。
      const retry = await app.inject({
        method: 'POST',
        url: `/api/v1/generations/${parentId}/retry`,
        headers: AUTH,
      });
      expect(retry.statusCode).toBe(202);
      const childId = (retry.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(childId);

      const child = await new GenerationRepository(t.db).findById(childId);
      expect(child!.status).toBe('completed'); // mock 收到 OLD key 才会成功；漂移 → provider_unconfigured 失败
      expect((child!.runtimeSnapshot as { key_ref?: string }).key_ref).toBe(parentKeyRef); // 快照不漂移
      // 出站请求全部携带 OLD key（mock 未 401）
      expect(mock!.requests.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it('错误信封：连接 401 → generation.error provider_unconfigured（fail-closed，无事件输出）', async () => {
    mock = createMockDeepSeekServer({ defaultScenario: 'error-401' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 1);
    const app = await makeApp();
    try {
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);

      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.status).toBe('failed');
      expect(body.generation.error.code).toBe('provider_unconfigured');

      // SSE：generation.error（连接阶段失败由生命周期补齐终态）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toEqual(['generation.error']);
    } finally {
      await app.close();
    }
  });

  it('usage 落库：DeepSeek 官方 usage + cost_amount NULL（generation_usage 不伪造成本）', async () => {
    mock = createMockDeepSeekServer({ defaultScenario: 'normal' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 2);
    const app = await makeApp();
    try {
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);

      const usageRow = await new GenerationUsageRepository(t.db).getByGeneration(genId);
      expect(usageRow!.accuracy).toBe('official');
      expect(usageRow!.inputTokens).toBe(25);
      expect(usageRow!.outputTokens).toBe(7);
      expect(usageRow!.totalTokens).toBe(32);
      // DeepSeek 不返回 cost / currency → NULL（不伪造）
      expect(usageRow!.costAmount).toBeNull();
      expect(usageRow!.costCurrency).toBeNull();
      expect(await countRows(t.pool, 'generation_usage')).toBe(1);
    } finally {
      await app.close();
    }
  });
});
