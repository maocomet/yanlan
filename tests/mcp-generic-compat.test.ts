import {WAKEUP_DECIDE} from '../src/wakeup/tools.js';
/**
 * 6.6 · MCP 通用兼容验证（顺序书 §5 阶段 6.6，chat_backend_test，fake MCP Server，本地 HTTP）。
 *
 * 目标：证明**任意名称 / URL 的 MCP Server**（fake / 测试桩，不绑定任何具体业务 MCP）可完成
 * 「注册（6.4 API）→ auth 经 SecretStore 解析（fail-closed）→ tools/list 发现并缓存进 cached_tools
 * → MCP 工具进 ToolRegistry（tool_kind='mcp' + mcp_server_id）→ tools/call 执行返回 NormalizedToolResult
 * → 结果回灌模型（6.2 工具循环）→ mcp_error 正确处理（断开 / 超时 / 未初始化 → 回灌模型，
 * 不终结 Generation）→ 最终回复落库」完整闭环。
 *
 * 覆盖：
 * A. 通用兼容矩阵全链路（任意名称/URL + bearer auth 经 SecretStore → 发现 → 执行 → 回灌 → 落库）；
 *    **本地 Message 完整性**（工具结果不参与消息落库：会话只有 user + 最终 assistant 回复，无 tool 角色）。
 * B1. mcp_error=断开：server 发现后下线 → tools/call 连接失败 → mcp_error 回灌 → generation.completed + Message 零丢失。
 * B2. mcp_error=超时：tools/call 挂起 → 客户端超时 → mcp_error 回灌 → generation.completed + Message 零丢失。
 * B3. mcp_error=未初始化：tools/call 一律 404（会话永久失效，re-init 后仍 404）→ mcp_error 回灌 → completed + Message 零丢失。
 * C. 不绑定具体业务断言：src/mcp/、src/tools/ 与 6.6 测试桩零具体业务标识（grep 证据）。
 *
 * 边界（6.6）：零 schema/migration（复用 mcp_server.cached_tools / tool_call / agent_mcp_link 既有列）；
 * 无真实 Secret / 外部网络（token 为测试占位）；不绑定任何具体业务 MCP。
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationRepository,
  MCPServerRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import type { RuntimeToolDeclaration } from '../src/runtime/types.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  SET_MY_AVATAR_DECLARATION,
} from '../src/tools/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const OPENROUTER_KEY = 'sk-or-fake-key-generic-compat';

/** 7.2 avatar 工具声明（resolveAgentTools 无条件注入；快照断言前缀）。 */
const fixtureEndpoint = { normalize(_provider: string, url: string | null | undefined): string { if (!url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/api\/v1|\/api\/paas\/v4)?$/.test(url)) throw new Error('fixture endpoint rejected'); return url; } };
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];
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

runIfDb('6.6 · MCP 通用兼容验证（fake MCP Server，本地 HTTP，不绑定业务）', () => {
  let t: TestDb;
  let orMock: MockOpenRouterServer | undefined;
  let mcpMock: MockMcpServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    if (orMock !== undefined) {
      await orMock.stop();
      orMock = undefined;
    }
    if (mcpMock !== undefined) {
      await mcpMock.stop();
      mcpMock = undefined;
    }
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

  /** fake MCP：只暴露一个通用名称工具 generic_query（不绑定任何具体业务）。 */
  async function startMcpMock(opts: Parameters<typeof createMockMcpServer>[0] = {}): Promise<MockMcpServer> {
    mcpMock = createMockMcpServer({
      toolsPages: [{ tools: [{ name: 'generic_query', description: '通用查询工具', inputSchema: { type: 'object' } }] }],
      ...opts,
    });
    await mcpMock.start();
    return mcpMock;
  }

  async function seedAgent(): Promise<ActorRow> {
    const actor = await new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: actor.id, systemPrompt: '你是檐岚，请尽量调用工具。' });
    return actor;
  }

  async function seedOpenRouter(agent: ActorRow, baseUrl: string): Promise<void> {
    const secretStore = new InMemorySecretStore(KEY_B64);
    const svc = new ProviderConnectionSecretService(new ProviderConnectionRepository(t.db), secretStore, { endpointPolicy: fixtureEndpoint });
    const conn = await svc.create({ provider: 'openrouter', name: fakeSlug('or'), baseUrl, apiKey: OPENROUTER_KEY });
    await new RuntimeConfigRepository(t.db).create({
      agentId: agent.id,
      runtimeType: 'openrouter',
      model: 'fake-model',
      params: {},
      capabilities: {},
      providerConnectionId: conn.id,
    });
  }

  /** 直接以 auth_type='none' 创建 MCP server（B 场景专注 mcp_error；A 场景走 6.4 API 注册）。 */
  async function createMcpServer(mcpBaseUrl: string): Promise<string> {
    const server = await new MCPServerRepository(t.db).create({
      name: fakeSlug('mcp'),
      url: mcpBaseUrl,
      transport: 'streamable-http',
      authType: 'none',
      enabled: 1,
    });
    return server.id;
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    const conv = await new ConversationRepository(t.db).create({ agentId, title: '会话' });
    await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: '请查询一次。',
      createdAt: new Date(),
    });
    return conv;
  }

  function makeApp(opts: { mcpServerTestTimeoutMs?: number } = {}): ReturnType<typeof buildApp> {
    return buildApp({
      config: testConfig(),
      providerEndpointPolicy: fixtureEndpoint,
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore: new InMemorySecretStore(KEY_B64),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      mcpServerTestTimeoutMs: opts.mcpServerTestTimeoutMs,
    });
  }

  async function waitGenerationTerminal(genId: string, timeoutMs = 10_000): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * 本地 Message 完整性回归（任务书 6.6 #4）：
   * MCP 工具成功 / 失败 / 断开时本地聊天 Message 零丢失——会话中只有 user（触发）+ 最终 assistant 回复，
   * **工具结果不参与消息落库**（无 tool 角色消息；工具事实只在 tool_call 行，5.4/5.8 已保证，此处断言证明）。
   */
  async function assertMessageIntegrity(convId: string): Promise<void> {
    const page = await new MessageRepository(t.db).listByConversation(convId, { limit: 100 });
    const roles = page.items.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant']);
    expect(page.items.filter((m) => m.role === 'tool')).toHaveLength(0);
    expect(page.items.filter((m) => m.role === 'assistant')).toHaveLength(1);
  }

  it('A. 通用兼容矩阵全链路：任意名称/URL + bearer auth 经 SecretStore → 发现缓存 → ToolRegistry(mcp) → tools/call → 回灌 → 最终回复落库', async () => {
    const PLACEHOLDER = 'tok-6e6-generic-placeholder';
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'generic_query', finalContent: '已按通用工具查询完成。' } });
    await orMock.start();
    await startMcpMock({ expectAuth: `Bearer ${PLACEHOLDER}` });

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const conv = await seedConversation(agent.id);

    const app = makeApp();
    try {
      // 1) 注册（6.4 API）：任意名称 / URL + bearer auth（占位 token，仅测试）
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp-servers',
        headers: AUTH,
        payload: {
          name: `generic-${fakeSlug('mcp')}`,
          url: mcpMock!.baseUrl,
          auth_type: 'bearer',
          auth_token: PLACEHOLDER,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const mcpServerId = (createRes.json() as { mcp_server: { id: string } }).mcp_server.id;
      // DTO 无明文 token
      expect(JSON.stringify(createRes.json())).not.toContain(PLACEHOLDER);
      // repo 行只存 auth_token_ref（密文不泄漏）
      const row = await new MCPServerRepository(t.db).findById(mcpServerId);
      expect(row?.authTokenRef).toBe(`mcp:sk_${mcpServerId}`);
      expect(row?.authTokenCiphertext?.toString('utf8')).not.toContain(PLACEHOLDER);

      // 2) Agent 绑定
      await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });

      // 3) 发现（6.5）：tools/list → cached_tools 缓存 + ToolRegistry（tool_kind='mcp' + mcp_server_id）
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh).toMatchObject({ status: 'connected', tool_count: 1 });
      // auth 经 SecretStore 解析：initialize / tools/list 均携带 Bearer 头（token 只进请求头）
      const authReqs = mcpMock!.requests.filter((r) => r.headers.authorization === `Bearer ${PLACEHOLDER}`);
      expect(authReqs.length).toBeGreaterThanOrEqual(2);

      // 4) 生成：snapshot.tools 冻结 MCP 声明（含内部元数据 tool_kind/mcp_server_id）
      const create = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed');
      const snap = gen?.runtimeSnapshot as { tools?: RuntimeToolDeclaration[] };
      expect(snap.tools).toEqual([
        ...AVATAR_DECLS,
        expect.objectContaining({ name: 'generic_query', tool_kind: 'mcp', mcp_server_id: mcpServerId }),
        WAKEUP_DECIDE,
      ]);

      // 5) 执行：tools/call → NormalizedToolResult → tool_call 行 tool_kind='mcp'+mcp_server_id completed
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'generic_query', toolKind: 'mcp', mcpServerId, status: 'completed' });
      expect(calls[0].result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      // tools/call 同样携带 Bearer 头
      const callReq = mcpMock!.requests.find((r) => (r.body as { method?: string }).method === 'tools/call');
      expect(callReq?.headers.authorization).toBe(`Bearer ${PLACEHOLDER}`);

      // 6) SSE tool.started 携带 tool_kind/mcp_server_id（6.5 元数据传播）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(streamRes.statusCode).toBe(200);
      const frames = parseSse(streamRes.body).filter((f) => f.event !== 'ping');
      const toolStarted = frames.find((f) => f.event === 'tool.started');
      expect(JSON.parse(toolStarted!.data)).toMatchObject({
        tool_name: 'generic_query',
        tool_kind: 'mcp',
        mcp_server_id: mcpServerId,
      });

      // 7) 本地 Message 完整性：user + 最终 assistant 回复；工具结果不参与消息落库（无 tool 角色）
      await assertMessageIntegrity(conv.id);

      // 8) Secret 边界：事件 / 快照均无明文 token
      const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
      expect(JSON.stringify(events)).not.toContain(PLACEHOLDER);
      expect(JSON.stringify(snap)).not.toContain(PLACEHOLDER);
    } finally {
      await app.close();
    }
  });

  it('B1. mcp_error=断开：server 发现后下线 → tools/call 连接失败 → mcp_error 回灌 → completed + Message 零丢失', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'generic_query', finalContent: '工具不可用，我直接回答。' } });
    await orMock.start();
    await startMcpMock();

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const conv = await seedConversation(agent.id);

    const app = makeApp();
    try {
      const mcpServerId = await createMcpServer(mcpMock!.baseUrl);
      await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
      // 发现并缓存（server 在线）
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh.status).toBe('connected');

      // 断开：server 下线（连接拒绝）
      await mcpMock!.stop();
      mcpMock = undefined;

      // 生成：snapshot.tools 冻结（server 仍 enabled + cached_tools 在 DB），执行时连接失败 → mcp_error 回灌
      const create = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed'); // mcp_error 不终结 Generation（6-5）
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'generic_query', toolKind: 'mcp', errorCode: 'mcp_error', status: 'failed' });

      await assertMessageIntegrity(conv.id);
    } finally {
      await app.close();
    }
  });

  it('B2. mcp_error=超时：tools/call 挂起 → 客户端超时 → mcp_error 回灌 → completed + Message 零丢失', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'generic_query', finalContent: '工具超时，我直接回答。' } });
    await orMock.start();
    await startMcpMock({ callFault: 'timeout' }); // tools/call 不响应（tools/list / initialize 正常）

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const conv = await seedConversation(agent.id);

    const app = makeApp({ mcpServerTestTimeoutMs: 400 });
    try {
      const mcpServerId = await createMcpServer(mcpMock!.baseUrl);
      await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh.status).toBe('connected');

      const create = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed'); // 超时 → mcp_error 回灌，不终结 Generation
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'generic_query', toolKind: 'mcp', errorCode: 'mcp_error', status: 'failed' });

      await assertMessageIntegrity(conv.id);
    } finally {
      await app.close();
    }
  });

  it('B3. mcp_error=未初始化：tools/call 一律 404（会话永久失效，re-init 后仍 404）→ mcp_error 回灌 → completed + Message 零丢失', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'generic_query', finalContent: '服务未就绪，我直接回答。' } });
    await orMock.start();
    await startMcpMock({ callAlways404: true }); // tools/call 一律 404（initialize 仍成功）

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const conv = await seedConversation(agent.id);

    const app = makeApp();
    try {
      const mcpServerId = await createMcpServer(mcpMock!.baseUrl);
      await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh.status).toBe('connected');

      const create = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed'); // 未初始化 → mcp_error 回灌，不终结 Generation
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'generic_query', toolKind: 'mcp', errorCode: 'mcp_error', status: 'failed' });

      // 会话失效不无限重试：tools/call 恰好 2 次（首次 + re-initialize 后重试一次）
      const callCount = mcpMock!.requests.filter((r) => (r.body as { method?: string }).method === 'tools/call').length;
      expect(callCount).toBe(2);

      await assertMessageIntegrity(conv.id);
    } finally {
      await app.close();
    }
  });
});

/**
 * 不绑定具体业务断言（静态扫描，无 DB）——本地非 DB 环境也执行：
 * 任务书 6.6 #2：grep 断言 `src/mcp/`、`src/tools/` 与 6.6 新增/修改测试文件零具体业务标识。
 */
describe('6.6 · 不绑定具体业务断言（静态扫描，无 DB）', () => {
  it('C. src/mcp/、src/tools/ 与 6.6 测试桩零具体业务标识（grep 证据）', () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const files: string[] = [];
    for (const dir of [path.resolve(here, '../src/mcp'), path.resolve(here, '../src/tools')]) {
      for (const f of readdirSync(dir)) {
        if (f.endsWith('.ts')) files.push(path.join(dir, f));
      }
    }
    files.push(path.resolve(here, 'helpers/mcp-mock.ts'));
    // 空格容忍正则：即使源码以任何空白分隔也不漏检；本测试文件自身不含上述字面词。
    const BIZ_RE = /(f\s*u\s*x\s*i\s*a|馥\s*夏|茗\s*坞|m\s*i\s*n\s*g\s*w\s*u|g\s*i\s*t\s*h\s*u\s*b|n\s*o\s*t\s*i\s*o\s*n)/i;
    const hits: string[] = [];
    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (BIZ_RE.test(lines[i])) hits.push(`${path.relative(here, f)}:${i + 1}: ${lines[i].trim()}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
