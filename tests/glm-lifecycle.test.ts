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
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockGlmServer, type MockGlmServer } from './helpers/glm-mock.js';

/**
 * 5.9 GLM 真实主链路（fake 端点，chat_backend_test）：
 * seed agent + profile + provider_connection(glm) + runtime_config + conversation + messages
 * → POST generations → 202 → SSE 完整事件序列 → assistant 落库 + usage 落库 → GET generation 终态快照。
 *
 * 覆盖顺序书 §5.9 "真实端到端"的本地等价（真实出站调用需人工门禁，归 VPS 一次性验证）：
 * - 经 5.7 Secret persistence adapter（真实 encrypt→BYTEA→decrypt 路径）解析 Key（GLM 复用同一 adapter）；
 * - registry 默认注册 glm（createSnapshotRuntimeRegistry 内建 resolver）；
 * - runtime_snapshot 冻结 key_ref / base_url / model → 执行不重读 mutable config；
 * - generation.error 统一信封（401 → provider_unconfigured 等）；
 * - **GLM 连接测试（5.9 接入）**：provider=glm 创建 + POST /:id/test（fake `GET /models`）→ ok / error。
 */

const fixtureEndpoint = { normalize(_provider: string, url: string | null | undefined): string { if (!url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/api\/v1|\/api\/paas\/v4)?$/.test(url)) throw new Error('fixture endpoint rejected'); return url; } };

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const GLM_KEY = 'sk-glm-fake-key-abcdef123456';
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

runIfDb('5.9 · GLM 主链路端到端（fake 端点，chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockGlmServer | undefined;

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
    glmBaseUrl: string,
    messageCount = 3,
    params: Record<string, unknown> = { temperature: 0.7 },
  ): Promise<{ conv: ConversationRow }> {
    const actorRepo = new ActorRepository(t.db);
    const agent: ActorRow = await actorRepo.create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '你是檐岚，一个友好的 AI 助手。' });

    // 5.7 Secret persistence adapter（GLM 复用同一 adapter，仅 provider 参数不同）：encrypt → BYTEA 落库 → key_ref 唯一
    const secretStore = new InMemorySecretStore(KEY_B64);
    const connRepo = new ProviderConnectionRepository(t.db);
    const svc = new ProviderConnectionSecretService(connRepo, secretStore, { endpointPolicy: fixtureEndpoint });
    const conn = await svc.create({
      provider: 'glm',
      name: 'glm-test',
      baseUrl: glmBaseUrl,
      apiKey: GLM_KEY,
    });

    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'glm',
      model: 'fake-glm-model',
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

  it('端到端 GLM 主链路：messages×3 → generation → 202 → SSE 完整事件 → assistant + usage 落库 → 快照（cost 不伪造）', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal', chunkDelayMs: 5 });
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

      // SSE 完整事件序列（replay 已落库事件；两 chunk 5ms 落入 DeltaCoalescer 100ms 窗口合并为单 delta）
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
      expect(body.generation.runtime_snapshot.runtime_type).toBe('glm');
      expect(body.generation.runtime_snapshot.key_ref).toContain('glm:sk_');
      expect(body.generation.system_prompt_snapshot).toBe('你是檐岚，一个友好的 AI 助手。');
      expect(body.generation.output_messages).toHaveLength(1);
      expect(body.generation.output_messages[0].content).toBe('你好，我是 GLM。');
      expect(body.generation.usage.accuracy).toBe('official');
      expect(body.generation.usage.input_tokens).toBe(25);
      // GLM 不返回 cost → cost_amount null（不伪造成本）
      expect(body.generation.usage.cost_amount).toBeNull();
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
      expect(outputs[0].contentSnapshot).toBe('你好，我是 GLM。');

      const usageRow = await new GenerationUsageRepository(t.db).getByGeneration(genId);
      expect(usageRow).toBeDefined();
      expect(usageRow!.inputTokens).toBe(25);
      expect(usageRow!.accuracy).toBe('official');
      expect(usageRow!.costAmount).toBeNull(); // GLM 不返成本 → NULL（不伪造）

      const evts = await new GenerationEventRepository(t.db).listByGeneration(genId);
      expect(evts.map((e) => e.eventType)).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
    } finally {
      await app.close();
    }
  });

  it('单 active：同会话第二次创建 → 409 generation_in_progress（glm 同样受约束）', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal', chunkDelayMs: 200 });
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
    mock = createMockGlmServer({ defaultScenario: 'error-401' });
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

  it('GLM 特有敏感拦截：finish_reason=sensitive → generation.error(provider_error)；部分消息保留；usage明确不可用', async () => {
    mock = createMockGlmServer({ defaultScenario: 'sensitive', chunkDelayMs: 5 });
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

      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.status).toBe('failed');
      expect(body.generation.error.code).toBe('provider_error');
      expect(body.generation.usage).toMatchObject({accuracy:'unavailable',input_tokens:null,output_tokens:null,reasoning_tokens:null,total_tokens:null,cache_read_tokens:null,cache_creation_tokens:null});

      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toEqual(['generation.started', 'message.started', 'text.delta', 'generation.error']);
      expect(events).not.toContain('generation.completed');
      expect(events).not.toContain('message.completed');

      // 部分 delta 落库（生成事件），不是完整输出
      const evts = await new GenerationEventRepository(t.db).listByGeneration(genId);
      const deltas = evts.filter((e) => e.eventType === 'text.delta').map((e) => (e.payload as { delta: string }).delta);
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.join('')).not.toBe('你好，我是 GLM。');
    } finally {
      await app.close();
    }
  });

  it('usage 落库：官方 usage、cost_amount/cost_currency 为 NULL（不伪造成本）', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal' });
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
      expect(usageRow!.costAmount).toBeNull(); // GLM 不返成本
      expect(usageRow!.costCurrency).toBeNull(); // 不伪造 USD
    } finally {
      await app.close();
    }
  });

  it('幂等：同 Idempotency-Key 重试重放原 202 + 原 generation_id（glm 同语义）', async () => {
    mock = createMockGlmServer({ defaultScenario: 'normal' });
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

  it('GLM 连接测试（5.9 接入，capability probe）：provider=glm 创建 → POST /:id/test → status=ok（fake GET /models 200）', async () => {
    // 连接测试用独立 fake（GET /models 返回 200，probe 确认凭据有效）
    const connMock = createMockGlmServer({ modelsStatus: 200 });
    await connMock.start();
    const app = await makeApp();
    try {
      const createConn = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'glm', name: 'glm-conn', base_url: connMock.baseUrl, api_key: GLM_KEY },
      });
      expect(createConn.statusCode).toBe(201);
      const connId = (createConn.json() as { provider_connection: { id: string } }).provider_connection.id;

      const test = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${connId}/test`,
        headers: AUTH,
      });
      expect(test.statusCode).toBe(200);
      expect((test.json() as { test: { status: string } }).test.status).toBe('ok');
      // DTO 不含任何 Key 形态
      expect(JSON.stringify(test.json())).not.toContain(GLM_KEY);
    } finally {
      await connMock.stop();
      await app.close();
    }
  });

  it('GLM 连接测试认证失败：fake 401 → status=error（真实凭据判定，不泄漏 Key）', async () => {
    const connMock = createMockGlmServer({ modelsStatus: 401 });
    await connMock.start();
    const app = await makeApp();
    try {
      const createConn = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'glm', name: 'glm-conn', base_url: connMock.baseUrl, api_key: GLM_KEY },
      });
      const connId = (createConn.json() as { provider_connection: { id: string } }).provider_connection.id;

      const test = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${connId}/test`,
        headers: AUTH,
      });
      expect(test.statusCode).toBe(200);
      const t = test.json() as { test: { status: string; detail: string | null } };
      expect(t.test.status).toBe('error');
      expect(t.test.detail).toContain('认证失败');
      expect(JSON.stringify(test.json())).not.toContain(GLM_KEY);
    } finally {
      await connMock.stop();
      await app.close();
    }
  });

  it('GLM /models 能力探测未确认：fake 404 → indeterminate（不覆盖 DB 状态，不得把有效凭据标成 error）', async () => {
    const connMock = createMockGlmServer({ modelsStatus: 404 });
    await connMock.start();
    const app = await makeApp();
    try {
      const createConn = await app.inject({
        method: 'POST',
        url: '/api/v1/provider-connections',
        headers: AUTH,
        payload: { provider: 'glm', name: 'glm-conn', base_url: connMock.baseUrl, api_key: GLM_KEY },
      });
      const connId = (createConn.json() as { provider_connection: { id: string } }).provider_connection.id;

      const test = await app.inject({
        method: 'POST',
        url: `/api/v1/provider-connections/${connId}/test`,
        headers: AUTH,
      });
      expect(test.statusCode).toBe(200);
      const body = test.json() as { provider_connection: { status: string }; test: { status: string; indeterminate?: boolean; detail: string | null } };
      // test 响应标记 indeterminate，detail 说明非凭据判定
      expect(body.test.status).toBe('error');
      expect(body.test.indeterminate).toBe(true);
      expect(body.test.detail).toContain('不作为凭据判定');
      // **DB 状态未被覆盖为 error**（保留 untested）——不得把有效凭据标成 error
      expect(body.provider_connection.status).toBe('untested');
      expect(JSON.stringify(test.json())).not.toContain(GLM_KEY);
    } finally {
      await connMock.stop();
      await app.close();
    }
  });
});
