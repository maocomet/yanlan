import {WAKEUP_DECIDE} from '../src/wakeup/tools.js';
/**
 * 6.5 MCP 工具 DB 全链路（chat_backend_test，fake OpenRouter + fake MCP 端点）：
 *
 * A. 完整链路：`POST /mcp-servers/:id/tools/refresh`（发现 tools/list → cached_tools + Registry 注册）
 *    → snapshot.tools 冻结 MCP 声明（含 tool_kind/mcp_server_id 元数据）→ OpenRouter 工具循环
 *    （runToolRound 从冻结 req.tools 解析归属）→ 统一 ToolExecutor → MCP handler tools/call
 *    → `tool_call` 行 `tool_kind='mcp'` + `mcp_server_id` + completed → 结果回灌 → generation.completed；
 *    SSE tool.started 事件携带 tool_kind/mcp_server_id。
 * B. restart / hydration（点 8）：app1 发现写 cached_tools → 关闭 → app2 启动水合（无真实出站）
 *    → 经水合恢复的 MCP handler 仍可执行（服务重启后工具可用）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GenerationLifecycleService,
  GenerationLifecycleSink,
  GenerationRetryService,
  GenerationRunRegistry,
} from '../src/chat/index.js';
import type { AppConfig } from '../src/config/types.js';
import { TransactionManager } from '../src/db/db.js';
import type { ToolStartedPayload } from '../src/events/types.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MCPServerRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import type { ChatRuntime, RuntimeStreamDeps } from '../src/runtime/interface.js';
import { RuntimeRegistry } from '../src/runtime/index.js';
import type { NormalizedGenerateRequest, RuntimeToolDeclaration } from '../src/runtime/types.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import { buildApp, getHydrateMcpTools } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import {
  LIST_AVATAR_GALLERY_DECLARATION,
  resolveAgentTools,
  SET_MY_AVATAR_DECLARATION,
} from '../src/tools/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';

const fixtureEndpoint = { normalize(_provider: string, url: string | null | undefined): string { if (!url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/api\/v1|\/api\/paas\/v4)?$/.test(url)) throw new Error('fixture endpoint rejected'); return url; } };

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const OPENROUTER_KEY = 'sk-or-fake-key-abcdef123456';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

/** 7.2 avatar 工具声明（resolveAgentTools 无条件注入；快照断言前缀）。 */
const AVATAR_DECLS = [LIST_AVATAR_GALLERY_DECLARATION, SET_MY_AVATAR_DECLARATION];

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

/**
 * B2 测试运行时：模拟"冻结 snapshot 引用的 MCP server 已被硬删除"的工具调用——
 * 发出带旧 mcp_server_id 的 tool.started + failed/mcp_error 的 tool.completed，驱动 FK guard / mcp_error 路径。
 */
class McpErrRuntime implements ChatRuntime {
  readonly runtimeType = 'capture';
  constructor(private readonly staleServerId: string) {}

  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps) {
    const g = req.generationId;
    const mid = `msg-${ulid()}`;
    await deps.sink('generation.started', {
      generation_id: g,
      agent_id: req.agentId,
      conversation_id: req.conversationId,
      runtime_type: 'capture',
      model: req.model,
      started_at: new Date().toISOString(),
    });
    await deps.sink('message.started', { generation_id: g, message_id: mid, seq_in_generation: 1 });
    const tcId = `tc-${ulid()}`;
    await deps.sink('tool.started', {
      generation_id: g,
      tool_call_id: tcId,
      tool_name: 'mem_read',
      arguments: {},
      tool_kind: 'mcp',
      mcp_server_id: this.staleServerId,
    });
    await deps.sink('tool.completed', {
      generation_id: g,
      tool_call_id: tcId,
      tool_name: 'mem_read',
      status: 'failed',
      error: { code: 'mcp_error', message: 'MCP tool 不可用（server 已删除）' },
    });
    await deps.sink('message.completed', {
      generation_id: g,
      message_id: mid,
      role: 'assistant',
      content: '工具不可用，收尾。',
      seq: 1,
    });
    await deps.sink('generation.completed', {
      generation_id: g,
      status: 'completed',
      message_ids: [mid],
      usage: null,
      finished_at: new Date().toISOString(),
    });
    return { status: 'completed', messageIds: [mid], usage: null, error: null } as const;
  }
  generate(): Promise<never> {
    throw new Error('not used in this test');
  }
  abort(): Promise<'completed'> {
    return Promise.resolve('completed');
  }
  status(): Promise<{ status: 'ok'; service: string }> {
    return Promise.resolve({ status: 'ok', service: 'capture' });
  }
  usage(): Promise<{ accuracy: 'unavailable' }> {
    return Promise.resolve({ accuracy: 'unavailable' });
  }
}

runIfDb('6.5 · MCP 工具 DB 全链路（chat_backend_test）', () => {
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

  /** fake MCP：只暴露 mem_read（与模型工具调用匹配）。 */
  async function startMcpMock(): Promise<MockMcpServer> {
    mcpMock = createMockMcpServer({
      toolsPages: [{ tools: [{ name: 'mem_read', description: '读取长期记忆', inputSchema: { type: 'object' } }] }],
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
      content: '请读取记忆。',
      createdAt: new Date(),
    });
    return conv;
  }

  function makeApp() {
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

  it('A. 完整链路：刷新发现 → 声明冻结（含元数据）→ OpenRouter 工具循环 → MCP tools/call → tool_call 行 mcp 归属 → completed', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'mem_read', finalContent: '已读取记忆。' } });
    await orMock.start();
    const mcp = await startMcpMock();

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const mcpServerId = await createMcpServer(mcp.baseUrl);
    await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
    const conv = await seedConversation(agent.id);

    const app = makeApp();
    try {
      // 6.5 发现：tools/list → cached_tools + Registry 注册（经 app 内 McpClientService → 本地 fake MCP）
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      const refreshBody = refresh.json() as { refresh: { status: string; tool_count: number } };
      expect(refreshBody.refresh.status).toBe('connected');
      expect(refreshBody.refresh.tool_count).toBe(1);

      const create = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      // snapshot.tools 冻结 MCP 声明（含内部元数据 tool_kind/mcp_server_id）
      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed');
      const snap = gen?.runtimeSnapshot as { tools?: RuntimeToolDeclaration[] };
      expect(snap.tools).toEqual([
        ...AVATAR_DECLS,
        expect.objectContaining({ name: 'mem_read', tool_kind: 'mcp', mcp_server_id: mcpServerId }),
        WAKEUP_DECIDE,
      ]);

      // tool_call 行：tool_kind='mcp' + mcp_server_id 正确（缺口 A 修复验证）
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'mem_read', toolKind: 'mcp', mcpServerId, status: 'completed' });
      // 结果来自 fake MCP tools/call（经统一 ToolExecutor → MCP handler）
      expect(calls[0].result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });

      // SSE tool.started 事件携带 tool_kind/mcp_server_id（6.5 元数据传播）
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(streamRes.statusCode).toBe(200);
      const frames = parseSse(streamRes.body).filter((f) => f.event !== 'ping');
      const toolStarted = frames.find((f) => f.event === 'tool.started');
      expect(JSON.parse(toolStarted!.data)).toMatchObject({
        tool_name: 'mem_read',
        tool_kind: 'mcp',
        mcp_server_id: mcpServerId,
      });
      // 业务事件序列（过滤 text.delta 合并）：纯工具轮（无 preToolContent）→ generation.started →
      // tool.started → tool.completed → message.started → message.completed → generation.completed
      expect(frames.filter((f) => f.event !== 'text.delta').map((f) => f.event)).toEqual([
        'generation.started',
        'tool.started',
        'tool.completed',
        'message.started',
        'message.completed',
        'generation.completed',
      ]);

      // generation_event 落库 payload 同样携带元数据（SSE 重放可追溯）
      const eventRepo = new GenerationEventRepository(t.db);
      const startedEvents = await eventRepo.listByGeneration(genId);
      const startedPayload = startedEvents.find((e) => e.eventType === 'tool.started')?.payload as { tool_kind?: string; mcp_server_id?: string };
      expect(startedPayload).toMatchObject({ tool_kind: 'mcp', mcp_server_id: mcpServerId });
    } finally {
      await app.close();
    }
  });

  it('A2. 正式 repository/service 快照：同 Agent enabled echo 冻结；错误 Agent、disabled link/server 与未提交状态 fail-closed', async () => {
    const echoDecl = {
      name: 'yanlan_test_echo',
      description: 'read-only echo',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { const: 'MCP_PROBE' } },
      },
      read_only_hint: true,
    };
    const agent = await seedAgent();
    const otherAgent = await seedAgent();
    await seedOpenRouter(agent, 'http://127.0.0.1:9');
    await seedOpenRouter(otherAgent, 'http://127.0.0.1:9');
    const serverRepo = new MCPServerRepository(t.db);
    const linkRepo = new AgentMCPLinkRepository(t.db);

    const makeCachedServer = (enabled: 0 | 1) => serverRepo.create({
      name: fakeSlug('echo'),
      url: 'http://127.0.0.1:9',
      transport: 'streamable-http',
      authType: 'none',
      status: 'connected',
      enabled,
      cachedTools: { tools: [echoDecl], fetched_at: new Date().toISOString(), version: '2025-06-18' },
    });
    const resolver = (agentId: string) => resolveAgentTools(agentId, {
      mcpLinkRepo: linkRepo,
      mcpServerRepo: serverRepo,
    });

    const enabledServer = await makeCachedServer(1);
    await linkRepo.create({ agentId: agent.id, mcpServerId: enabledServer.id, enabled: 1 });
    expect(await resolver(agent.id)).toEqual([
      ...AVATAR_DECLS,
      expect.objectContaining({
        ...echoDecl,
        tool_kind: 'mcp',
        mcp_server_id: enabledServer.id,
      }),
    ]);
    const conv = await seedConversation(agent.id);
    const snapshotApp = buildApp({
      providerEndpointPolicy: fixtureEndpoint,
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore: new InMemorySecretStore(KEY_B64),
      generationExecutor: async () => undefined,
    });
    try {
      const created = await snapshotApp.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(created.statusCode).toBe(202);
      const snapshot = (created.json() as { generation: { runtime_snapshot: { tools?: RuntimeToolDeclaration[] } } })
        .generation.runtime_snapshot;
      expect(snapshot.tools).toEqual([
        ...AVATAR_DECLS,
        expect.objectContaining({ name: 'yanlan_test_echo', tool_kind: 'mcp', mcp_server_id: enabledServer.id }),
        WAKEUP_DECIDE,
      ]);
    } finally {
      await snapshotApp.close();
    }
    expect(await resolver(otherAgent.id)).toEqual(AVATAR_DECLS); // 错误 Agent 不继承 link

    await linkRepo.setEnabled(agent.id, enabledServer.id, 0);
    expect(await resolver(agent.id)).toEqual(AVATAR_DECLS);
    await linkRepo.setEnabled(agent.id, enabledServer.id, 1);
    await serverRepo.update(enabledServer.id, { enabled: 0 });
    expect(await resolver(agent.id)).toEqual(AVATAR_DECLS);

    // 未提交 server/link 只存在于事务连接；生产 resolver 使用普通 repository 连接，不得看见半成品。
    let markStaged!: () => void;
    let release!: () => void;
    const stagedReady = new Promise<void>((resolve) => { markStaged = resolve; });
    const holdTransaction = new Promise<void>((resolve) => { release = resolve; });
    const txWork = t.db.transaction(async (tx) => {
      const txServer = await new MCPServerRepository(tx).create({
        name: fakeSlug('uncommitted-echo'),
        url: 'http://127.0.0.1:9',
        transport: 'streamable-http',
        authType: 'none',
        status: 'connected',
        enabled: 1,
        cachedTools: { tools: [echoDecl] },
      });
      await new AgentMCPLinkRepository(tx).create({ agentId: agent.id, mcpServerId: txServer.id, enabled: 1 });
      markStaged();
      await holdTransaction;
    });
    await stagedReady;
    expect(await resolver(agent.id)).toEqual(AVATAR_DECLS);
    release();
    await txWork;
  });

  it('B. restart/hydration（点 8）：app1 发现写缓存 → 关闭 → app2 水合（无真实出站）→ MCP 工具仍可执行', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'mem_read', finalContent: '重启后恢复。' } });
    await orMock.start();
    const mcp = await startMcpMock();

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const mcpServerId = await createMcpServer(mcp.baseUrl);
    await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
    const conv = await seedConversation(agent.id);

    // app1：真实发现写 cached_tools
    const app1 = makeApp();
    let outboundBefore = 0;
    try {
      const refresh = await app1.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      outboundBefore = mcp.requests.length; // 发现期出站（initialize + tools/list）
    } finally {
      await app1.close();
    }

    // app2（模拟服务重启）：启动水合从 cached_tools 恢复 handler，无真实出站 discovery
    const app2 = makeApp();
    try {
      const hydrate = getHydrateMcpTools(app2);
      expect(hydrate).toBeDefined();
      const h = await hydrate!();
      expect(h.servers).toBeGreaterThanOrEqual(1);
      expect(h.toolsSeen).toBe(1);
      expect(mcp.requests.length).toBe(outboundBefore); // 水合零出站

      // 生成 → 水合后的 MCP handler 仍可执行
      const create = await app2.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/generations`,
        headers: AUTH,
      });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId, 10_000);

      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed');
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'mem_read', toolKind: 'mcp', mcpServerId, status: 'completed' });
    } finally {
      await app2.close();
    }
  });

  it('C. B2 全链路竞态：快照冻结后硬删除 server → Generation 不异常终止，tool_call 合法 mcp_error', async () => {
    orMock = createMockOpenRouterServer({ toolCallScenario: { toolName: 'mem_read', finalContent: '已收尾。' } });
    await orMock.start();
    const mcp = await startMcpMock();

    const agent = await seedAgent();
    await seedOpenRouter(agent, orMock.baseUrl);
    const mcpServerId = await createMcpServer(mcp.baseUrl);
    await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId, enabled: 1 });
    const conv = await seedConversation(agent.id);

    const app = makeApp();
    try {
      // 发现并冻结：refresh 写 cached_tools → 创建 Generation（snapshot.tools 冻结 mcp_server_id）
      const refresh = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`, headers: AUTH });
      expect(refresh.statusCode).toBe(200);
      const create = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/generations`, headers: AUTH });
      expect(create.statusCode).toBe(202);
      const genId = (create.json() as { generation: { generation_id: string } }).generation.generation_id;

      // 竞态：Generation 已冻结快照，随后**硬删除** server（API DELETE 同时 unregister registry handler）
      const del = await app.inject({ method: 'DELETE', url: `/api/v1/mcp-servers/${mcpServerId}`, headers: AUTH });
      expect(del.statusCode).toBe(204);

      await waitGenerationTerminal(genId, 10_000);

      // Generation 不因 Server 删除而异常终止（completed，非 failed/aborted）
      const gen = await new GenerationRepository(t.db).findById(genId);
      expect(gen?.status).toBe('completed');

      // tool_call 合法失败事实：tool_kind=mcp；error_code=mcp_error（FK guard 落 NULL 或 handler unregister 后 mcp_error 双路径均成立）
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ toolName: 'mem_read', toolKind: 'mcp', errorCode: 'mcp_error', status: 'failed' });
      // 行归属：server 已删 → FK SET NULL 或 guard 落 NULL
      expect(calls[0].mcpServerId).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('D. B2 直接 sink FK guard：冻结快照引用 server 已删 → 建行落 NULL 归属（tool_kind=mcp）+ 事件剥离 mcp_server_id + mcp_error 终态（不崩溃）', async () => {
    const mcp = await startMcpMock();
    const mcpServerId = await createMcpServer(mcp.baseUrl);
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);

    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: {
        runtime_type: 'openrouter',
        model: 'mock',
        tools: [{ name: 'mem_read', tool_kind: 'mcp', mcp_server_id: mcpServerId }],
      },
      systemPromptSnapshot: 'sp',
      status: 'running',
      startedAt: new Date(),
    });
    // 硬删除 server（确认不存在）
    await new MCPServerRepository(t.db).delete(mcpServerId);
    expect(await new MCPServerRepository(t.db).findById(mcpServerId)).toBeUndefined();

    const sink = new GenerationLifecycleSink({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      gen,
      request: { generationId: gen.id, conversationId: conv.id, agentId: agent.id, model: 'mock', systemPrompt: 'sp', messages: [] },
      toolCallRepo: new ToolCallRepository(t.db),
    });

    // tool.started 携带旧 mcp_server_id → FK guard：不抛，行落 NULL 归属（tool_kind=mcp）
    const p: ToolStartedPayload = {
      generation_id: gen.id,
      tool_call_id: 'tc-b2',
      tool_name: 'mem_read',
      arguments: {},
      tool_kind: 'mcp',
      mcp_server_id: mcpServerId,
    };
    await sink.handle('tool.started', p);
    const rows = await new ToolCallRepository(t.db).listByGeneration(gen.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ toolName: 'mem_read', toolKind: 'mcp', mcpServerId: null, status: 'running' });
    // 事件 payload 剥离 mcp_server_id（与行一致）
    const evts = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    const startedPayload = evts.find((e) => e.eventType === 'tool.started')?.payload as { mcp_server_id?: string };
    expect(startedPayload.mcp_server_id).toBeUndefined();

    // tool.completed（mcp_error）→ 行 failed + error_code=mcp_error（合法失败事实）
    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc-b2',
      tool_name: 'mem_read',
      status: 'failed',
      error: { code: 'mcp_error', message: 'MCP tool 不可用（server 已删除）' },
    });
    const row = await new ToolCallRepository(t.db).findById('tc-b2');
    expect(row).toMatchObject({ status: 'failed', toolKind: 'mcp', mcpServerId: null, errorCode: 'mcp_error' });

    // Generation 不崩溃（仍 active，后续可正常完成）
    expect((await genRepo.findById(gen.id))?.status).toBe('running');
  });

  it('E. B2 retry child 复用旧冻结 snapshot（server 已删）：child 不崩溃，tool_call 合法 mcp_error；历史 snapshot 未被修改', async () => {
    const mcp = await startMcpMock();
    const mcpServerId = await createMcpServer(mcp.baseUrl);
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);

    // 父代 completed + 完成工具行（retry 上下文来源）
    const msg = await new MessageRepository(t.db).create({
      conversationId: conv.id,
      conversationSeq: 2,
      authorKind: 'user',
      role: 'user',
      content: '再读一次。',
      createdAt: new Date(),
    });
    const parent = await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: {
        runtime_type: 'capture',
        model: 'mock',
        tools: [{ name: 'mem_read', tool_kind: 'mcp', mcp_server_id: mcpServerId }],
      },
      systemPromptSnapshot: 'sp',
      status: 'completed',
      finishedAt: new Date(),
    });
    await new GenerationMessageLinkRepository(t.db).create({
      id: ulid(),
      generationId: parent.id,
      messageId: msg.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: '再读一次。',
    });
    await new ToolCallRepository(t.db).create({
      id: 'tc-p',
      generationId: parent.id,
      callSeq: 1,
      toolName: 'mem_read',
      toolKind: 'mcp',
      mcpServerId,
      result: { ok: 1 },
      status: 'completed',
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    // 硬删除 server
    await new MCPServerRepository(t.db).delete(mcpServerId);

    // retry → child（structuredClone 复制父代 snapshot，含旧 mcp_server_id）
    const tx = new TransactionManager(t.db);
    const retryService = new GenerationRetryService({
      tx,
      generationRepo: new GenerationRepository(t.db),
      conversationRepo: new ConversationRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
    });
    const created = await retryService.retry({ generationId: parent.id });
    const childId = created.generationId;
    const child = await new GenerationRepository(t.db).findById(childId);
    const childTools = (child!.runtimeSnapshot as { tools?: RuntimeToolDeclaration[] }).tools;
    // 历史 snapshot 未被修改（保留旧 mcp_server_id——非"改历史 snapshot"方案）；父代 snapshot 为手工构造
    // （无 avatar 声明），child 原样复制 → 断言不变
    expect(childTools).toEqual([expect.objectContaining({ name: 'mem_read', tool_kind: 'mcp', mcp_server_id: mcpServerId })]);

    // 执行 child：runtime 发旧 mcp_server_id 的 tool.started → FK guard → 合法 mcp_error
    const registry = new RuntimeRegistry();
    registry.register('capture', () => new McpErrRuntime(mcpServerId));
    const lifecycle = new GenerationLifecycleService({
      tx,
      generationRepo: new GenerationRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry,
      secretStore: new InMemorySecretStore(KEY_B64),
      runRegistry: new GenerationRunRegistry(),
      toolCallRepo: new ToolCallRepository(t.db),
    });
    await lifecycle.run(childId);

    const childAfter = await new GenerationRepository(t.db).findById(childId);
    if (childAfter?.status !== 'completed') {
      // 诊断：失败时输出 generation.error payload（临时保留，VPS 定位用）
      const errEvents = await new GenerationEventRepository(t.db).listByGeneration(childId);
      const errPayload = errEvents.find((e) => e.eventType === 'generation.error')?.payload;
      throw new Error(`child 未 completed（status=${childAfter?.status}），generation.error=${JSON.stringify(errPayload)}`);
    }
    const calls = await new ToolCallRepository(t.db).listByGeneration(childId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: 'mem_read', toolKind: 'mcp', mcpServerId: null, errorCode: 'mcp_error', status: 'failed' });
  });
});
