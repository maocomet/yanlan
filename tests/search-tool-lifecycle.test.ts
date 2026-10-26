import {WAKEUP_DECIDE} from '../src/wakeup/tools.js';
/**
 * 6.3 web_search 全链路 DB 闭环（chat_backend_test，fake Tavily 端点）：
 * search_provider_config（enabled）→ resolveAgentTools 注入 web_search 声明 → snapshot.tools →
 * request.tools → Mock External tool-loop → 统一 ToolExecutor 解析 web_search → 真实 6.3 handler
 * → SearchProviderSecretService 解析 key_ref → TavilySearchProvider(fake fetch) → 结构化结果 →
 * tool_call 行 completed → 最终回复落库。
 *
 * 这是"真实门禁"前的 fake 全链路验证（顺序书 6.3）：证明 web_search 从声明到执行闭环正确，
 * Secret 全程 secret_ref、密文解密、Bearer 头不泄漏。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationRepository,
  MessageRepository,
  RuntimeConfigRepository,
  SearchProviderConfigRepository,
  ToolCallRepository,
  type ActorRow,
} from '../src/repository/index.js';
import { createSecretStore, type SecretStore } from '../src/secret/index.js';
import { SearchProviderSecretService } from '../src/search/index.js';
import { buildApp } from '../src/server/app.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
} from '../src/tools/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-63';

/** 7.2 avatar 工具声明（resolveAgentTools 无条件注入；快照 / wire 断言前缀）。 */
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];
const TOKEN_REF = 'external:sk_mock-token-ref';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const FAKE_TVLY_KEY = 'tvly-fake-fullchain-key';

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

runIfDb('6.3 · web_search 全链路（chat_backend_test，fake Tavily）', () => {
  let t: TestDb;
  let mock: MockExternalRuntimeServer | undefined;
  let secretStore: SecretStore;
  /** 记录 Tavily fake fetch 请求（断言 Bearer 头 / 请求体 / 不泄漏）。 */
  let searchRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }>;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
  });
  beforeEach(async () => {
    await t.truncateAll();
    searchRequests = [];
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

  async function seedAgent(): Promise<ActorRow> {
    const actor = await new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: actor.id, systemPrompt: '你是檐岚' });
    return actor;
  }

  async function makeApp() {
    await secretStore.set(TOKEN_REF, TOKEN);
    // 6.3：注入 fake Tavily fetch（记录请求 + 返回结构化结果）
    const searchProviderFetch: typeof fetch = async (input, init) => {
      searchRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(
        JSON.stringify({
          query: '北京今天天气',
          results: [{ title: '北京天气', url: 'https://weather.example.com', content: '北京今天晴，23°C。' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      searchProviderFetch,
    });
  }

  async function waitGenerationTerminal(genId: string, timeoutMs = 10_000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it('全链路：enabled 搜索配置 → web_search 声明 → 执行 → 结构化结果落 tool_call → generation.completed', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'tool-loop' });
    await mock.start();
    const agent = await seedAgent();

    // 6.3：创建 enabled 搜索配置（fake Key 经 SecretStore 加密落库）
    const searchService = new SearchProviderSecretService(new SearchProviderConfigRepository(t.db), secretStore);
    await searchService.create({ provider: 'tavily', name: 'Tavily', apiKey: FAKE_TVLY_KEY, enabled: true });

    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl: mock.baseUrl,
      authTokenRef: TOKEN_REF,
      capabilities: {},
    });
    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'external',
      model: 'mock',
      params: {},
      capabilities: {},
      externalRuntimeConfigId: external.id,
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: agent.id, title: '会话' });
    await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: '今天北京天气怎么样？',
      createdAt: new Date(),
    });

    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    // 快照冻结 avatar 声明（7.2 无条件注入）+ web_search 声明（默认开：存在 enabled 配置即注入）
    const gen = await new GenerationRepository(t.db).findById(genId);
    expect(gen?.status).toBe('completed');
    const snap = gen?.runtimeSnapshot as { tools?: Array<{ name: string }> };
    expect(snap.tools).toEqual([
      ...AVATAR_DECLS,
      expect.objectContaining({ name: 'web_search' }),
      WAKEUP_DECIDE,
    ]);

    // request.tools → external wire tools
    const tools = mock.lastGenerateRequest?.tools as Array<{ name: string }> | undefined;
    expect(tools).toEqual([
      ...AVATAR_DECLS,
      expect.objectContaining({ name: 'web_search' }),
      WAKEUP_DECIDE,
    ]);

    // 工具执行：统一 ToolExecutor 解析 web_search → 6.3 handler → fake Tavily（Bearer 头不泄漏明文 Key 之外的形态）
    const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: 'web_search', toolKind: 'builtin', status: 'completed' });
    expect(calls[0].result).toMatchObject({
      query: '北京今天天气',
      results: [{ url: 'https://weather.example.com', title: '北京天气', snippet: expect.stringContaining('晴') }],
    });

    // fake Tavily 收到搜索请求：Bearer 头 = 解密后的 fake Key（Secret 经 SecretStore 密文解密，不经明文传递）
    expect(searchRequests).toHaveLength(1);
    expect(searchRequests[0].url).toBe('https://api.tavily.com/search');
    expect(searchRequests[0].headers['Authorization']).toBe(`Bearer ${FAKE_TVLY_KEY}`);
    expect(searchRequests[0].body).toEqual({ query: '北京今天天气', max_results: 5 });
    // 仓库 / 审计 / 事件 无明文 Key
    expect(JSON.stringify(calls)).not.toContain(FAKE_TVLY_KEY);
    expect(JSON.stringify(snap)).not.toContain(FAKE_TVLY_KEY);
  });

  it('搜索配置 enabled=0 → web_search 不进工具集、无工具执行（fail-closed）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const agent = await seedAgent();
    const searchService = new SearchProviderSecretService(new SearchProviderConfigRepository(t.db), secretStore);
    const cfg = await searchService.create({ provider: 'tavily', name: 'Tavily', apiKey: FAKE_TVLY_KEY, enabled: true });
    await searchService.update(cfg.id, { enabled: false });

    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'), baseUrl: mock.baseUrl, authTokenRef: TOKEN_REF, capabilities: {},
    });
    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id, runtimeType: 'external', model: 'mock', params: {}, capabilities: {},
      externalRuntimeConfigId: external.id,
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: agent.id, title: '会话' });
    await new MessageRepository(t.db).create({
      conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: '你好', createdAt: new Date(),
    });

    const app = await makeApp();
    const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    const gen = await new GenerationRepository(t.db).findById(genId);
    const snap = gen?.runtimeSnapshot as { tools?: Array<{ name: string }> };
    // enabled=0 → 无 web_search 声明；avatar 声明仍无条件注入（7.2 §16 §12 ⑤）
    expect(snap.tools).toEqual([...AVATAR_DECLS,WAKEUP_DECIDE]);
    expect(mock.lastGenerateRequest?.tools).toEqual([...AVATAR_DECLS,WAKEUP_DECIDE]);
    expect(searchRequests).toHaveLength(0);
  });
});
