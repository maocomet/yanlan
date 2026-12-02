import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { KIRO_MANAGED_BRIDGE_SERVER_NAME, KiroProcessManager } from '../src/kiro-acp/index.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationRepository,
  KiroSessionBindingRepository,
  MCPServerRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import type { RuntimeToolDeclaration } from '../src/runtime/types.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { ECHO_WRITE_TOOL, createMockMcpServer, type MockMcpServer } from './helpers/mcp-mock.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const MOCK_ACP_SCRIPT = resolve('tests/helpers/kiro-mock-acp.mjs');
const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;
const AUTH = { authorization: 'Bearer test-token' };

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

function encodeSpec(steps: unknown[]): string {
  return `[scenario:mcp_spec:${Buffer.from(JSON.stringify(steps), 'utf8').toString('base64')}]`;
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

runIfDb('Kiro CLI P2A isolated PostgreSQL tool runtime lifecycle & security integration', () => {
  let t: TestDb;
  let tempDir: string;
  let mcpMock: MockMcpServer | undefined;
  const activeApps: Array<{ close: () => Promise<void> }> = [];

  beforeAll(async () => {
    t = await createTestDb(url!);
  });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kiro-p2a-db-'));
    await t.truncateAll();
  });

  afterEach(async () => {
    while (activeApps.length > 0) {
      await activeApps.pop()!.close();
    }
    if (mcpMock) {
      await mcpMock.stop();
      mcpMock = undefined;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await t?.pool.end();
  });

  function makeApp(opts: { enabled?: boolean; toolsEnabled?: boolean; mcpDelayMs?: number } = {}) {
    const kiroProcessManager = new KiroProcessManager({
      enabled: opts.enabled ?? true,
      toolsEnabled: opts.toolsEnabled ?? true,
      binaryPath: process.execPath,
      binaryArgs: [MOCK_ACP_SCRIPT],
      homeDir: tempDir,
      dataDir: tempDir,
      workspaceRoot: join(tempDir, 'ws'),
      idleTimeoutMs: 60_000,
      memoryMaxMb: 1024,
      turnTimeoutMs: 15_000,
    });
    const app = buildApp({
      config: testConfig({
        kiroCliEnabled: opts.enabled ?? true,
        kiroCliToolsEnabled: opts.toolsEnabled ?? true,
        readingEnabled: true,
      }),
      db: t.db,
      secretStore: new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='),
      logger: false,
      kiroProcessManager,
    });
    activeApps.push(app);
    return { app, kiroProcessManager };
  }

  async function setupCookieHeaders(app: ReturnType<typeof buildApp>) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: AUTH,
      payload: { username: 'kirop2atest', password: 'TestPassword123!' },
    });
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'kirop2atest', password: 'TestPassword123!' },
    });
    const cookie = loginRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    return { cookie };
  }

  async function seedAgentAndConv(slugPrefix: string, name: string) {
    const actor = await new ActorRepository(t.db).create({
      slug: `${slugPrefix}-${Math.random().toString(36).slice(2, 8)}`,
      name,
    });
    await new AgentProfileRepository(t.db).upsert({
      agentId: actor.id,
      systemPrompt: '你是檐岚，严格遵守受控工具权限。',
    });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id, title: `${name} 会话` });
    return { actor, conv };
  }

  async function waitTerminal(app: ReturnType<typeof buildApp>, genId: string, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
      const body = res.json() as { generation: { status: string; usage: Record<string, unknown> | null } };
      if (!['pending', 'running', 'streaming'].includes(body.generation.status)) {
        return body.generation;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`timeout waiting generation ${genId}`);
  }

  it('keeps P1 runtime gate closed when KIRO_CLI_TOOLS_ENABLED=false', async () => {
    const { app } = makeApp({ enabled: true, toolsEnabled: false });
    const { actor } = await seedAgentAndConv('kiro-gate-off', '门禁关闭助手');

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${actor.id}/runtime`,
      headers: AUTH,
      payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
    });
    expect(res.statusCode).toBe(400);

    const cookieHeaders = await setupCookieHeaders(app);
    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toMatchObject({ enabled: true, tools_enabled: false });
  });

  it('executes native + external HTTP MCP tools through Tool Runtime, audits, isolates agents, and enforces revocation/retry/abort', async () => {
    mcpMock = createMockMcpServer({ toolsPages: [{ tools: [ECHO_WRITE_TOOL] }] });
    await mcpMock.start();

    const { app, kiroProcessManager } = makeApp({ enabled: true, toolsEnabled: true });
    const cookieHeaders = await setupCookieHeaders(app);
    const { actor: agentA, conv: convA } = await seedAgentAndConv('kiro-p2a-a', '助手A');
    const { actor: agentB, conv: convB } = await seedAgentAndConv('kiro-p2a-b', '助手B');

    // Enable managed memory settings on Agent A to verify P2B memory/todo tools remain excluded in P2A!
    const settingsRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/agents/${agentA.id}/settings`,
      headers: cookieHeaders,
      payload: { memory: 'managed', tools: {} },
    });
    expect(settingsRes.statusCode).toBe(200);

    // Create & discover ephemeral HTTP MCP server, link ONLY to Agent A
    const mcpServer = await new MCPServerRepository(t.db).create({
      name: 'ephemeral-calc-mcp',
      url: mcpMock.baseUrl,
      transport: 'streamable-http',
      authType: 'none',
      enabled: 1,
    });
    await new AgentMCPLinkRepository(t.db).create({ agentId: agentA.id, mcpServerId: mcpServer.id, enabled: 1 });
    const refreshRes = await app.inject({
      method: 'POST',
      url: `/api/v1/mcp-servers/${mcpServer.id}/tools/refresh`,
      headers: AUTH,
    });
    expect(refreshRes.statusCode).toBe(200);

    // Check status & models advertise tools_enabled / supports_tools
    const statusRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/status', headers: cookieHeaders });
    expect(statusRes.json()).toMatchObject({ enabled: true, tools_enabled: true });
    const modelsRes = await app.inject({ method: 'GET', url: '/api/v1/kiro-cli/models', headers: cookieHeaders });
    expect(modelsRes.json().models[0].supports_tools).toBe(true);

    // Bind both Agent A & Agent B to kiro-cli with tools enabled
    for (const agent of [agentA, agentB]) {
      const bindRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'kiro-cli', model: 'claude-sonnet-4.5', capabilities: { tools: true } },
      });
      expect(bindRes.statusCode).toBe(200);
    }

    // Turn 1 (Agent A): native list_avatar_gallery + external HTTP MCP echo_write + blocked builtin & rogue
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/messages`,
      headers: AUTH,
      payload: {
        content: encodeSpec([
          { capability: 'fs_read', toolName: 'read_file', args: { path: '/etc/hostname' } },
          { serverName: 'rogue-mcp', toolName: 'echo_write', args: { val: 'rogue' } },
          { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'list_avatar_gallery', args: {} },
          {
            serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
            toolName: 'echo_write',
            args: { marker: 'P2A-LIVE-CHECK-777' },
          },
        ]),
      },
    });
    const g1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-g1' },
      payload: {},
    });
    expect(g1Res.statusCode).toBe(202);
    const g1Id = g1Res.json().generation.generation_id;
    const snapToolsA = g1Res.json().generation.runtime_snapshot.tools as RuntimeToolDeclaration[];
    expect(snapToolsA.some((t) => t.name === 'list_avatar_gallery')).toBe(true);
    expect(snapToolsA.some((t) => t.name === 'echo_write' && t.mcp_server_id === mcpServer.id)).toBe(true);
    // P2B memory/todo tools must NOT be exposed in P2A!
    expect(snapToolsA.some((t) => t.name.startsWith('memory_') || t.name.startsWith('social_'))).toBe(false);
    expect(snapToolsA.some((t) => t.name === 'list_memory_todos')).toBe(false);

    const g1Terminal = await waitTerminal(app, g1Id);
    expect(g1Terminal.status).toBe('completed');
    expect(g1Terminal.usage).toMatchObject({
      provider: 'kiro-cli',
      credits: '0.05',
      runtime_elapsed_ms: 1250,
    });

    // Check PG tool_call rows, GET /tool-calls/:id, SSE events, audit_log, and zero CC pollution
    const calls1 = await new ToolCallRepository(t.db).listByGeneration(g1Id);
    expect(calls1).toHaveLength(2);
    expect(calls1[0]).toMatchObject({ toolName: 'list_avatar_gallery', toolKind: 'builtin', status: 'completed' });
    expect(calls1[1]).toMatchObject({
      toolName: 'echo_write',
      toolKind: 'mcp',
      mcpServerId: mcpServer.id,
      status: 'completed',
    });

    const toolCallDetailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/tool-calls/${calls1[1]!.id}`,
      headers: AUTH,
    });
    expect(toolCallDetailRes.statusCode).toBe(200);
    expect(JSON.stringify(toolCallDetailRes.json().tool_call.result)).toContain('P2A-LIVE-CHECK-777');

    const sseRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${g1Id}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    const sseEvents = parseSse(sseRes.body).map((e) => e.event);
    expect(sseEvents).toContain('tool.started');
    expect(sseEvents).toContain('tool.completed');
    expect(sseEvents).toContain('generation.completed');

    const auditCount = await t.pool.query(
      "SELECT count(*)::int AS cnt FROM audit_log WHERE action = 'kiro_bridge.tool_call'",
    );
    expect(auditCount.rows[0].cnt).toBe(2);
    expect(await countRows(t.pool, 'cc_session_binding')).toBe(0);
    expect(await countRows(t.pool, 'cc_generation_run')).toBe(0);

    // Agent B does NOT have echo_write authorized -> denied
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convB.id}/messages`,
      headers: AUTH,
      payload: {
        content: encodeSpec([{ serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'echo_write', args: { x: 1 } }]),
      },
    });
    const gBRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convB.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-gb' },
      payload: {},
    });
    const gBId = gBRes.json().generation.generation_id;
    expect((gBRes.json().generation.runtime_snapshot.tools as RuntimeToolDeclaration[]).some((x) => x.name === 'echo_write')).toBe(false);
    await waitTerminal(app, gBId);
    expect(await new ToolCallRepository(t.db).listByGeneration(gBId)).toHaveLength(0);

    // Simulate idle reclaim + session/load continuation on Agent A
    await kiroProcessManager.stopChild('idle_timeout_test');
    const m2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/messages`,
      headers: AUTH,
      payload: {
        content: encodeSpec([
          {
            serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
            toolName: 'echo_write',
            args: { marker: 'AFTER-LOAD-2' },
            skipIfPriorToolResults: true,
          },
        ]),
      },
    });
    const m2Id = m2Res.json().message.id;
    const g2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-g2' },
      payload: {},
    });
    expect(g2Res.json().generation.runtime_snapshot.kiro).toMatchObject({ mode: 'load' });
    const g2Id = g2Res.json().generation.generation_id;
    await waitTerminal(app, g2Id);
    expect((await new ToolCallRepository(t.db).listByGeneration(g2Id))[0]?.status).toBe('completed');

    // Explicit retry on latest g2: rebuilds 'new', includes frozen retry_tool_context, and does NOT re-execute completed echo_write
    const mcpCallsBeforeRetry = mcpMock.requests.filter((r) => (r.body as { method?: string })?.method === 'tools/call').length;
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${g2Id}/retry`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-g2-retry' },
      payload: {},
    });
    expect(retryRes.statusCode).toBe(202);
    expect(retryRes.json().generation.runtime_snapshot.kiro.mode).toBe('new');
    expect(retryRes.json().generation.runtime_snapshot.kiro.rebuildReason).toBe('retry');
    const retryGenId = retryRes.json().generation.generation_id;
    const retryGenRow = await new GenerationRepository(t.db).findById(retryGenId);
    expect(JSON.stringify((retryGenRow?.runtimeSnapshot as { retry_tool_context?: unknown })?.retry_tool_context ?? [])).toContain('echo_write');
    await waitTerminal(app, retryGenId);
    const mcpCallsAfterRetry = mcpMock.requests.filter((r) => (r.body as { method?: string })?.method === 'tools/call').length;
    expect(mcpCallsAfterRetry).toBe(mcpCallsBeforeRetry);

    // Editing m2Id + sending a new message must invalidate binding (configuration_changed -> mode='new')
    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${convA.id}/messages/${m2Id}`,
      headers: AUTH,
      payload: { content: '不需要再调用工具，直接回答即可。' },
    });
    expect(editRes.statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/messages`,
      headers: AUTH,
      payload: { content: '编辑后继续普通对话' },
    });
    const g3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-g3-edit' },
      payload: {},
    });
    expect(g3Res.json().generation.runtime_snapshot.kiro.mode).toBe('new');
    expect(g3Res.json().generation.runtime_snapshot.kiro.rebuildReason).toBe('configuration_changed');
    const g3Id = g3Res.json().generation.generation_id;
    await waitTerminal(app, g3Id);

    // Revoke MCP server link on Agent A -> configHash changes -> mode='new' rebuild and echo_write removed
    await new AgentMCPLinkRepository(t.db).setEnabled(agentA.id, mcpServer.id, 0);
    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/messages`,
      headers: AUTH,
      payload: {
        content: encodeSpec([
          { serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME, toolName: 'echo_write', args: { marker: 'SHOULD-NOT-RUN' } },
        ]),
      },
    });
    const gRevokedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-revoked' },
      payload: {},
    });
    expect(gRevokedRes.json().generation.runtime_snapshot.kiro.mode).toBe('new');
    expect(gRevokedRes.json().generation.runtime_snapshot.kiro.rebuildReason).toBe('configuration_changed');
    expect(
      (gRevokedRes.json().generation.runtime_snapshot.tools as RuntimeToolDeclaration[]).some(
        (t) => t.name === 'echo_write',
      ),
    ).toBe(false);
    const gRevokedId = gRevokedRes.json().generation.generation_id;
    await waitTerminal(app, gRevokedId);
    expect(await new ToolCallRepository(t.db).listByGeneration(gRevokedId)).toHaveLength(0);

    // Re-link slow MCP server and verify mid-tool POST /generations/:id/abort cancels running tool_call & clears credits
    await mcpMock.stop();
    mcpMock = createMockMcpServer({ delayMs: 2500, toolsPages: [{ tools: [ECHO_WRITE_TOOL] }] });
    await mcpMock.start();
    await new MCPServerRepository(t.db).update(mcpServer.id, { url: mcpMock.baseUrl });
    await new AgentMCPLinkRepository(t.db).setEnabled(agentA.id, mcpServer.id, 1);

    await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/messages`,
      headers: AUTH,
      payload: {
        content: encodeSpec([
          {
            serverName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
            toolName: 'echo_write',
            waitForCancel: true,
            args: { marker: 'MID-ABORT' },
          },
        ]),
      },
    });
    const gAbortRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/generations`,
      headers: { ...AUTH, 'Idempotency-Key': 'p2a-mid-abort' },
      payload: {},
    });
    const gAbortId = gAbortRes.json().generation.generation_id;

    // Wait until tool_call row is running in PG, then abort!
    const callWaitEnd = Date.now() + 5_000;
    while (Date.now() < callWaitEnd) {
      const rows = await new ToolCallRepository(t.db).listByGeneration(gAbortId);
      if (rows.some((r) => r.status === 'running')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const abortRes = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${gAbortId}/abort`,
      headers: AUTH,
      payload: {},
    });
    expect(abortRes.statusCode).toBe(200);
    const gAborted = await waitTerminal(app, gAbortId);
    expect(gAborted.status).toBe('aborted');
    expect(gAborted.usage?.credits ?? null).toBeNull();
    const abortedCalls = await new ToolCallRepository(t.db).listByGeneration(gAbortId);
    expect(abortedCalls[0]?.status).toBe('cancelled');

    const bindingEnd = await new KiroSessionBindingRepository(t.db).findByConversation(convA.id);
    expect(bindingEnd?.activeGenerationId).toBeNull();

    // Unsupported P1/P2B endpoints remain rejected
    const wakeupRes = await app.inject({
      method: 'POST',
      url: `/api/v1/agents/${agentA.id}/wakeups`,
      headers: cookieHeaders,
      payload: {
        config: {
          enabled: true,
          conversation_id: convA.id,
          mode: 'idle',
          idle: { min_minutes: 30, max_minutes: 60 },
          timezone: 'Asia/Shanghai',
        },
      },
    });
    expect(wakeupRes.statusCode).toBe(400);
    const callRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convA.id}/calls`,
      headers: cookieHeaders,
      payload: { operation_key: 'k-p2a-call-1' },
    });
    expect(callRes.statusCode).toBe(400);
    // Double check generationRepo not left running
    expect((await new GenerationRepository(t.db).findActiveByConversation(convA.id))).toBeUndefined();
  });
});
