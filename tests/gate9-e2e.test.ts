import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import {
  ActorRepository,
  AgentAvatarHistoryRepository,
  AgentAvatarStateRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MCPServerRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  SearchProviderConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore, ProviderConnectionSecretService } from '../src/secret/index.js';
import { SearchProviderSecretService } from '../src/search/index.js';
import { buildApp } from '../src/server/app.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
import {
  createMockMcpServer,
  ECHO_WRITE_TOOL,
  type MockMcpServer,
} from './helpers/mcp-mock.js';
import { createMockOpenRouterServer, type MockOpenRouterServer } from './helpers/openrouter-mock.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 9.0 · 端到端集成测试（四路线组装，chat_backend_test，mock / fake 可重复）。
 *
 * 把第五~第八关已验证的分阶段能力**组装**成一条/一组端到端链路（顺序书 §5 阶段 9.0，§16 §13 ① 分 4 用例）：
 * - 用例 A（聊天路线，增量①）：POST /agents → POST /conversations → 3× POST /messages → PATCH 编辑 + revision →
 *   两次 POST /generations（openrouter mock）→ 累计 2+ assistant 消息 → usage（official）→ 第 2 代上下文
 *   正确性（input link 含第 1 代输出 + Trigger 选中未答复消息）→ 重启后完整读取 + SSE 全量重放；
 * - 用例 B（工具路线，增量②）：web_search（tavily mock）+ generic_query（MCP 读）+ echo_write（MCP 写，测试桩
 *   新增，接受任意 JSON 回写）同一 Generation 内回灌继续；再注入 search_error / mcp_error → 不异常终结 + 零丢失；
 * - 用例 C（头像路线）：上传 → list → set_my_avatar → 当前头像更新（changed_by='ai'）→ 用户普通设置 API 不可直设；
 * - 用例 D（External 路线）：POST /external-runtimes（token 加密落库）→ runtime_config(external) → 生成
 *   （Mock 全链路 5 事件 + usage/status）→ enabled=0 fail-closed → provider_unconfigured 明确错误信封。
 *
 * 硬约束：零生产代码改动（全测试层）；mock helper 仅测试桩扩展 echo_write；Secret 全程不入 snapshot /
 * tool_call / 事件 / output / 错误体 / AuditLog。真实 Provider 走一次性演练脚本（drill-gate9-e2e.mjs），不进本文件。
 */

const fixtureEndpoint = { normalize(_provider: string, url: string | null | undefined): string { if (!url || !/^http:\/\/127\.0\.0\.1:\d+(?:\/api\/v1|\/api\/paas\/v4)?$/.test(url)) throw new Error('fixture endpoint rejected'); return url; } };

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const OPENROUTER_KEY = 'sk-or-gate9-e2e-fake';
const TVLY_KEY = 'tvly-gate9-e2e-fake';
const MCP_TOKEN = 'tok-gate9-e2e-mcp';
const EXTERNAL_TOKEN = 'external-gate9-e2e-token';
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

/** 6.6 fake MCP 通用读工具声明（不绑定任何具体业务）。 */
const GENERIC_QUERY_TOOL = { name: 'generic_query', description: '通用查询工具', inputSchema: { type: 'object' } };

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

function b64(buf: Buffer): string {
  return buf.toString('base64');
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

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(buf) as Record<string, unknown>);
      } catch (err) {
        reject(err as Error);
      }
    });
    req.on('error', reject);
  });
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
} as const;

/** 官方 usage shape（5.8 Review A；脚本化 server 复用）。 */
const OFFICIAL_USAGE = {
  prompt_tokens: 25,
  completion_tokens: 7,
  total_tokens: 32,
  completion_tokens_details: { reasoning_tokens: 0 },
  prompt_tokens_details: { cached_tokens: 0 },
  cost: 0.000123,
};

/** 脚本化工具轮/文本轮（多轮工具循环：round1 工具 → round2 工具 → roundN 文本）。 */
type ScriptedRound =
  | { kind: 'tools'; tools: Array<{ name: string; arguments: Record<string, unknown>; id?: string }> }
  | { kind: 'text'; text: string };

function toolDeltaFrame(completionId: string, index: number, id: string, name: string, args: string): string {
  return `data: ${JSON.stringify({
    id: completionId,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-model',
    choices: [{ index: 0, delta: { tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }],
  })}\n\n`;
}

function textDeltaFrame(completionId: string, delta: string): string {
  return `data: ${JSON.stringify({
    id: completionId,
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'fake-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: delta }, finish_reason: null }],
  })}\n\n`;
}

/**
 * 9.0 脚本化 fake openrouter（仅本测试文件内，**不改 helpers/openrouter-mock.ts**）：
 * 按请求序号逐轮返回（工具轮 → 工具轮 → … → 文本轮），支持一轮多个工具（index 区分）。
 * 用于工具路线（多工具同一 Generation）与头像路线（list_avatar_gallery → set_my_avatar）。
 */
function createScriptedOpenRouterServer(rounds: ScriptedRound[]): MockOpenRouterServer {
  const requests: MockOpenRouterServer['requests'] = [];
  let requestCount = 0;
  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url === undefined || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    requestCount += 1;
    const body = await readJson(req);
    requests.push({ path: req.url, body, authorization: req.headers.authorization });
    const completionId = `chatcmpl-e2e-${requestCount}`;
    const round = rounds[Math.min(requestCount - 1, rounds.length - 1)];
    res.writeHead(200, SSE_HEADERS);
    if (round !== undefined && round.kind === 'tools') {
      round.tools.forEach((tc, i) => {
        res.write(
          toolDeltaFrame(completionId, i, tc.id ?? `call_e2e_${requestCount}_${i}`, tc.name, JSON.stringify(tc.arguments)),
        );
      });
      res.write(
        `data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created: 1_700_000_000, model: 'fake-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
      );
      res.end(`data: [DONE]\n\n`);
      return;
    }
    const text = round !== undefined && round.kind === 'text' ? round.text : '完成。';
    const half = Math.ceil(text.length / 2);
    res.write(textDeltaFrame(completionId, text.slice(0, half)));
    res.write(textDeltaFrame(completionId, text.slice(half)));
    res.write(
      `data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created: 1_700_000_000, model: 'fake-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ id: completionId, object: 'chat.completion.chunk', created: 1_700_000_000, model: 'fake-model', choices: [], usage: OFFICIAL_USAGE })}\n\n`,
    );
    res.end(`data: [DONE]\n\n`);
  });
  return {
    baseUrl: '',
    port: 0,
    requests,
    get requestCount(): number {
      return requestCount;
    },
    async start(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number };
          this.port = addr.port;
          this.baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
          resolve();
        });
      });
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

runIfDb('9.0 · 端到端集成测试（四路线组装，chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;
  let orMock: MockOpenRouterServer | undefined;
  let mcpMock: MockMcpServer | undefined;
  let extMock: MockExternalRuntimeServer | undefined;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-gate9-e2e-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
    for (const f of fs.readdirSync(tempDir)) {
      fs.rmSync(path.join(tempDir, f), { force: true });
    }
  });
  afterEach(async () => {
    for (const m of [orMock, mcpMock, extMock]) {
      if (m !== undefined) await m.stop();
    }
    orMock = undefined;
    mcpMock = undefined;
    extMock = undefined;
  });
  afterAll(async () => {
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
    await t?.pool.end();
  });

  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

  async function seedAgent(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt: string): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  /** seed provider_connection(openrouter mock baseUrl) + runtime_config（复用 6.6 模式）。 */
  async function seedOpenRouterConfig(agentId: string, baseUrl: string, model = 'fake-model'): Promise<void> {
    const secretStore = new InMemorySecretStore(KEY_B64);
    const svc = new ProviderConnectionSecretService(new ProviderConnectionRepository(t.db), secretStore, { endpointPolicy: fixtureEndpoint });
    const conn = await svc.create({ provider: 'openrouter', name: fakeSlug('or'), baseUrl, apiKey: OPENROUTER_KEY });
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'openrouter',
      model,
      params: {},
      capabilities: {},
      providerConnectionId: conn.id,
    });
  }

  /** seed enabled tavily 配置（web_search 声明注入 + 执行）。 */
  async function seedSearchConfig(): Promise<void> {
    const svc = new SearchProviderSecretService(
      new SearchProviderConfigRepository(t.db),
      new InMemorySecretStore(KEY_B64),
    );
    await svc.create({ provider: 'tavily', name: 'Tavily', apiKey: TVLY_KEY, enabled: true });
  }

  async function seedConvWithMessages(agentId: string, contents: string[]): Promise<ConversationRow> {
    const conv = await new ConversationRepository(t.db).create({ agentId, title: '会话' });
    const msgRepo = new MessageRepository(t.db);
    for (const c of contents) {
      await msgRepo.create({
        conversationId: conv.id,
        conversationSeq: await msgRepo.nextConversationSeq(conv.id),
        authorKind: 'user',
        role: 'user',
        content: c,
        createdAt: new Date(),
      });
    }
    return conv;
  }

  function makeApp(opts: { avatarDataDir?: string; searchProviderFetch?: typeof fetch } = {}) {
    return buildApp({
      providerEndpointPolicy: fixtureEndpoint,
      config: testConfig(opts.avatarDataDir !== undefined ? { avatarDataDir: opts.avatarDataDir } : {}),
      db: t.db,
      logger: false,
      secretStore: new InMemorySecretStore(KEY_B64),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      ...(opts.searchProviderFetch !== undefined ? { searchProviderFetch: opts.searchProviderFetch } : {}),
    });
  }

  async function postGeneration(app: ReturnType<typeof buildApp>, convId: string) {
    return app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: AUTH,
    });
  }

  async function getGeneration(app: ReturnType<typeof buildApp>, genId: string) {
    return app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
  }

  /** 等 Generation 到终态（DB 侧就绪）。 */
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

  /** 本地 Message 完整性：会话只有 user（触发）+ 最终 assistant；工具结果不参与消息落库（6.6）。 */
  async function assertMessageIntegrity(convId: string): Promise<void> {
    const page = await new MessageRepository(t.db).listByConversation(convId, { limit: 100 });
    const roles = page.items.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant']);
    expect(page.items.filter((m) => m.role === 'tool')).toHaveLength(0);
    expect(page.items.filter((m) => m.role === 'assistant')).toHaveLength(1);
  }

  // ────────────────────────────────────────────────────────────────────────
  // 用例 A · 聊天路线（增量①：同一会话 ≥2 次 Generation → 2+ assistant + 第 2 代上下文 + 重启读取）
  // ────────────────────────────────────────────────────────────────────────
  it('用例 A：聊天路线端到端（2× Generation / revision / usage / 重启读取 / 第 2 代上下文）', async () => {
    const server = createMockOpenRouterServer();
    orMock = server;
    await server.start();

    let agentId = '';
    let convId = '';
    let gen1Id = '';
    let gen2Id = '';
    let editedMsgId = '';

    const app = await makeApp();
    try {
      // HTTP：创建 AI 联系人
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers: AUTH,
        payload: { slug: fakeSlug('ag'), name: '聊天 Agent' },
      });
      expect(agentRes.statusCode).toBe(201);
      agentId = (agentRes.json() as { agent: { id: string } }).agent.id;

      await seedProfile(agentId, '你是檐岚，一个友好的 AI 助手。');
      await seedOpenRouterConfig(agentId, server.baseUrl);
      const complete=await app.inject({method:'POST',url:`/api/v1/agents/${agentId}/configuration/complete`,headers:AUTH,payload:{}});expect(complete.statusCode).toBe(200);

      // HTTP：创建会话
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: AUTH,
        payload: { agent_id: agentId, title: 'E2E 会话' },
      });
      expect(convRes.statusCode).toBe(201);
      convId = (convRes.json() as { conversation: { id: string } }).conversation.id;

      // HTTP：3× 单条消息
      const msgIds: string[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const m = await app.inject({
          method: 'POST',
          url: `/api/v1/conversations/${convId}/messages`,
          headers: AUTH,
          payload: { content: `M${i}` },
        });
        expect(m.statusCode).toBe(201);
        msgIds.push((m.json() as { message: { id: string } }).message.id);
      }

      // PATCH 编辑第 2 条 + GET /messages/:id/revisions 断言 revision
      editedMsgId = msgIds[1]!;
      const editRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/conversations/${convId}/messages/${editedMsgId}`,
        headers: AUTH,
        payload: { content: 'M2-已编辑' },
      });
      expect(editRes.statusCode).toBe(200);
      const revRes = await app.inject({
        method: 'GET',
        url: `/api/v1/messages/${editedMsgId}/revisions`,
        headers: AUTH,
      });
      expect(revRes.statusCode).toBe(200);
      expect(revRes.json().revisions).toHaveLength(1);
      expect(revRes.json().revisions[0]).toMatchObject({
        message_id: editedMsgId,
        revision_seq: 1,
        content_before: 'M2',
        edited_by: 'user',
      });

      // 第 1 次 Generation（openrouter mock）→ 轮询终态 completed
      const g1 = await postGeneration(app, convId);
      expect(g1.statusCode).toBe(202);
      gen1Id = (g1.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(gen1Id);

      // GET /generations/:id 断言 usage（official）+ runtime_snapshot
      const snap1 = await getGeneration(app, gen1Id);
      expect(snap1.statusCode).toBe(200);
      const b1 = snap1.json();
      expect(b1.generation.status).toBe('completed');
      expect(b1.generation.runtime_snapshot.runtime_type).toBe('openrouter');
      expect(b1.generation.output_messages).toHaveLength(1);
      expect(b1.generation.output_messages[0].role).toBe('assistant');
      expect(b1.generation.output_messages[0].content).toBe('你好，我是 OpenRouter。');
      expect(b1.generation.usage.accuracy).toBe('official');
      expect(b1.generation.usage.input_tokens).toBe(25);
      expect(b1.generation.usage.output_tokens).toBe(7);
      expect(b1.generation.usage.total_tokens).toBe(32);
      expect(b1.generation.error).toBeNull();

      // 补发 1 条 user → 第 2 次 Generation → 累计 2+ assistant
      const m4 = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${convId}/messages`,
        headers: AUTH,
        payload: { content: 'M4' },
      });
      expect(m4.statusCode).toBe(201);
      const g2 = await postGeneration(app, convId);
      expect(g2.statusCode).toBe(202);
      gen2Id = (g2.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(gen2Id);

      const snap2 = await getGeneration(app, gen2Id);
      expect(snap2.statusCode).toBe(200);
      const b2 = snap2.json();
      expect(b2.generation.status).toBe('completed');
      expect(b2.generation.runtime_snapshot.runtime_type).toBe('openrouter');
      expect(b2.generation.output_messages).toHaveLength(1);
      expect(b2.generation.usage.accuracy).toBe('official');
      // Trigger per-message 判定：选中未答复消息 M4——注意 assistant 输出也占 conversation_seq（seq 4），
      // 所以 M4 是 seq 5（非 4）。
      expect(b2.generation.trigger_messages.map((x: { conversation_seq: number }) => x.conversation_seq)).toEqual([5]);

      // 第 2 代上下文正确性（§16 §13 ④ 结构断言）：input links 含第 1 代 assistant 输出 + 4 条 user
      const links2 = await new GenerationMessageLinkRepository(t.db).listByGeneration(gen2Id);
      const inputs2 = links2.filter((l) => l.direction === 'input');
      expect(inputs2).toHaveLength(5); // 4 user + 1 assistant（第 1 代输出）
      const assistantInput = inputs2.find((l) => l.roleSnapshot === 'assistant');
      expect(assistantInput?.contentSnapshot).toBe('你好，我是 OpenRouter。');
      expect(inputs2.filter((l) => l.isTrigger)).toHaveLength(1);

      // 累计 assistant×2 / user×4
      const msgs = (
        await new MessageRepository(t.db).listByConversation(convId, { includeDeleted: true, limit: 200 })
      ).items;
      expect(msgs.filter((m) => m.authorKind === 'ai' && m.role === 'assistant')).toHaveLength(2);
      expect(msgs.filter((m) => m.authorKind === 'user')).toHaveLength(4);

      // Secret 不入 snapshot / 事件 / AuditLog
      expect(JSON.stringify(snap1.body)).not.toContain(OPENROUTER_KEY);
      expect(JSON.stringify(snap2.body)).not.toContain(OPENROUTER_KEY);
      const audit = await new AuditLogRepository(t.db).listByTarget('agent', agentId);
      expect(JSON.stringify(audit)).not.toContain(OPENROUTER_KEY);
      const events = await new GenerationEventRepository(t.db).listByGeneration(gen1Id);
      expect(JSON.stringify(events)).not.toContain(OPENROUTER_KEY);
    } finally {
      await app.close();
    }

    // 重启（buildApp 二次同 DB）→ 完整读取
    const app2 = await makeApp();
    try {
      const readRes = await app2.inject({
        method: 'GET',
        url: `/api/v1/conversations/${convId}?limit=100`,
        headers: AUTH,
      });
      expect(readRes.statusCode).toBe(200);
      const recent = readRes.json().recent_messages as Array<{
        author_kind: string;
        role: string;
        content: string;
        conversation_seq: number;
        edited_at: string | null;
      }>;
      expect(recent).toHaveLength(6); // user×4 + assistant×2
      expect(recent.filter((m) => m.author_kind === 'user')).toHaveLength(4);
      expect(recent.filter((m) => m.role === 'assistant')).toHaveLength(2);
      const edited = recent.find((m) => m.content === 'M2-已编辑')!;
      expect(edited.edited_at).toBeTruthy();

      // revision 重启后仍可读
      const revRes2 = await app2.inject({
        method: 'GET',
        url: `/api/v1/messages/${editedMsgId}/revisions`,
        headers: AUTH,
      });
      expect(revRes2.statusCode).toBe(200);
      expect(revRes2.json().revisions).toHaveLength(1);

      // SSE 全量重放（5 事件序列）
      const streamRes = await app2.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen1Id}/stream`,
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
      // seq 单调
      const seqs = parseSse(streamRes.body)
        .filter((f) => f.id !== undefined)
        .map((f) => Number(f.id))
        .sort((a, b) => a - b);
      expect([...new Set(seqs)]).toEqual(seqs);
    } finally {
      await app2.close();
    }
  });

  // ────────────────────────────────────────────────────────────────────────
  // 用例 B · 工具路线（增量②：web_search + MCP 读 + MCP 写 + 失败恢复）
  // ────────────────────────────────────────────────────────────────────────
  it('用例 B：工具路线端到端（web_search + MCP 读 + MCP 写 + search_error/mcp_error 恢复）', async () => {
    const searchRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    let searchFail = false;
    const searchProviderFetch: typeof fetch = async (input, init) => {
      searchRequests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      if (searchFail) {
        return new Response(JSON.stringify({ error: 'search boom' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          query: '北京今天天气',
          results: [{ title: '北京天气', url: 'https://weather.example.com', content: '北京今天晴，23°C。' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const app = await makeApp({ searchProviderFetch });
    try {
      // ── Phase 1：happy path（同一 Generation 内 web_search + MCP 读 + MCP 写，回灌继续）──
      const mcp = createMockMcpServer({
        toolsPages: [{ tools: [GENERIC_QUERY_TOOL, ECHO_WRITE_TOOL] }],
        expectAuth: `Bearer ${MCP_TOKEN}`,
      });
      mcpMock = mcp;
      await mcp.start();
      const toolServer = createScriptedOpenRouterServer([
        { kind: 'tools', tools: [{ name: 'web_search', arguments: { query: '北京今天天气' } }] },
        {
          kind: 'tools',
          tools: [
            { name: 'generic_query', arguments: { query: '任意读取' } },
            { name: 'echo_write', arguments: { data: { note: '写入测试' } } },
          ],
        },
        { kind: 'text', text: '已完成搜索与读写工具调用。' },
      ]);
      orMock = toolServer;
      await toolServer.start();

      const agentA = await seedAgent();
      await seedProfile(agentA.id, '你是檐岚，请尽量调用工具。');
      await seedOpenRouterConfig(agentA.id, toolServer.baseUrl);
      await seedSearchConfig();

      // 注册 fake MCP（HTTP API）+ 发现 + 绑定（6.4/6.5 通道）
      const mcpCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp-servers',
        headers: AUTH,
        payload: { name: `generic-${fakeSlug('mcp')}`, url: mcp.baseUrl, auth_type: 'bearer', auth_token: MCP_TOKEN },
      });
      expect(mcpCreate.statusCode).toBe(201);
      const mcpServerId = (mcpCreate.json() as { mcp_server: { id: string } }).mcp_server.id;
      const mcpRow = await new MCPServerRepository(t.db).findById(mcpServerId);
      expect(mcpRow?.authTokenRef).toBe(`mcp:sk_${mcpServerId}`);
      expect(JSON.stringify(mcpCreate.json())).not.toContain(MCP_TOKEN);

      const refresh = await app.inject({
        method: 'POST',
        url: `/api/v1/mcp-servers/${mcpServerId}/tools/refresh`,
        headers: AUTH,
      });
      expect(refresh.statusCode).toBe(200);
      expect(refresh.json().refresh.status).toBe('connected');
      await new AgentMCPLinkRepository(t.db).create({ agentId: agentA.id, mcpServerId, enabled: 1 });

      const convA = await seedConvWithMessages(agentA.id, ['请搜索并读写一次。']);
      const genA = await postGeneration(app, convA.id);
      expect(genA.statusCode).toBe(202);
      const genAId = (genA.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genAId, 15_000);
      expect((await new GenerationRepository(t.db).findById(genAId))?.status).toBe('completed');

      // 断言 tool_call 行：web_search（结果含 URL）+ generic_query（MCP 读）+ echo_write（MCP 写，结果回写）
      const callsA = await new ToolCallRepository(t.db).listByGeneration(genAId);
      expect(callsA.map((c) => c.toolName).sort()).toEqual(['echo_write', 'generic_query', 'web_search']);
      const wsCall = callsA.find((c) => c.toolName === 'web_search')!;
      expect(wsCall).toMatchObject({ toolKind: 'builtin', status: 'completed' });
      expect((wsCall.result as { results: Array<{ url: string }> }).results[0]?.url).toBe('https://weather.example.com');
      const gqCall = callsA.find((c) => c.toolName === 'generic_query')!;
      expect(gqCall).toMatchObject({ toolKind: 'mcp', mcpServerId, status: 'completed' });
      expect(gqCall.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      const ewCall = callsA.find((c) => c.toolName === 'echo_write')!;
      expect(ewCall).toMatchObject({ toolKind: 'mcp', mcpServerId, status: 'completed' });
      expect(ewCall.result).toMatchObject({ content: [{ type: 'text', text: '{"echoed":{"data":{"note":"写入测试"}}}' }] });

      // fake Tavily 收到搜索请求（Bearer 头不泄漏 Key 之外形态）
      expect(searchRequests).toHaveLength(1);
      expect(searchRequests[0].headers['Authorization']).toBe(`Bearer ${TVLY_KEY}`);

      // SSE 事件序列含 tool 事件 + 终态 completed
      const streamA = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genAId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const eventsA = parseSse(streamA.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(eventsA).toContain('tool.started');
      expect(eventsA).toContain('tool.completed');
      expect(eventsA.at(-1)).toBe('generation.completed');

      // 本地 Message 完整性（工具结果不参与消息落库）
      await assertMessageIntegrity(convA.id);

      // Secret 不入 tool_call / 事件 / SSE
      expect(JSON.stringify(callsA)).not.toContain(MCP_TOKEN);
      expect(JSON.stringify(callsA)).not.toContain(TVLY_KEY);
      expect(JSON.stringify(streamA.body)).not.toContain(MCP_TOKEN);

      // ── Phase 2：search_error（mock search 失败 → web_search 工具级失败，不异常终结）──
      searchFail = true;
      await orMock?.stop();
      const failSearch = createMockOpenRouterServer({
        toolCallScenario: { toolName: 'web_search', finalContent: '搜索失败，我直接回答。' },
      });
      orMock = failSearch;
      await failSearch.start();
      const agentB = await seedAgent();
      await seedProfile(agentB.id, '你是檐岚，请尽量调用工具。');
      await seedOpenRouterConfig(agentB.id, failSearch.baseUrl);
      const convB = await seedConvWithMessages(agentB.id, ['请搜索。']);
      const genB = await postGeneration(app, convB.id);
      expect(genB.statusCode).toBe(202);
      const genBId = (genB.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genBId);
      expect((await new GenerationRepository(t.db).findById(genBId))?.status).toBe('completed');
      const callsB = await new ToolCallRepository(t.db).listByGeneration(genBId);
      const wsFail = callsB.find((c) => c.toolName === 'web_search')!;
      expect(wsFail).toMatchObject({ toolKind: 'builtin', status: 'failed', errorCode: 'search_error' });
      await assertMessageIntegrity(convB.id);
      searchFail = false;

      // ── Phase 3：mcp_error（MCP 断开 → 工具级失败，不异常终结 + Message 零丢失）──
      // 复用 Phase 1 的 mcpServerId（唯一 server 暴露 generic_query/echo_write，避免 6.5 全局同名冲突排除）；
      // 若新建同名工具 server，两个 server 暴露同名工具 → 冲突 fail-closed 从工具集排除 → tool_not_found。
      await orMock?.stop();
      const failMcp = createMockOpenRouterServer({
        toolCallScenario: { toolName: 'generic_query', finalContent: '工具不可用，我直接回答。' },
      });
      orMock = failMcp;
      await failMcp.start();
      const agentC = await seedAgent();
      await seedProfile(agentC.id, '你是檐岚，请尽量调用工具。');
      await seedOpenRouterConfig(agentC.id, failMcp.baseUrl);
      // agentC 绑定到既有 mcpServerId（cached_tools 已在 Phase 1 缓存）
      await new AgentMCPLinkRepository(t.db).create({ agentId: agentC.id, mcpServerId, enabled: 1 });
      // 断开 MCP（tools/call 连接失败 → mcp_error）
      await mcpMock?.stop();
      mcpMock = undefined;

      const convC = await seedConvWithMessages(agentC.id, ['请读取一次。']);
      const genC = await postGeneration(app, convC.id);
      expect(genC.statusCode).toBe(202);
      const genCId = (genC.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genCId);
      expect((await new GenerationRepository(t.db).findById(genCId))?.status).toBe('completed');
      const callsC = await new ToolCallRepository(t.db).listByGeneration(genCId);
      const gqFail = callsC.find((c) => c.toolName === 'generic_query')!;
      expect(gqFail).toMatchObject({ toolKind: 'mcp', mcpServerId, status: 'failed', errorCode: 'mcp_error' });
      await assertMessageIntegrity(convC.id);
    } finally {
      await app.close();
    }
  });

  // ────────────────────────────────────────────────────────────────────────
  // 用例 C · 头像路线
  // ────────────────────────────────────────────────────────────────────────
  it('用例 C：头像路线端到端（上传 → list → set_my_avatar → 当前头像 → 用户不可直设）', async () => {
    const app = await makeApp({ avatarDataDir: tempDir });
    try {
      const agent = await seedAgent();
      await seedProfile(agent.id, '你是檐岚。请列出头像图库并选择一张设置为我的当前头像。');

      // 上传（完整最小 PNG）
      const up = await app.inject({
        method: 'POST',
        url: '/api/v1/avatar-assets',
        headers: AUTH,
        payload: { data_base64: b64(MIN_PNG), original_name: 'a.png', mime_type: 'image/png' },
      });
      expect(up.statusCode).toBe(201);
      const assetId = (up.json() as { avatar_asset: { id: string } }).avatar_asset.id;

      // 列表
      const listRes = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().avatar_assets).toHaveLength(1);
      expect(listRes.json().avatar_assets[0].id).toBe(assetId);

      // 脚本化 server：list_avatar_gallery → set_my_avatar → 文本
      const avatarServer = createScriptedOpenRouterServer([
        { kind: 'tools', tools: [{ name: 'list_avatar_gallery', arguments: {} }] },
        { kind: 'tools', tools: [{ name: 'set_my_avatar', arguments: { avatar_asset_id: assetId } }] },
        { kind: 'text', text: '已为你设置头像。' },
      ]);
      orMock = avatarServer;
      await avatarServer.start();
      await seedOpenRouterConfig(agent.id, avatarServer.baseUrl);

      const conv = await seedConvWithMessages(agent.id, ['请帮我设置头像。']);
      const genRes = await postGeneration(app, conv.id);
      expect(genRes.statusCode).toBe(202);
      const genId = (genRes.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);
      expect((await new GenerationRepository(t.db).findById(genId))?.status).toBe('completed');

      // tool_call 行含 list_avatar_gallery / set_my_avatar（builtin）
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls.map((c) => c.toolName).sort()).toEqual(['list_avatar_gallery', 'set_my_avatar']);
      const listCall = calls.find((c) => c.toolName === 'list_avatar_gallery')!;
      expect(listCall).toMatchObject({ toolKind: 'builtin', status: 'completed' });
      expect((listCall.result as { avatar_assets: Array<{ id: string }> }).avatar_assets).toHaveLength(1);
      const setCall = calls.find((c) => c.toolName === 'set_my_avatar')!;
      expect(setCall).toMatchObject({ toolKind: 'builtin', status: 'completed' });
      expect(setCall.result).toMatchObject({ ok: true, agent_id: agent.id, avatar_asset_id: assetId });

      // 当前头像更新（changed_by='ai'）+ history 落库
      const avatarRes = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}/avatar`, headers: AUTH });
      expect(avatarRes.statusCode).toBe(200);
      expect(avatarRes.json().avatar).toMatchObject({ agent_id: agent.id, avatar_asset_id: assetId, changed_by: 'ai' });
      const history = await new AgentAvatarHistoryRepository(t.db).listByAgent(agent.id);
      expect(history[0]).toMatchObject({ changedBy: 'ai', reason: 'set_my_avatar' });

      // 用户普通设置 API（PATCH /agents/:id/profile user_managed）不能改当前头像（7-3）
      const profileRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { user_managed: { nickname: '测试' } },
      });
      expect(profileRes.statusCode).toBe(200);
      const avatarAfter = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}/avatar`, headers: AUTH });
      expect(avatarAfter.json().avatar).toMatchObject({ avatar_asset_id: assetId, changed_by: 'ai' });

      // 当前头像状态 + history 落库（AgentAvatarStateRepository 直查交叉验证）
      const state = await new AgentAvatarStateRepository(t.db).getByAgent(agent.id);
      expect(state).toMatchObject({ agentId: agent.id, avatarAssetId: assetId, changedBy: 'ai' });

      // Secret 不入事件 / tool_call
      const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
      expect(JSON.stringify(events)).not.toContain(OPENROUTER_KEY);
    } finally {
      await app.close();
    }
  });

  // ────────────────────────────────────────────────────────────────────────
  // 用例 D · External 路线
  // ────────────────────────────────────────────────────────────────────────
  it('用例 D：External 路线端到端（Mock 全链路 + 下线 fail-closed）', async () => {
    const mock = createMockExternalRuntime({ serviceToken: EXTERNAL_TOKEN, defaultScenario: 'normal' });
    extMock = mock;
    await mock.start();
    const app = await makeApp();
    try {
      const agent = await seedAgent();
      await seedProfile(agent.id, '你是檐岚');

      // 注册 External Runtime（token 经 ExternalRuntimeSecretService 加密落库）
      const extRes = await app.inject({
        method: 'POST',
        url: '/api/v1/external-runtimes',
        headers: AUTH,
        payload: { name: 'mock-external', base_url: mock.baseUrl, auth_token: EXTERNAL_TOKEN },
      });
      expect(extRes.statusCode).toBe(201);
      const extBody = extRes.json();
      const extId = (extBody as { external_runtime: { id: string } }).external_runtime.id;
      expect(extBody.external_runtime.auth_token_ref).toMatch(/^external:sk_/);
      expect(JSON.stringify(extBody)).not.toContain(EXTERNAL_TOKEN);

      // runtime_config（runtime_type='external'）
      const rtRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'mock' },
      });
      expect(rtRes.statusCode).toBe(200);
      expect(rtRes.json().runtime_config.runtime_type).toBe('external');

      const conv = await seedConvWithMessages(agent.id, ['M1', 'M2', 'M3']);
      const gen1 = await postGeneration(app, conv.id);
      expect(gen1.statusCode).toBe(202);
      const gen1Id = (gen1.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(gen1Id);

      // SSE 5 事件序列与 openrouter 一致 + usage/status 映射
      const snap1 = await getGeneration(app, gen1Id);
      expect(snap1.statusCode).toBe(200);
      const b1 = snap1.json();
      expect(b1.generation.status).toBe('completed');
      expect(b1.generation.runtime_snapshot.runtime_type).toBe('external');
      expect(b1.generation.runtime_snapshot.auth_token_ref).toMatch(/^external:sk_/);
      expect(b1.generation.runtime_snapshot.base_url).toBe(mock.baseUrl);
      expect(b1.generation.output_messages[0].content).toBe('你好！我是檐岚。');
      expect(b1.generation.usage.accuracy).toBe('official');
      expect(b1.generation.usage.input_tokens).toBe(120);
      expect(b1.generation.error).toBeNull();
      expect(JSON.stringify(snap1.body)).not.toContain(EXTERNAL_TOKEN);

      const stream1 = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen1Id}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events1 = parseSse(stream1.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events1).toEqual([
        'generation.started',
        'message.started',
        'text.delta',
        'message.completed',
        'generation.completed',
      ]);
      expect(JSON.stringify(stream1.body)).not.toContain(EXTERNAL_TOKEN);

      // External 下线（enabled=0 fail-closed）→ generation failed + provider_unconfigured
      const disableRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/external-runtimes/${extId}`,
        headers: AUTH,
        payload: { enabled: false },
      });
      expect(disableRes.statusCode).toBe(200);
      const msgRepo = new MessageRepository(t.db);
      await msgRepo.create({
        conversationId: conv.id,
        conversationSeq: await msgRepo.nextConversationSeq(conv.id),
        authorKind: 'user',
        role: 'user',
        content: 'M4',
        createdAt: new Date(),
      });
      const gen2 = await postGeneration(app, conv.id);
      expect(gen2.statusCode).toBe(202);
      const gen2Id = (gen2.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(gen2Id);

      const snap2 = await getGeneration(app, gen2Id);
      const b2 = snap2.json();
      expect(b2.generation.status).toBe('failed');
      expect(b2.generation.error.code).toBe('provider_unconfigured');
      expect(JSON.stringify(snap2.body)).not.toContain(EXTERNAL_TOKEN);

      const stream2 = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen2Id}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events2 = parseSse(stream2.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events2).toEqual(['generation.error']);
      // 零 outbound：Mock 只收到 gen1 一次 /v1/generate（enabled=0 fail-closed 不发请求）
      expect(mock.runs.size).toBe(1);
      expect(JSON.stringify(stream2.body)).not.toContain(EXTERNAL_TOKEN);
    } finally {
      await app.close();
    }
  });
});
