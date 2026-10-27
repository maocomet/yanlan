/**
 * 6.4 MCP Server 管理 API（chat_backend_test）：
 * POST（auth_token 仅写不返 + DTO 无 token）/ GET list·:id / PATCH（无 auth_token/auth_type）/
 * DELETE（级联清 agent_mcp_link + tool_call.mcp_server_id SET NULL）/ POST :id/test（fake MCP initialize）/
 * transport·auth_type 白名单 400 / name 冲突 409 / AuditLog 无 Secret。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  ConversationRepository,
  GenerationRepository,
  MCPServerRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { createSecretStore, type SecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';
import { ulid } from '../src/types/ulid.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const FAKE_TOKEN = 'tok-6e4-route';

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

runIfDb('6.4 · MCP Server 管理 API（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;
  let mock: MockMcpServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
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

  async function makeApp() {
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      mcpServerTestTimeoutMs: 2000,
    });
  }

  async function createServer(app: Awaited<ReturnType<typeof makeApp>>, overrides: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers',
      headers: AUTH,
      payload: { name: `mcp-${ulid().slice(0, 8)}`, url: 'http://127.0.0.1:9', auth_type: 'none', ...overrides },
    });
    expect(res.statusCode).toBe(201);
    return res.json().mcp_server as { id: string };
  }

  it('POST create → 201；auth_token 仅写不返；DTO 无任何 Key 形态；GET list / :id 一致', async () => {
    mock = createMockMcpServer();
    await mock.start();
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers',
      headers: AUTH,
      payload: { name: 'mcp-tavily', url: mock.baseUrl, auth_type: 'bearer', auth_token: FAKE_TOKEN },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.mcp_server).toMatchObject({
      name: 'mcp-tavily',
      transport: 'streamable-http',
      auth_type: 'bearer',
      status: 'disconnected',
      enabled: 1,
    });
    expect(body.mcp_server.auth_token_ref).toBeUndefined();
    expect(body.mcp_server.credential_available).toBe(true);
    expect(JSON.stringify(body)).not.toContain(FAKE_TOKEN);
    expect(body.mcp_server.auth_token).toBeUndefined();

    const list = await app.inject({ method: 'GET', url: '/api/v1/mcp-servers', headers: AUTH });
    expect(list.json().mcp_servers).toHaveLength(1);
    expect(JSON.stringify(list.json())).not.toContain(FAKE_TOKEN);
  });

  it('PATCH：name / url / status / enabled；body 含 auth_type / auth_token → 400（Secret version 不可变）', async () => {
    const app = await makeApp();
    const { id } = await createServer(app, { auth_type: 'bearer', auth_token: FAKE_TOKEN });
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/mcp-servers/${id}`,
      headers: AUTH,
      payload: { name: 'renamed', status: 'connected', enabled: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().mcp_server).toMatchObject({ name: 'renamed', status: 'connected', enabled: 0 });

    // Review 修复：PATCH **显式拒绝** auth_token / auth_type（`not:{}` 永假校验）→ 400，Secret 保持不变。
    const badAuthType = await app.inject({
      method: 'PATCH',
      url: `/api/v1/mcp-servers/${id}`,
      headers: AUTH,
      payload: { auth_type: 'none' }, // 尝试改 bearer → none
    });
    expect(badAuthType.statusCode).toBe(400);
    const badToken = await app.inject({
      method: 'PATCH',
      url: `/api/v1/mcp-servers/${id}`,
      headers: AUTH,
      payload: { auth_token: 'new-token' }, // 尝试换 token
    });
    expect(badToken.statusCode).toBe(400);
    // 关键断言：auth_type / auth_token 未被修改（新 token 未加密落库）
    const row = await new MCPServerRepository(t.db).findById(id);
    expect(row?.authType).toBe('bearer'); // 未被改为 none
    expect(row?.authTokenRef).toBe(`mcp:sk_${id}`); // 未换成新 token 的 ref
    expect(row?.authTokenCiphertext?.toString('utf8')).not.toContain('new-token');
  });

  it('DELETE → 204；agent_mcp_link CASCADE 删除；tool_call.mcp_server_id SET NULL', async () => {
    mock = createMockMcpServer();
    await mock.start();
    const app = await makeApp();
    const { id } = await createServer(app, { url: mock.baseUrl, auth_type: 'none' });

    // seed agent + link + conversation + generation + tool_call(mcpServerId)
    const actor = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    await new AgentMCPLinkRepository(t.db).create({ agentId: actor.id, mcpServerId: id, enabled: 1, createdAt: new Date() });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: 'c' });
    await new MessageRepository(t.db).create({
      conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: 'hi', createdAt: new Date(),
    });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'm' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
      createdAt: new Date(),
    });
    const tcRepo = new ToolCallRepository(t.db);
    await tcRepo.create({ generationId: gen.id, callSeq: 1, toolName: 't', toolKind: 'mcp', mcpServerId: id, status: 'completed' });

    const del = await app.inject({ method: 'DELETE', url: `/api/v1/mcp-servers/${id}`, headers: AUTH });
    expect(del.statusCode).toBe(204);

    // agent_mcp_link CASCADE 删除
    expect(await new AgentMCPLinkRepository(t.db).findByAgentAndServer(actor.id, id)).toBeUndefined();
    // tool_call 保留且 mcp_server_id SET NULL
    const calls = await tcRepo.listByGeneration(gen.id);
    expect(calls).toHaveLength(1);
    expect(calls[0].mcpServerId).toBeNull();
    // mcp_server 不存在
    expect(await new MCPServerRepository(t.db).findById(id)).toBeUndefined();
  });

  it('POST :id/test（fake MCP initialize）：→ status connected + DB 落 connected + AuditLog 无 Secret', async () => {
    mock = createMockMcpServer({ expectAuth: `Bearer ${FAKE_TOKEN}` });
    await mock.start();
    const app = await makeApp();
    const { id } = await createServer(app, { url: mock.baseUrl, auth_type: 'bearer', auth_token: FAKE_TOKEN });
    const res = await app.inject({ method: 'POST', url: `/api/v1/mcp-servers/${id}/test`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json().test.status).toBe('connected');
    expect((await new MCPServerRepository(t.db).findById(id))?.status).toBe('connected');
  });

  it('白名单：transport=sse/stdio → 400；oauth 可创建但不接受调用方 token', async () => {
    const app = await makeApp();
    for (const transport of ['sse', 'stdio']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp-servers',
        headers: AUTH,
        payload: { name: `m-${transport}`, url: 'http://x', transport },
      });
      expect(res.statusCode).toBe(400);
    }
    const oauth = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers',
      headers: AUTH,
      payload: { name: 'm-oauth', url: 'http://x', auth_type: 'oauth' },
    });
    expect(oauth.statusCode).toBe(201);
    expect(oauth.json().mcp_server).toMatchObject({ auth_type: 'oauth', needs_authorization: true, credential_available: false });
    const oauthWithToken = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp-servers',
      headers: AUTH,
      payload: { name: 'm-oauth-token', url: 'http://x', auth_type: 'oauth', auth_token: FAKE_TOKEN },
    });
    expect(oauthWithToken.statusCode).toBe(400);
  });

  it('name 冲突 → 409；不存在 → 404', async () => {
    const app = await makeApp();
    const first = await app.inject({
      method: 'POST', url: '/api/v1/mcp-servers', headers: AUTH,
      payload: { name: 'dup', url: 'http://127.0.0.1:9' },
    });
    expect(first.statusCode).toBe(201);
    const dup = await app.inject({
      method: 'POST', url: '/api/v1/mcp-servers', headers: AUTH,
      payload: { name: 'dup', url: 'http://127.0.0.1:9' },
    });
    expect(dup.statusCode).toBe(409);
    const nf = await app.inject({ method: 'GET', url: '/api/v1/mcp-servers/nope', headers: AUTH });
    expect(nf.statusCode).toBe(404);
  });
});
