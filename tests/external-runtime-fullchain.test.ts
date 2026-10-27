/**
 * 7.3 Mock 全链路验收（7-7 核心证据，chat_backend_test）：证明「同一组手机端 API 下替换 external
 * 实现无需修改」。
 *
 * seed `external_runtime_config`（token 经 ExternalRuntimeSecretService 加密落库）→ runtime_config
 * （runtime_type='external' + external_runtime_config_id）→ conversation + messages → POST /generations →
 * SSE 事件序列（generation.started → message.started → text.delta* → message.completed →
 * generation.completed，与 openrouter 完全一致）→ generation / tool_call / usage 落库 → 重启可读。
 *
 * 覆盖：
 * - 正常场景：5 事件序列与 openrouter 一致；generation / usage 落库；重启后记录完整可读。
 * - tool 闭环（复用 6.2 通道）：tool.call → ToolExecutor → tool-results 回传 → Mock 继续 → tool_call 行落库。
 * - enabled=0 fail-closed：external 配置撤销后 Generation → generation.error(provider_unconfigured)，零 outbound。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { ExternalRuntimeSecretService } from '../src/external-runtime/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const EXTERNAL_TOKEN = 'external-fullchain-token-6a1e';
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

function parseSse(body: string): Array<{ event: string; data: string }> {
  const out: Array<{ event: string; data: string }> = [];
  for (const block of body.split('\n\n')) {
    const frame: { event: string; data: string } = { event: '', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = line.slice(6);
    }
    if (frame.event !== '') out.push(frame);
  }
  return out;
}

runIfDb('7.3 · Mock External 全链路验收（chat_backend_test）', () => {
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

  /** seed agent + profile + external_runtime_config（token 经 SecretService 加密落库）+ runtime_config + conv + messages。 */
  async function seedChain(
    mockBaseUrl: string,
    params: Record<string, unknown> = { temperature: 0.7 },
    messageCount = 3,
  ): Promise<{ conv: ConversationRow; agent: ActorRow }> {
    const actorRepo = new ActorRepository(t.db);
    const agent: ActorRow = await actorRepo.create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '你是檐岚，一个友好的 AI 助手。' });

    // 7.3：external auth token 经 ExternalRuntimeSecretService 加密（BYTEA）落库，auth_token_ref=external:sk_<id>
    const externalSvc = new ExternalRuntimeSecretService(
      new ExternalRuntimeConfigRepository(t.db),
      new InMemorySecretStore(KEY_B64),
    );
    const ext = await externalSvc.create({
      name: 'mock-external',
      baseUrl: mockBaseUrl,
      authToken: EXTERNAL_TOKEN,
    });

    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'external',
      model: 'xiaoke-v1',
      params,
      capabilities: {},
      externalRuntimeConfigId: ext.id,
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
    return { conv, agent };
  }

  async function makeApp() {
    return buildApp({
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

  it('全链路正常：5 事件序列与 openrouter 一致；generation/usage 落库；重启可读', async () => {
    mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl);
    const app = await makeApp();
    let genId = '';
    try {
      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);

      // SSE 完整事件序列（replay 已落库事件；两 delta 5ms 落入 DeltaCoalescer 100ms 窗口合并为单 delta）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(streamRes.statusCode).toBe(200);
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      // 与 openrouter / glm 完全一致（7-7：同一组手机端 API 下替换 external 实现无需修改）
      expect(events).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);

      // generation 终态快照：runtime_type='external' + auth_token_ref（Secret 只存 ref）
      const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = snap.json();
      expect(body.generation.status).toBe('completed');
      expect(body.generation.runtime_snapshot.runtime_type).toBe('external');
      expect(body.generation.runtime_snapshot.auth_token_ref).toMatch(/^external:sk_/);
      expect(body.generation.runtime_snapshot.base_url).toBe(mock!.baseUrl);
      expect(body.generation.output_messages).toHaveLength(1);
      expect(body.generation.output_messages[0].content).toBe('你好！我是檐岚。');
      expect(body.generation.usage.accuracy).toBe('official');
      expect(body.generation.usage.input_tokens).toBe(120);
      expect(body.generation.error).toBeNull();
      expect(JSON.stringify(body)).not.toContain(EXTERNAL_TOKEN);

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
      expect(outputs[0].contentSnapshot).toBe('你好！我是檐岚。');

      const usageRow = await new GenerationUsageRepository(t.db).getByGeneration(genId);
      expect(usageRow).toBeDefined();
      expect(usageRow!.inputTokens).toBe(120);
      expect(usageRow!.outputTokens).toBe(80);
      expect(usageRow!.totalTokens).toBe(200);
      expect(usageRow!.accuracy).toBe('official');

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

    // 重启可读：重建 app（同 DB + 同 SecretStore key），generation 记录完整
    const app2 = await makeApp();
    try {
      const replay = await app2.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      expect(replay.statusCode).toBe(200);
      expect(replay.json().generation.status).toBe('completed');
      expect(replay.json().generation.output_messages[0].content).toBe('你好！我是檐岚。');
      expect(replay.json().generation.usage.input_tokens).toBe(120);
      const stream2 = await app2.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events2 = parseSse(stream2.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events2).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
    } finally {
      await app2.close();
    }
  });

  it('tool 闭环全链路：tool.call → ToolExecutor → tool-results 回传 → Mock 继续；tool_call 行落库', async () => {
    mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'tool-loop' });
    await mock.start();
    // 注入 mock_scenario=tool-loop 使 Mock 发 tool.call（web_search，无 enabled 搜索配置 → search_error fail 回灌，
    // 不终结 Generation——6-5 语义；工具执行仍经统一 ToolExecutor）
    const { conv } = await seedChain(mock.baseUrl, { mock_scenario: 'tool-loop' }, 1);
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
      expect(snap.json().generation.status).toBe('completed');

      // SSE 含 tool.started / tool.completed（tool 闭环经统一通道）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toContain('tool.started');
      expect(events).toContain('tool.completed');
      expect(events[events.length - 1]).toBe('generation.completed');
      expect(JSON.stringify(streamRes.body)).not.toContain(EXTERNAL_TOKEN);

      // Mock 收到 tool-results 回传（6-2 闭环）
      expect(mock!.toolResults).toHaveLength(1);
      expect(mock!.toolResults[0]!.status).toBe('failed');

      // tool_call 行落库：与 generation 绑定
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.toolName).toBe('web_search');
      expect(calls[0]!.generationId).toBe(genId);
    } finally {
      await app.close();
    }
  });

  it('enabled=0 fail-closed：external 配置撤销后 Generation → generation.error(provider_unconfigured)，零 outbound', async () => {
    mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const { conv } = await seedChain(mock.baseUrl);
    // 撤销 external 配置（enabled=0；快照仍冻结 auth_token_ref，执行时 fail-closed）
    const extRepo = new ExternalRuntimeConfigRepository(t.db);
    const extRow = await extRepo.listAll();
    await new ExternalRuntimeSecretService(extRepo, new InMemorySecretStore(KEY_B64)).update(extRow[0]!.id, {
      enabled: false,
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
      expect(JSON.stringify(streamRes.body)).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });
});
