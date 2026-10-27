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
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';

/**
 * 5.8 OpenRouter 真实主链路（fake 端点，chat_backend_test）：
 * seed agent + profile + provider_connection(openrouter) + runtime_config + conversation + messages
 * → POST generations → 202 → SSE 完整事件序列 → assistant 落库 + usage 落库 → GET generation 终态快照。
 *
 * 覆盖顺序书 §5.8 "真实端到端"的本地等价（真实出站调用需人工门禁，归 VPS 一次性验证）：
 * - 经 5.7 Secret persistence adapter（真实 encrypt→BYTEA→decrypt 路径）解析 Key；
 * - registry 默认注册 openrouter（createSnapshotRuntimeRegistry 内建 resolver）；
 * - runtime_snapshot 冻结 key_ref / base_url / model → 执行不重读 mutable config；
 * - generation.error 统一信封（401 → provider_unconfigured 等）。
 */

const fixtureEndpoint = { normalize(_provider: string, url: string | null | undefined): string { if (!url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/api\/v1|\/api\/paas\/v4)?$/.test(url)) throw new Error('fixture endpoint rejected'); return url; } };

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const OPENROUTER_KEY = 'sk-or-fake-key-abcdef123456';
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

runIfDb('5.8 · OpenRouter 主链路端到端（fake 端点，chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockOpenRouterServer | undefined;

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

  async function seedChain(
    openRouterBaseUrl: string,
    messageCount = 3,
    params: Record<string, unknown> = { temperature: 0.7 },
  ): Promise<{ conv: ConversationRow }> {
    const actorRepo = new ActorRepository(t.db);
    const agent: ActorRow = await actorRepo.create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '你是檐岚，一个友好的 AI 助手。' });

    // 5.7 Secret persistence adapter：真实 encrypt → api_key_ciphertext(BYTEA) 落库 → key_ref 唯一
    const secretStore = new InMemorySecretStore(KEY_B64);
    const connRepo = new ProviderConnectionRepository(t.db);
    const svc = new ProviderConnectionSecretService(connRepo, secretStore, { endpointPolicy: fixtureEndpoint });
    const conn = await svc.create({
      provider: 'openrouter',
      name: 'openrouter-test',
      baseUrl: openRouterBaseUrl,
      apiKey: OPENROUTER_KEY,
    });

    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'openrouter',
      model: 'fake-model',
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
    return { conv };
  }

  async function makeApp() {
    return buildApp({
      providerEndpointPolicy: fixtureEndpoint,
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore: new InMemorySecretStore(KEY_B64),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  /** 等 Generation 到终态（DB 侧就绪）。 */
  async function waitGenerationTerminal(genId: string, timeoutMs = 8000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('端到端 OpenRouter 主链路：messages×3 → generation → 202 → SSE 完整事件 → assistant + usage 落库 → 快照', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal', chunkDelayMs: 5 });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 3);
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

      // SSE 完整事件序列（replay 已落库事件）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(streamRes.statusCode).toBe(200);
      // 注：两个内容 chunk 5ms 间隔落入 DeltaCoalescer 100ms 窗口 → 合并为单个 text.delta（含完整内容）；
      // 运行时粒度（未合并）的双 delta 已由 openrouter-runtime.test.ts A 验证。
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
      expect(body.generation.runtime_snapshot.runtime_type).toBe('openrouter');
      expect(body.generation.runtime_snapshot.key_ref).toBeTruthy();
      expect(body.generation.runtime_snapshot.key_ref).toContain('openrouter:sk_');
      expect(body.generation.system_prompt_snapshot).toBe('你是檐岚，一个友好的 AI 助手。');
      expect(body.generation.output_messages).toHaveLength(1);
      expect(body.generation.output_messages[0].content).toBe('你好，我是 OpenRouter。');
      expect(body.generation.usage.accuracy).toBe('official');
      expect(body.generation.usage.input_tokens).toBe(25);
      expect(body.generation.usage.cost_amount).toBe('0.000123');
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

      const links = await new GenerationMessageLinkRepository(t.db).listInputsByGeneration(genId);
      expect(links).toHaveLength(3);
      const outputs = await new GenerationMessageLinkRepository(t.db).listOutputsByGeneration(genId);
      expect(outputs).toHaveLength(1);
      expect(outputs[0].contentSnapshot).toBe('你好，我是 OpenRouter。');

      const usageRow = await new GenerationUsageRepository(t.db).getByGeneration(genId);
      expect(usageRow).toBeDefined();
      expect(usageRow!.inputTokens).toBe(25);
      expect(usageRow!.accuracy).toBe('official');

      const evts = await new GenerationEventRepository(t.db).listByGeneration(genId);
      expect(evts.map((e) => e.eventType)).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
      // 合并后的 delta 内容 = 完整输出
      const deltaEvt = evts.find((e) => e.eventType === 'text.delta')!;
      expect((deltaEvt.payload as { delta: string }).delta).toBe('你好，我是 OpenRouter。');
    } finally {
      await app.close();
    }
  });

  it('单 active：同会话第二次创建 → 409 generation_in_progress（openrouter 同样受约束）', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal', chunkDelayMs: 200 });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 2);
    const app = await makeApp();
    try {
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(first.statusCode).toBe(202);
      const second = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.code).toBe('generation_in_progress');
    } finally {
      await app.close();
    }
  });

  it('错误信封：连接测试 401 → generation.error provider_unconfigured（fail-closed，无事件输出）', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'error-401' });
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

      // 触发下轮：failed trigger 仍未答复（per-message 判定）
      const again = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(again.statusCode).toBe(202); // 可重新回答
    } finally {
      await app.close();
    }
  });

  it('mid-stream error：delta 后 SSE error → generation.error(rate_limit)；部分消息保留；无 generation.completed', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal', midStreamError: { code: 429, message: 'rate limited' } });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 2);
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

      // 快照：failed + error.code=rate_limit；无 usage（error 不写 usage）
      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.status).toBe('failed');
      expect(body.generation.error.code).toBe('rate_limit');
      expect(body.generation.usage).toBeNull();

      // SSE 事件：generation.started → message.started → text.delta → generation.error（无 completed）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toEqual(['generation.started', 'message.started', 'text.delta', 'generation.error']);
      expect(events).not.toContain('generation.completed');
      expect(events).not.toContain('message.completed');

      // 落库：assistant 消息行已建且标 error（部分内容经 text.delta 事件保留）
      const allMsgs = await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 200 });
      const aiMsg = allMsgs.items.find((mm) => mm.authorKind === 'ai')!;
      expect(aiMsg.status).toBe('error');
      // 部分 delta 落库（生成事件），不是完整输出
      const evts = await new GenerationEventRepository(t.db).listByGeneration(genId);
      const deltas = evts.filter((e) => e.eventType === 'text.delta').map((e) => (e.payload as { delta: string }).delta);
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.join('')).not.toBe('你好，我是 OpenRouter。');
    } finally {
      await app.close();
    }
  });

  it('usage 落库：官方 usage + cost_amount 文本列（generation_usage 不伪造）', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal' });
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
      expect(usageRow!.costAmount).toBe('0.000123');
      // Review A：OpenRouter 不返回 currency → cost_currency 存 NULL（不伪造 USD）
      expect(usageRow!.costCurrency).toBeNull();
      expect(await countRows(t.pool, 'generation_usage')).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('Cache-E3. snapshot 冻结 cache 配置（target_ttl=1h + mode=explicit）：runtime_snapshot.params.cache + 请求发官方 cache_control + session_id', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal' });
    await mock.start();
    // mode=explicit：调用方声明该模型官方支持显式 1h TTL → 才发送 cache_control.ttl（Cache Review）
    const { conv } = await seedChain(mock.baseUrl, 2, {
      temperature: 0.7,
      cache: { enabled: true, target_ttl: '1h', mode: 'explicit' },
    });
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

      // 快照冻结 cache 配置（原始 params.cache 原样冻结）+ conversation_id（snapshot-only，retry 可直接复用）
      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.runtime_snapshot.params.cache).toEqual({ enabled: true, target_ttl: '1h', mode: 'explicit' });
      expect(body.generation.runtime_snapshot.conversation_id).toBe(conv.id);

      // 真实出站请求：官方 cache_control（含 ttl 1h，仅 explicit mode）+ session_id（sticky routing），无 `cache` 配置字段泄漏
      const sent = mock.requests[0]!.body;
      expect(sent.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      expect(typeof sent.session_id).toBe('string');
      expect(sent.session_id!.length).toBeLessThanOrEqual(64);
      expect(sent.session_id).not.toContain(conv.id); // 不暴露内部 conversation_id
      expect('cache' in sent).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('Cache-E4. retry 完整复用父代 cache snapshot（不改 mutable config 后不重读）', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 2, { temperature: 0.7, cache: { enabled: true, target_ttl: '1h' } });
    const app = await makeApp();
    try {
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      const parentId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(parentId);

      const retry = await app.inject({
        method: 'POST',
        url: `/api/v1/generations/${parentId}/retry`,
        headers: AUTH,
      });
      expect(retry.statusCode).toBe(202);
      const childId = (retry.json() as { generation: { generation_id: string } }).generation.generation_id;

      const parent = await new GenerationRepository(t.db).findById(parentId);
      const child = await new GenerationRepository(t.db).findById(childId);
      const parentCache = (parent!.runtimeSnapshot as { params: Record<string, unknown> }).params.cache;
      const childCache = (child!.runtimeSnapshot as { params: Record<string, unknown> }).params.cache;
      expect(childCache).toEqual(parentCache); // retry 复用原 cache snapshot
      expect(childCache).toEqual({ enabled: true, target_ttl: '1h' });
      // conversation_id 同样冻结复用
      expect((child!.runtimeSnapshot as { conversation_id?: string | null }).conversation_id).toBe(conv.id);
    } finally {
      await app.close();
    }
  });

  it('幂等：同 Idempotency-Key 重试重放原 202 + 原 generation_id（openrouter 同语义）', async () => {
    mock = createMockOpenRouterServer({ defaultScenario: 'normal' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl, 2);
    const app = await makeApp();
    try {
      const key = `idem-${Math.random().toString(36).slice(2, 10)}`;
      const first = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { ...AUTH, 'idempotency-key': key },
      });
      expect(first.statusCode).toBe(202);
      const genId = (first.json() as { generation: { generation_id: string } }).generation.generation_id;

      const replay = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: { ...AUTH, 'idempotency-key': key },
      });
      expect(replay.statusCode).toBe(202);
      expect((replay.json() as { generation: { generation_id: string } }).generation.generation_id).toBe(genId);
    } finally {
      await app.close();
    }
  });
});
