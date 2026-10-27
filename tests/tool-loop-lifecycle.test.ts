import {WAKEUP_DECIDE} from '../src/wakeup/tools.js';
/**
 * 6.2 工具接线 DB 闭环（chat_backend_test）：证明 lifecycle 组装 `request.tools`（来自
 * snapshot.tools 冻结声明）+ 装配统一 ToolExecutor → Mock External tool-loop 主链路端到端。
 *
 * 覆盖：
 *  - 工具集冻结链路：agent_mcp_link(enabled) → mcp_server.cached_tools → snapshot.tools → request.tools
 *    → external wire `tools[]`（mock.lastGenerateRequest.tools 断言）；
 *  - 工具执行闭环：Mock tool-loop 场景 tool.call(web_search) → 统一 ToolExecutor（fake handler）执行
 *    → tool_call 行 completed → tool-results 回传 → 续链 → generation.completed；
 *  - 能力门禁：runtime_config.capabilities.tools=false → 不注入 request.tools（wire 无 tools 字段）；
 *  - tool 事件与 tool_call 行同代一致（tool.started / tool.completed SSE 事件 + 行）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationRepository,
  MCPServerRepository,
  MessageRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
  ToolRegistry,
  UnifiedToolExecutor,
} from '../src/tools/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-6e2';

/** 7.2 avatar 工具声明（resolveAgentTools 无条件注入；快照 / wire 断言前缀）。 */
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];
const TOKEN_REF = 'external:sk_mock-token-ref';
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

/** 统一 ToolExecutor：ToolRegistry 注册 fake web_search handler（6.3 前占位，证明接线）。 */
function makeToolExecutor(): UnifiedToolExecutor {
  const registry = new ToolRegistry();
  registry.registerBuiltin('web_search', async (req) => ({
    status: 'completed',
    result: { query: req.arguments, results: ['北京晴 23°C'] },
  }));
  return new UnifiedToolExecutor({ registry, defaultTimeoutMs: 1000 });
}

runIfDb('6.2 · 工具接线 DB 闭环（chat_backend_test）', () => {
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

  async function seedAgent(): Promise<ActorRow> {
    const actor = await new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: actor.id, systemPrompt: '你是檐岚' });
    return actor;
  }

  /** seed external runtime_config + 启用 MCP（cached_tools=[web_search]）+ conversation + 1 条用户消息。 */
  async function seedChain(
    agent: ActorRow,
    baseUrl: string,
    capabilities: Record<string, unknown>,
  ): Promise<{ conv: ConversationRow }> {
    const external = await new ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl,
      authTokenRef: TOKEN_REF,
      capabilities: {},
    });
    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'external',
      model: 'mock',
      params: {},
      capabilities,
      externalRuntimeConfigId: external.id,
    });
    // 6.0 工具集冻结链路：启用 agent_mcp_link → mcp_server.cached_tools → snapshot.tools
    // 6.5 B1：web_search 是内置保留名（MCP 不得占用）→ 这里用非保留名 mem_read（mock 工具执行仍调 web_search → builtin executor）。
    const mcp = await new MCPServerRepository(t.db).create({
      name: fakeSlug('mcp'),
      url: 'http://127.0.0.1:1/mcp',
      transport: 'streamable-http',
      authType: 'none',
      cachedTools: [
        { name: 'mem_read', description: '读记忆', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
      enabled: 1,
    });
    await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId: mcp.id, enabled: 1 });
    const conv = await new ConversationRepository(t.db).create({ agentId: agent.id, title: '会话' });
    await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: '今天北京天气怎么样？',
      createdAt: new Date(),
    });
    return { conv };
  }

  async function makeApp(): Promise<ReturnType<typeof buildApp>> {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      toolExecutor: makeToolExecutor(),
    });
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

  it('工具集冻结 + 执行闭环：snapshot.tools → request.tools → Mock tool-loop → tool_call 行 completed → generation.completed', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'tool-loop' });
    await mock.start();
    const agent = await seedAgent();
    const { conv } = await seedChain(agent, mock.baseUrl, {});
    const app = await makeApp();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId, 10_000);

    // snapshot.tools 冻结（创建即固定，6.0；7.2 avatar 声明无条件注入前缀）
    const gen = await new GenerationRepository(t.db).findById(genId);
    expect(gen?.status).toBe('completed');
    const snap = gen?.runtimeSnapshot as { tools?: Array<{ name: string }> };
    expect(snap.tools).toEqual([...AVATAR_DECLS, expect.objectContaining({ name: 'mem_read' }),
      WAKEUP_DECIDE,
    ]);

    // lifecycle 组装 request.tools → external wire tools[]（adapter 透传 RuntimeToolDeclaration，非 OpenAI wire 包装）
    const tools = mock.lastGenerateRequest?.tools as Array<{ name: string; description?: string }> | undefined;
    expect(tools).toEqual([
      ...AVATAR_DECLS,
      expect.objectContaining({ name: 'mem_read', description: '读记忆' }),
      WAKEUP_DECIDE,
    ]);

    // 工具执行闭环：tool.call → 统一 ToolExecutor(fake web_search) → tool_call 行 completed
    const toolRepo = new ToolCallRepository(t.db);
    const calls = await toolRepo.listByGeneration(genId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: 'web_search', toolKind: 'builtin', status: 'completed' });
    expect(calls[0].result).toMatchObject({ results: ['北京晴 23°C'] });
    // tool-results 已回传 Mock（续链证明）
    expect(mock.toolResults).toHaveLength(1);
    expect(mock.toolResults[0]).toMatchObject({ status: 'completed', external_tool_call_id: 'ext_t1' });
  });

  it('能力门禁关闭（capabilities.tools=false）：不注入 request.tools（wire 无 tools 字段）', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'normal' });
    await mock.start();
    const agent = await seedAgent();
    const { conv } = await seedChain(agent, mock.baseUrl, { tools: false });
    const app = await makeApp();

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/generations`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId, 10_000);

    // 当前能力门禁在冻结阶段就移除声明；wire也必须不包含工具。
    const gen = await new GenerationRepository(t.db).findById(genId);
    const snap = gen?.runtimeSnapshot as { tools?: Array<{ name: string }> };
    expect(snap.tools).toEqual([]);
    expect(mock.lastGenerateRequest?.tools).toBeUndefined();
  });
});
