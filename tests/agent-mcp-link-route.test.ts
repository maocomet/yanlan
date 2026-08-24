/**
 * 6.4 Agent ↔ MCP Server 绑定 API（chat_backend_test）：PUT upsert（create / setEnabled）/ GET list / 404。
 * 工具集解析（6.0 `resolveAgentTools`）据此消费 `listEnabledServerIds`（本测试仅验证绑定关系管理）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  MCPServerRepository,
} from '../src/repository/index.js';
import { createSecretStore, type SecretStore } from '../src/secret/index.js';
import { McpServerSecretService } from '../src/mcp/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { ulid } from '../src/types/ulid.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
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

runIfDb('6.4 · Agent ↔ MCP Server 绑定（chat_backend_test）', () => {
  let t: TestDb;
  let secretStore: SecretStore;

  beforeAll(async () => {
    t = await createTestDb(url!);
    secretStore = createSecretStore(KEY_B64);
  });
  beforeEach(async () => {
    await t.truncateAll();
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
    });
  }

  async function seedAgentAndServer(): Promise<{ agentId: string; serverId: string }> {
    const agent = await new ActorRepository(t.db).create({ slug: `ag-${ulid().slice(0, 8)}`, name: 'T' });
    const server = await new McpServerSecretService(new MCPServerRepository(t.db), secretStore).create({
      name: `mcp-${ulid().slice(0, 8)}`,
      url: 'http://127.0.0.1:9',
    });
    return { agentId: agent.id, serverId: server.id };
  }

  it('PUT upsert：不存在 → create（enabled=1）；已存在 → setEnabled；GET list 返回全部', async () => {
    const app = await makeApp();
    const { agentId, serverId } = await seedAgentAndServer();

    const create = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agentId}/mcp-links/${serverId}`,
      headers: AUTH,
      payload: { enabled: true },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json().mcp_link).toMatchObject({ agent_id: agentId, mcp_server_id: serverId, enabled: 1 });

    const toggle = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agentId}/mcp-links/${serverId}`,
      headers: AUTH,
      payload: { enabled: false },
    });
    expect(toggle.json().mcp_link.enabled).toBe(0);
    expect((await new AgentMCPLinkRepository(t.db).findByAgentAndServer(agentId, serverId))?.enabled).toBe(0);

    const list = await app.inject({ method: 'GET', url: `/api/v1/agents/${agentId}/mcp-links`, headers: AUTH });
    expect(list.json().mcp_links).toHaveLength(1);
    expect(list.json().mcp_links[0]).toMatchObject({ agent_id: agentId, mcp_server_id: serverId });
  });

  it('agent 不存在 → 404；mcp_server 不存在 → 404', async () => {
    const app = await makeApp();
    const { serverId } = await seedAgentAndServer();
    const badAgent = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/nonexistent/mcp-links/${serverId}`,
      headers: AUTH,
      payload: { enabled: true },
    });
    expect(badAgent.statusCode).toBe(404);

    const agent = await new ActorRepository(t.db).create({ slug: `ag2-${ulid().slice(0, 8)}`, name: 'T2' });
    const badServer = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agent.id}/mcp-links/nonexistent`,
      headers: AUTH,
      payload: { enabled: true },
    });
    expect(badServer.statusCode).toBe(404);
  });
});
