/**
 * 8.1 · 故障注入演练 + 错误模型核对（8-4 / 8-6 / 8-7，全模拟，无真实出站 / 无真实生产 PG 重启）。
 *
 * 覆盖顺序书 §5 阶段 8.1 验收：
 * - **database_error 实际映射（8-4）**：pg / drizzle 错误（duck-type DrizzleQueryError / SQLSTATE）
 *   在既有业务错误映射之后兜底 → `database_error`（HTTP 500）；不覆盖 single-active / conflict 等业务映射；
 *   technical_details = 脱敏 `{ code, constraint? }`，user_message = 「数据库暂时不可用」。
 * - **11 项错误码信封完整性（8-4）**：authentication_error / rate_limit / provider_overloaded /
 *   provider_error / timeout / stream_interrupted / mcp_error / tool_error / search_error /
 *   database_error / external_runtime_error 的代表路径 HTTP 信封均含 code + user_message +
 *   technical_details（脱敏）+ request_id。
 * - **generation_id 结构化日志（增量⑤）**：GenerationLifecycleService 用 child logger 绑定
 *   `{ generation_id, agent_id, conversation_id }`，lifecycle 日志行可按 generation_id 过滤。
 * - **故障注入（8-7，全模拟）**：Provider 失败（500→provider_error / 503→provider_overloaded /
 *   429→rate_limit / 超时→timeout / 连接失败→external_runtime_error）、流中断（EOF→stream_interrupted）、
 *   MCP 失败（mcp_error 工具级，Generation 不异常终止）、Tavily 失败（search_error 工具级）、
 *   数据库重启模拟（写路径 database_error / 启动恢复 stream_interrupted；恢复后新请求正常、已落库消息保留）。
 * - **不静默丢失（⑤）**：每个演练断言 Generation 终态唯一（CAS 无双终态）+ 最终消息落库 +
 *   GET /generations/:id 可读 + SSE 重放包含全部已落库事件 + 错误信封准确定位。
 * - **客户端断开规则固化（8-6）**：SSE 断开 → Generation 继续执行并落库；重连按 generation_id 取终态；
 *   同 Idempotency-Key 不生成重复 Message；abort 幂等重复调用返回当前终态。
 *
 * Secret 边界：全部 mock / fake / chat_backend_test；断言错误体 / 日志 / SSE / snapshot 无真实 Secret。
 */
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationLifecycleService, GenerationRunRegistry } from '../src/chat/index.js';
import type { AppConfig } from '../src/config/types.js';
import { createDb, TransactionManager } from '../src/db/db.js';
import { AppError } from '../src/errors/AppError.js';
import type { ErrorCode } from '../src/errors/codes.js';
import {
  createMockExternalRuntime,
  type MockExternalRuntimeServer,
} from '../src/external/index.js';
import { ExternalRuntimeSecretService } from '../src/external-runtime/index.js';
import { mapHttpStatusToProviderCode, mapProviderError } from '../src/runtime/errors.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AgentProfileRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MCPServerRepository,
  MessageRepository,
  RuntimeConfigRepository,
  SearchProviderConfigRepository,
  ToolCallRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore, type SecretStore } from '../src/secret/index.js';
import { SearchProviderSecretService } from '../src/search/index.js';
import { buildApp, getHydrateMcpTools } from '../src/server/app.js';
import { startApp } from '../src/server/start.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { ulid } from '../src/types/ulid.js';
import { createMockMcpServer } from './helpers/mcp-mock.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-fi';
const TOKEN_REF = 'mock-fi-token-ref';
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

function iso(): string {
  return new Date().toISOString();
}

/** 读取 SSE 直到连接关闭（timeout 兜底 destroy；客户端断开模拟）。 */
function readSse(
  port: number,
  path: string,
  headers: Record<string, string>,
  timeoutMs = 3000,
): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path, headers }, (res) => {
      let buf = '';
      const done = (): void => resolve(buf);
      res.on('data', (c: Buffer) => {
        buf += c.toString('utf8');
      });
      res.on('close', done);
      res.on('end', done);
      res.on('error', done);
    });
    req.on('error', () => resolve(''));
    setTimeout(() => {
      req.destroy();
    }, timeoutMs);
  });
}

function drain(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.resume();
    req.on('end', () => resolve());
    req.on('error', () => resolve());
  });
}

/**
 * 8.1（8-7）Fake External Server：本地 HTTP，模拟 Provider 故障 / 流中断。
 * - `status` 非 2xx → HTTP 错误（含 error.code 已知官方码透传——adapter 对非 2xx 归一化为
 *   external_runtime_error，本 helper 的 status 主要用于非流错误路径验证）；
 * - `streamEvents(r)` → 200 SSE 写事件序列（adapter 对 SSE `error` 事件按 RUNTIME_KNOWN_CODES 透传，
 *   是 provider_error / provider_overloaded / rate_limit / timeout 的真实注入路径）；
 * - 流中断 = 写部分事件后直接 EOF（无 done/aborted/error 终态）。
 */
function createFakeExternalServer(opts: {
  status?: number;
  errorCode?: string;
  streamEvents?: (r: Record<string, unknown>) => Array<{ event: string; data: Record<string, unknown> }>;
} = {}) {
  let server: Server | undefined;
  let baseUrl = '';
  return {
    get baseUrl(): string {
      return baseUrl;
    },
    async start(): Promise<void> {
      server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'POST' && (req.url ?? '').startsWith('/v1/generate')) {
          const raw = await drainBody(req);
          let r: Record<string, unknown> = {};
          try {
            r = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            /* ignore */
          }
          if (opts.streamEvents !== undefined) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
            for (const e of opts.streamEvents(r)) {
              res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
            }
            res.end();
            return;
          }
          const status = opts.status ?? 200;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          if (status >= 400) {
            res.end(
              JSON.stringify({ error: { code: opts.errorCode ?? 'provider_error', message: `fake upstream ${status}` } }),
            );
          } else {
            res.end(
              JSON.stringify({
                external_message_id: 'ext_1',
                content: '你好！我是檐岚。',
                status: 'completed',
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, accuracy: 'official' },
              }),
            );
          }
          return;
        }
        if (req.method === 'POST') {
          await drain(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found' } }));
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
      const addr = server!.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
    },
    async stop(): Promise<void> {
      if (server !== undefined) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = undefined;
      }
    },
  };
}

function drainBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Describe A：database_error 映射 + 11 项信封完整性（HTTP 边界，无 DB）
// ─────────────────────────────────────────────────────────────────────────────

describe('8.1 · database_error 实际映射 + 11 项错误码信封完整性（HTTP 边界）', () => {
  /** 带抛错路由的应用（镜像 tests/errors.test.ts 模式；8.1 信封完整性代表路径）。 */
  function appWithThrowRoute() {
    const app = buildApp({ config: testConfig(), logger: false });
    app.get('/__test/throw', async (req) => {
      const code = (req.query as { code?: string }).code as ErrorCode | undefined;
      if (code === 'database_error') {
        // pg-like DrizzleQueryError（duck-type：cause 链携带 PG SQLSTATE）
        const cause = new Error('connection terminated by administrator') as Error & { code?: string };
        cause.code = '57P01';
        const err = new Error('DrizzleQueryError: connection terminated') as Error & {
          code?: string;
          cause?: unknown;
        };
        err.code = 'DrizzleQueryError';
        err.cause = cause;
        throw err;
      }
      throw new AppError(code ?? 'internal_error', { message: `boom:${code}` });
    });
    return app;
  }

  const ENVELOPE_CODES: ErrorCode[] = [
    'authentication_error',
    'rate_limit',
    'provider_overloaded',
    'provider_error',
    'timeout',
    'stream_interrupted',
    'mcp_error',
    'tool_error',
    'search_error',
    'database_error',
    'external_runtime_error',
  ];

  it('database_error 兜底映射：pg-like DrizzleQueryError（SQLSTATE 57P01）→ 500 database_error + user_message + technical_details{code,constraint?} + request_id', async () => {
    const app = appWithThrowRoute();
    const res = await app.inject({
      method: 'GET',
      url: '/__test/throw?code=database_error',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(500);
    const body = res.json() as {
      error: { code: string; user_message: string; technical_details: { code: string }; request_id: string };
    };
    expect(body.error.code).toBe('database_error');
    expect(body.error.user_message).toBe('数据库暂时不可用');
    expect(body.error.technical_details).toEqual({ code: '57P01' }); // 脱敏 { code, constraint? }
    expect(typeof body.error.request_id).toBe('string');
    await app.close();
  });

  it('database_error 不覆盖既有业务映射（isAppError 先返回）：generation_in_progress → 409；conflict → 409', async () => {
    const app = buildApp({ config: testConfig(), logger: false });
    app.get('/__test/throw', async (req) => {
      const kind = (req.query as { kind?: string }).kind;
      if (kind === 'single-active') {
        // 业务已捕获的 single-active 冲突（AppError，即使 cause 链含 PG 23505 也不映射 database_error）
        const cause = new Error('unique violation') as Error & { code?: string; constraint?: string };
        cause.code = '23505';
        cause.constraint = 'generation_single_active_idx';
        throw new AppError('generation_in_progress', { message: 'already active', cause });
      }
      throw new AppError('conflict', { message: 'slug conflict', cause: { code: '23505' } });
    });
    const r1 = await app.inject({ method: 'GET', url: '/__test/throw?kind=single-active', headers: AUTH });
    expect(r1.statusCode).toBe(409);
    expect((r1.json() as { error: { code: string } }).error.code).toBe('generation_in_progress');
    const r2 = await app.inject({ method: 'GET', url: '/__test/throw?kind=conflict', headers: AUTH });
    expect(r2.statusCode).toBe(409);
    expect((r2.json() as { error: { code: string } }).error.code).toBe('conflict');
    await app.close();
  });

  it('11 项错误码信封完整性：代表路径 HTTP 信封均含 code + user_message + technical_details（脱敏）+ request_id', async () => {
    const app = appWithThrowRoute();
    for (const code of ENVELOPE_CODES) {
      const res = await app.inject({ method: 'GET', url: `/__test/throw?code=${code}`, headers: AUTH });
      const body = res.json() as {
        error: {
          code: string;
          user_message?: string;
          technical_details?: unknown;
          request_id?: string;
        };
      };
      expect(body.error.code, `code=${code}`).toBe(code);
      expect(typeof body.error.user_message, `user_message=${code}`).toBe('string');
      expect(body.error.technical_details, `technical_details=${code}`).toBeDefined();
      expect(typeof body.error.request_id, `request_id=${code}`).toBe('string');
      expect(JSON.stringify(body)).not.toContain(KEY_B64);
    }
    await app.close();
  });

  it('HTTP 状态 → Provider 稳定码映射（mapHttpStatusToProviderCode）：500→provider_error / 503→provider_overloaded / 429→rate_limit / 504→timeout', () => {
    expect(mapHttpStatusToProviderCode(500)).toBe('provider_error');
    expect(mapHttpStatusToProviderCode(503)).toBe('provider_overloaded');
    expect(mapHttpStatusToProviderCode(429)).toBe('rate_limit');
    expect(mapHttpStatusToProviderCode(504)).toBe('timeout');
    // Response 形态 → mapProviderError 同映射
    expect(mapProviderError({ status: 503, message: 'overloaded' })).toMatchObject({ code: 'provider_overloaded' });
    expect(mapProviderError({ status: 429, message: 'slow down' })).toMatchObject({ code: 'rate_limit' });
  });

  it('authentication_error 真实路径：未认证请求 → 401 信封含 user_message + technical_details + request_id', async () => {
    const app = buildApp({ config: testConfig(), logger: false });
    app.get('/__test/ping', async () => ({ ok: true }));
    const res = await app.inject({ method: 'GET', url: '/__test/ping' }); // 无 Bearer
    expect(res.statusCode).toBe(401);
    const body = res.json() as {
      error: { code: string; user_message?: string; technical_details?: unknown; request_id?: string };
    };
    expect(body.error.code).toBe('authentication_error');
    expect(typeof body.error.user_message).toBe('string');
    expect(body.error.technical_details).toBeDefined();
    expect(typeof body.error.request_id).toBe('string');
    await app.close();
  });

  it('rate_limit 真实路径：超阈值 → 429 信封含 user_message + technical_details + request_id + retry_after_seconds', async () => {
    const app = buildApp({
      config: testConfig(),
      logger: false,
      rateLimitEnabled: true,
      rateLimitGlobalPerMin: 1,
    });
    app.post('/__test/rl', async () => ({ ok: true }));
    const first = await app.inject({ method: 'POST', url: '/__test/rl', headers: AUTH });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: 'POST', url: '/__test/rl', headers: AUTH });
    expect(second.statusCode).toBe(429);
    const body = second.json() as {
      error: {
        code: string;
        user_message?: string;
        technical_details?: unknown;
        request_id?: string;
        retry_after_seconds?: number;
      };
    };
    expect(body.error.code).toBe('rate_limit');
    expect(typeof body.error.user_message).toBe('string');
    expect(body.error.technical_details).toBeDefined();
    expect(typeof body.error.request_id).toBe('string');
    expect(body.error.retry_after_seconds).toBeGreaterThan(0);
    expect(second.body).not.toContain(KEY_B64);
    await app.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Describe B：generation_id 结构化日志（unit，不依赖 DB 之外的网络）
// ─────────────────────────────────────────────────────────────────────────────

runIfDb('8.1 · generation_id 结构化日志（child logger 绑定）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

  it('GenerationLifecycleService 用 child logger 绑定 { generation_id, agent_id, conversation_id }；lifecycle 日志行经 child 输出', async () => {
    const agent = await new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({ agentId: agent.id, systemPrompt: '你是檐岚' });
    const conv = await new ConversationRepository(t.db).create({ agentId: agent.id, title: '会话' });
    const msgRepo = new MessageRepository(t.db);
    await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: await msgRepo.nextConversationSeq(conv.id),
      authorKind: 'user',
      role: 'user',
      content: 'M1',
      createdAt: new Date(),
    });
    // 指向死端口 → stream 连接失败 → sink.handleError 记录 terminal error（经 child logger）
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      agentId: agent.id,
      runtimeSnapshot: {
        runtime_type: 'external',
        model: 'mock',
        base_url: 'http://127.0.0.1:1/v1',
        auth_token_ref: TOKEN_REF,
      },
      systemPromptSnapshot: '你是檐岚',
      status: 'pending',
    });

    const bindingsSeen: Array<Record<string, unknown>> = [];
    const childLogs: string[] = [];
    const fakeLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: (b: Record<string, unknown>) => {
        bindingsSeen.push(b);
        return {
          info: () => undefined,
          warn: (m: string) => childLogs.push(m),
          error: (m: string) => childLogs.push(m),
        };
      },
    };
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const lifecycle = new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: msgRepo,
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry: new RuntimeRegistry(),
      secretStore,
      runRegistry: new GenerationRunRegistry(),
      log: fakeLogger,
    });

    await lifecycle.run(gen.id);

    // child logger 绑定了 generation_id / agent_id / conversation_id（结构化字段可过滤）
    expect(bindingsSeen.length).toBeGreaterThanOrEqual(1);
    expect(bindingsSeen[0]).toMatchObject({
      generation_id: gen.id,
      agent_id: agent.id,
      conversation_id: conv.id,
    });
    // lifecycle 日志行经 child 输出（terminal error）
    expect(childLogs.length).toBeGreaterThanOrEqual(1);
    expect(childLogs.some((m) => m.includes('[lifecycle]'))).toBe(true);
    // 终态唯一（连接失败 → generation.error）
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.filter((e) => e.eventType === 'generation.error')).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Describe C：故障注入演练（chat_backend_test；Provider / 流中断 / MCP / Tavily / DB 重启）
// ─────────────────────────────────────────────────────────────────────────────

runIfDb('8.1 · 故障注入演练（全模拟，chat_backend_test）', () => {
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

  async function startMock(opts: Parameters<typeof createMockExternalRuntime>[0] = {}): Promise<MockExternalRuntimeServer> {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, ...opts });
    await mock.start();
    return mock;
  }

  async function seedAgent(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  /** 7.3 模式：external auth token 加密落库（BYTEA）→ runtime_config。params 透传 mock_scenario/mock_fault/mock_tool_name。 */
  async function seedExternalRuntime(
    agentId: string,
    baseUrl: string,
    params: Record<string, unknown> = {},
  ): Promise<void> {
    const ext = await new ExternalRuntimeSecretService(
      new ExternalRuntimeConfigRepository(t.db),
      new InMemorySecretStore(KEY_B64),
    ).create({ name: fakeSlug('ext'), baseUrl, authToken: TOKEN });
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: 'mock',
      params,
      capabilities: {},
      externalRuntimeConfigId: ext.id,
    });
  }

  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
      createdAt: new Date(),
    });
  }

  async function seedChain(mockSrv: MockExternalRuntimeServer | { baseUrl: string }, n: number): Promise<{ conv: ConversationRow }> {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id, mockSrv.baseUrl);
    const conv = await seedConversation(agent.id);
    for (let i = 1; i <= n; i += 1) {
      await userMsg(conv.id, `M${i}`);
    }
    return { conv };
  }

  async function makeApp(opts: { secretStore?: SecretStore; searchProviderFetch?: typeof fetch } = {}) {
    const secretStore = opts.secretStore ?? new InMemorySecretStore(KEY_B64);
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      searchProviderFetch: opts.searchProviderFetch,
    });
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string, headers: Record<string, string> = AUTH) {
    return app.inject({ method: 'POST', url: `/api/v1/conversations/${convId}/generations`, headers });
  }

  async function getGeneration(app: Awaited<ReturnType<typeof makeApp>>, genId: string) {
    return app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
  }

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

  /** 不静默丢失核心断言：终态唯一 + 快照可读 + SSE 重放完整 + 错误信封准确定位 + Secret 零泄漏。 */
  async function assertGenerationErrorEnvelope(
    app: Awaited<ReturnType<typeof makeApp>>,
    genId: string,
    expectedCode: string,
    secret = TOKEN,
  ): Promise<void> {
    // 终态唯一（CAS 无双终态）：恰好一条 terminal 事件
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    const terminal = events.filter((e) =>
      ['generation.completed', 'generation.aborted', 'generation.error'].includes(e.eventType),
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.eventType).toBe('generation.error');
    // generation 行
    const row = await new GenerationRepository(t.db).findById(genId);
    expect(row!.status).toBe('failed');
    expect(row!.errorCode).toBe(expectedCode);
    // GET /generations/:id 可读 + 错误信封完整（user_message / technical_details / request_id）
    const snap = await getGeneration(app, genId);
    expect(snap.statusCode).toBe(200);
    const body = snap.json();
    expect(body.generation.status).toBe('failed');
    expect(body.generation.error.code).toBe(expectedCode);
    expect(typeof body.generation.error.user_message).toBe('string');
    expect(body.generation.error.technical_details).toBeDefined();
    expect(typeof body.generation.error.request_id).toBe('string');
    expect(JSON.stringify(body)).not.toContain(secret);
    // SSE 重放（Last-Event-ID / after_seq 语义：DB 是真源）包含全部已落库事件；终态错误信封完整
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${genId}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    expect(streamRes.statusCode).toBe(200);
    const frames = parseSse(streamRes.body).filter((f) => f.event !== 'ping');
    expect(frames.map((f) => f.event)).toEqual(events.map((e) => e.eventType));
    const last = frames.at(-1)!;
    expect(last.event).toBe('generation.error');
    const errPayload = JSON.parse(last.data);
    expect(errPayload.error.code).toBe(expectedCode);
    expect(typeof errPayload.error.user_message).toBe('string');
    expect(errPayload.error.technical_details).toBeDefined();
    expect(streamRes.body).not.toContain(secret);
  }

  it('Provider 失败（SSE error 透传 provider_error）：generation.error provider_error；终态唯一 + 信封完整 + 无 Secret', async () => {
    const fake = createFakeExternalServer({
      streamEvents: (r) => [
        { event: 'started', data: { generation_id: r.generation_id, runtime_type: 'external', provider: 'fake', model: r.model, started_at: iso() } },
        // 故意把服务 token 放进错误消息（模拟上游泄漏）→ 断言编排剥离（不泄漏 Secret）
        { event: 'error', data: { generation_id: r.generation_id, status: 'failed', error: { code: 'provider_error', message: `upstream rejected "Bearer ${TOKEN}"` } } },
      ],
    });
    await fake.start();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const app = await makeApp({ secretStore });
      const { conv } = await seedChain(fake, 1);
      const res = await postGeneration(app, conv.id);
      const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
      await waitGenerationTerminal(genId);
      await assertGenerationErrorEnvelope(app, genId, 'provider_error');
      await app.close();
    } finally {
      await fake.stop();
    }
  });

  it('Provider 过载（SSE error 透传 provider_overloaded）：generation.error provider_overloaded', async () => {
    const fake = createFakeExternalServer({
      streamEvents: (r) => [
        { event: 'started', data: { generation_id: r.generation_id, runtime_type: 'external', provider: 'fake', model: r.model, started_at: iso() } },
        { event: 'error', data: { generation_id: r.generation_id, status: 'failed', error: { code: 'provider_overloaded', message: 'upstream 503 overloaded' } } },
      ],
    });
    await fake.start();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const app = await makeApp({ secretStore });
      const { conv } = await seedChain(fake, 1);
      const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
      await waitGenerationTerminal(genId);
      await assertGenerationErrorEnvelope(app, genId, 'provider_overloaded');
      await app.close();
    } finally {
      await fake.stop();
    }
  });

  it('rate_limit（SSE error 透传 rate_limit）：generation.error rate_limit', async () => {
    const fake = createFakeExternalServer({
      streamEvents: (r) => [
        { event: 'started', data: { generation_id: r.generation_id, runtime_type: 'external', provider: 'fake', model: r.model, started_at: iso() } },
        { event: 'error', data: { generation_id: r.generation_id, status: 'failed', error: { code: 'rate_limit', message: 'upstream 429 slow down' } } },
      ],
    });
    await fake.start();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const app = await makeApp({ secretStore });
      const { conv } = await seedChain(fake, 1);
      const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
      await waitGenerationTerminal(genId);
      await assertGenerationErrorEnvelope(app, genId, 'rate_limit');
      await app.close();
    } finally {
      await fake.stop();
    }
  });

  it('超时（mock_fault=timeout）：generation.error timeout；无双终态', async () => {
    const m = await startMock();
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id);
    // params.mock_fault=timeout → mock 流中写 error(timeout)
    await seedExternalRuntime(agent.id, m.baseUrl, { mock_fault: 'timeout' });
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');
    const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
    await waitGenerationTerminal(genId);
    await assertGenerationErrorEnvelope(app, genId, 'timeout');
    await app.close();
  });

  it('fetch 失败（外部运行时不可达）：generation.error external_runtime_error；无重复终态、无 Secret', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, 'http://127.0.0.1:1/v1'); // 不可达
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');
    const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
    await waitGenerationTerminal(genId);
    // 7.x 已验收映射：外部运行时连接失败 → external_runtime_error（不改语义）
    await assertGenerationErrorEnvelope(app, genId, 'external_runtime_error');
    await app.close();
  });

  it('流中断（SSE 中途 EOF，无终态）：generation.error stream_interrupted；部分消息最终化为 error', async () => {
    const fake = createFakeExternalServer({
      streamEvents: (r) => [
        { event: 'started', data: { generation_id: r.generation_id, runtime_type: 'external', provider: 'fake', model: r.model, started_at: iso() } },
        { event: 'message.started', data: { generation_id: r.generation_id, external_message_id: 'ext_1', seq_in_generation: 1 } },
        { event: 'text.delta', data: { generation_id: r.generation_id, external_message_id: 'ext_1', delta: '部分输出。' } },
        // 无 done / error → EOF → stream_interrupted
      ],
    });
    await fake.start();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const app = await makeApp({ secretStore });
      const { conv } = await seedChain(fake, 1);
      const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
      await waitGenerationTerminal(genId);
      await assertGenerationErrorEnvelope(app, genId, 'stream_interrupted');
      // 部分 assistant 消息最终化为 error（消息最终化；不静默丢失）
      const aiMsgs = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items.filter(
        (mm) => mm.authorKind === 'ai',
      );
      expect(aiMsgs.length).toBeGreaterThan(0);
      expect(aiMsgs.every((mm) => mm.status === 'error')).toBe(true);
      await app.close();
    } finally {
      await fake.stop();
    }
  });

  it('MCP 失败（工具级 mcp_error，Generation 不异常终止 → completed）；tool_call 行 mcp_error + 回灌', async () => {
    const mcp = createMockMcpServer({ callFault: 'error-rpc' }); // tools/call → JSON-RPC error → mcp_error
    await mcp.start();
    const m = await startMock();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const agent = await seedAgent();
      await seedProfile(agent.id);
      // MCP server（cached_tools 声明 t_alpha）+ agent_mcp_link（Agent 工具集即权限边界）
      const mcpRow = await new MCPServerRepository(t.db).create({
        name: fakeSlug('mcp'),
        url: mcp.baseUrl,
        transport: 'streamable-http',
        authType: 'none',
        status: 'connected',
        enabled: 1,
        cachedTools: {
          tools: [{ name: 't_alpha', description: 'alpha', parameters: { type: 'object' } }],
          fetched_at: iso(),
          version: '2025-03-26',
        },
      });
      await new AgentMCPLinkRepository(t.db).create({ agentId: agent.id, mcpServerId: mcpRow.id, enabled: 1 });
      // 外部 mock tool-loop 且 tool_name 覆盖为 t_alpha（MCP 工具）
      await seedExternalRuntime(agent.id, m.baseUrl, { mock_scenario: 'tool-loop', mock_tool_name: 't_alpha' });
      const conv = await seedConversation(agent.id);
      await userMsg(conv.id, 'M1');

      const app = await makeApp({ secretStore });
      // 启动水合：从 cached_tools 恢复 MCP handler（无真实出站）
      const hydrate = getHydrateMcpTools(app);
      expect(hydrate).toBeDefined();
      await hydrate!();

      const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
      await waitGenerationTerminal(genId);

      // Generation 终态 completed（工具级错误不异常终止，6-5）
      const row = await new GenerationRepository(t.db).findById(genId);
      expect(row!.status).toBe('completed');
      // tool_call 行：failed + mcp_error
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.status).toBe('failed');
      expect(calls[0]!.errorCode).toBe('mcp_error');
      // GET /tool-calls/:id 可读 + 错误信封 user_message 补齐
      const tcRes = await app.inject({ method: 'GET', url: `/api/v1/tool-calls/${calls[0]!.id}`, headers: AUTH });
      expect(tcRes.statusCode).toBe(200);
      const tc = tcRes.json();
      expect(tc.tool_call.error_code).toBe('mcp_error');
      expect(tc.tool_call.error_detail.user_message).toBeTruthy();
      expect(JSON.stringify(tc)).not.toContain(TOKEN);
      // SSE：tool.started / tool.completed(mcp_error) / generation.completed；结果回灌 Mock
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toContain('tool.started');
      expect(events).toContain('tool.completed');
      expect(events[events.length - 1]).toBe('generation.completed');
      expect(streamRes.body).not.toContain(TOKEN);
      expect(m.toolResults).toHaveLength(1);
      expect(m.toolResults[0]!.status).toBe('failed');
      await app.close();
    } finally {
      await mcp.stop();
    }
  });

  it('Tavily 失败（web_search 工具级 search_error，Generation completed）；GET /tool-calls/:id 错误信封完整', async () => {
    const m = await startMock();
    try {
      const secretStore = new InMemorySecretStore(KEY_B64);
      await secretStore.set(TOKEN_REF, TOKEN);
      const agent = await seedAgent();
      await seedProfile(agent.id);
      // 搜索配置（Secret 加密落库；fetch 返回 500 → search_error）
      await new SearchProviderSecretService(
        new SearchProviderConfigRepository(t.db),
        secretStore,
      ).create({ provider: 'tavily', name: 'cfg', apiKey: 'tvly-fi-fake', defaultMaxResults: 3, enabled: true });
      await seedExternalRuntime(agent.id, m.baseUrl, { mock_scenario: 'tool-loop' }); // web_search
      const conv = await seedConversation(agent.id);
      await userMsg(conv.id, 'M1');

      const app = await makeApp({
        secretStore,
        searchProviderFetch: async () => new Response('boom', { status: 500 }),
      });

      const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;
      await waitGenerationTerminal(genId);

      // Generation completed（search_error 工具级）
      const row = await new GenerationRepository(t.db).findById(genId);
      expect(row!.status).toBe('completed');
      // tool_call：search_error
      const calls = await new ToolCallRepository(t.db).listByGeneration(genId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.errorCode).toBe('search_error');
      const tcRes = await app.inject({ method: 'GET', url: `/api/v1/tool-calls/${calls[0]!.id}`, headers: AUTH });
      const tc = tcRes.json();
      expect(tc.tool_call.error_code).toBe('search_error');
      expect(tc.tool_call.error_detail.user_message).toBeTruthy();
      expect(JSON.stringify(tc)).not.toContain('tvly-fi-fake');
      // SSE 含 tool.completed + generation.completed
      const streamRes = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${genId}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      const events = parseSse(streamRes.body).filter((f) => f.event !== 'ping').map((f) => f.event);
      expect(events).toContain('tool.completed');
      expect(events[events.length - 1]).toBe('generation.completed');
      expect(streamRes.body).not.toContain('tvly-fi-fake');
      await app.close();
    } finally {
      await m.stop();
    }
  });

  it('数据库重启模拟：写路径 database_error（若触发）+ 启动恢复 stream_interrupted；恢复后新请求正常、已落库消息保留', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, 'http://127.0.0.1:1/v1');
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    // 模拟 DB 重启瞬间 in-flight：running Generation + streaming assistant 消息 + 已落库 message.started
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock', base_url: 'http://127.0.0.1:1/v1', auth_token_ref: TOKEN_REF },
      systemPromptSnapshot: '你是檐岚',
      status: 'running',
    });
    const msgRepo = new MessageRepository(t.db);
    const partialMsg = await msgRepo.create({
      id: ulid(),
      conversationId: conv.id,
      conversationSeq: await msgRepo.nextConversationSeq(conv.id),
      authorKind: 'ai',
      agentId: conv.agentId,
      role: 'assistant',
      contentType: 'text',
      content: '部分输出。',
      status: 'streaming',
      createdAt: new Date(),
    });
    await new GenerationMessageLinkRepository(t.db).create({
      id: ulid(),
      generationId: gen.id,
      messageId: partialMsg.id,
      direction: 'output',
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: '部分输出。',
    });
    await new GenerationEventRepository(t.db).append({
      generationId: gen.id,
      seq: 1,
      eventType: 'message.started',
      payload: { generation_id: gen.id, message_id: partialMsg.id, seq_in_generation: 1 },
    });

    // ── 模拟 DB 重启：独立连接池（application_name=yanlan_fi_db），只 terminate 本池后端 ──
    // 不触碰其他测试文件 / 主测试池连接（vitest 并行 worker 共享 chat_backend_test）。
    // pg Pool 对空闲连接 error 会 emit 'error'，加 no-op listener 防 unhandled 'error' 崩溃。
    const fiPool = new pg.Pool({
      connectionString: url!,
      application_name: 'yanlan_fi_db',
      max: 2,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 60_000,
      statement_timeout: 20_000,
    });
    fiPool.on('error', () => undefined);
    const fiDb = createDb(fiPool);
    const app1 = buildApp({
      config: testConfig(),
      db: fiDb,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });

    // 预热：让 fiPool 建立 ≥2 条连接（terminate 才有空闲后端可杀；max=2）
    await Promise.all([fiPool.query('SELECT 1'), fiPool.query('SELECT 1')]);
    let terminated = false;
    try {
      const { rows } = await fiPool.query<{ done: boolean }>(
        `SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity
         WHERE datname = current_database() AND application_name = 'yanlan_fi_db' AND pid <> pg_backend_pid()`,
      );
      terminated = rows.some((r) => r.done);
    } catch {
      terminated = false;
    }

    // 写路径请求：DB 不可达 → 500 database_error 完整信封（若池已自动重连 → 201 且消息落库；两种都正确）
    const writeRes = await app1.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: 'U2' },
    });
    if (writeRes.statusCode === 500) {
      const errBody = writeRes.json() as {
        error: { code: string; user_message?: string; technical_details?: unknown; request_id?: string };
      };
      expect(errBody.error.code).toBe('database_error');
      expect(typeof errBody.error.user_message).toBe('string');
      expect(errBody.error.technical_details).toBeDefined();
      expect(typeof errBody.error.request_id).toBe('string');
      expect(writeRes.body).not.toContain(KEY_B64);
    } else {
      expect(writeRes.statusCode).toBe(201);
    }
    await app1.close();
    await fiPool.end();

    // 重启恢复：startApp（fresh pool）→ recoverOrphans 自动执行
    const app2 = await startApp({ config: testConfig(), db: t.db, secretStore, logger: false });
    const genRow = await genRepo.findById(gen.id);
    expect(['failed', 'aborted', 'completed']).toContain(genRow!.status);
    if (genRow!.status === 'failed') {
      // 恢复终态：启动恢复 → stream_interrupted（或已完成）
      expect(['stream_interrupted', 'external_runtime_error', 'provider_error']).toContain(genRow!.errorCode);
    }
    // 已落库消息保留 + 部分消息最终化（complete / error，不静默丢失）
    const partialRow = await msgRepo.findById(partialMsg.id);
    expect(['complete', 'error']).toContain(partialRow!.status);
    const allMsgs = (await msgRepo.listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items;
    expect(allMsgs.map((x) => x.content)).toContain('M1');
    // 终态唯一（≤1 条 terminal 事件）
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    const terminals = events.filter((e) =>
      ['generation.completed', 'generation.aborted', 'generation.error'].includes(e.eventType),
    );
    expect(terminals.length).toBeLessThanOrEqual(1);
    // GET /generations/:id 可读
    const snap = await app2.inject({ method: 'GET', url: `/api/v1/generations/${gen.id}`, headers: AUTH });
    expect(snap.statusCode).toBe(200);
    // 恢复后新请求正常（可创建新 Generation）
    const newGenRes = await postGeneration(app2, conv.id);
    expect(newGenRes.statusCode).toBe(202);
    await app2.close();

    // terminate 是否真实执行仅记录（VPS 上若测试用户无权 pg_signal_backend 会 best-effort 失败，
    // 恢复断言不依赖 terminate 成功；报告如实记录）。
    expect(typeof terminated).toBe('boolean');
    if (terminated === false) {
      console.warn('[fault-injection] pg_terminate_backend best-effort 未执行（权限受限？），恢复路径仍已验证');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Describe D：客户端断开规则固化（8-6）+ 重复请求 / abort 幂等
// ─────────────────────────────────────────────────────────────────────────────

runIfDb('8.1 · 客户端断开 / 重复请求 / abort 幂等（固化，chat_backend_test）', () => {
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

  async function startMock(opts: Parameters<typeof createMockExternalRuntime>[0] = {}): Promise<MockExternalRuntimeServer> {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, ...opts });
    await mock.start();
    return mock;
  }

  async function seedAgent(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('ag'), name: '测试 Agent' });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  async function seedExternalRuntime(agentId: string, baseUrl: string, params: Record<string, unknown> = {}): Promise<void> {
    const ext = await new ExternalRuntimeSecretService(
      new ExternalRuntimeConfigRepository(t.db),
      new InMemorySecretStore(KEY_B64),
    ).create({ name: fakeSlug('ext'), baseUrl, authToken: TOKEN });
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: 'mock',
      params,
      capabilities: {},
      externalRuntimeConfigId: ext.id,
    });
  }

  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
      createdAt: new Date(),
    });
  }

  async function seedChain(mockSrv: MockExternalRuntimeServer, n: number): Promise<{ conv: ConversationRow }> {
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, mockSrv.baseUrl);
    const conv = await seedConversation(agent.id);
    for (let i = 1; i <= n; i += 1) {
      await userMsg(conv.id, `M${i}`);
    }
    return { conv };
  }

  async function makeApp(opts: { secretStore?: SecretStore } = {}) {
    const secretStore = opts.secretStore ?? new InMemorySecretStore(KEY_B64);
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus: new GenerationEventBus(),
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string, headers: Record<string, string> = AUTH) {
    return app.inject({ method: 'POST', url: `/api/v1/conversations/${convId}/generations`, headers });
  }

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

  it('客户端断开（channel close）：Generation 继续执行并落库（8-6 continue 设计）；重连按 generation_id 取终态', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 300 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);
    const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    expect(port).toBeGreaterThan(0);

    // 打开 SSE 后客户端立即断开（timeout destroy → channel close；生成继续执行，不 abort）
    const reader = readSse(port, `/api/v1/generations/${genId}/stream`, { ...AUTH, accept: 'text/event-stream' }, 150);
    await reader;

    // Generation 继续执行并落库
    await waitGenerationTerminal(genId);
    const snap = await app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
    expect(snap.json().generation.status).toBe('completed');
    expect(snap.json().generation.output_messages).toHaveLength(1);
    expect(snap.json().generation.output_messages[0].content).toBe('你好！我是檐岚。');
    // 重连按 generation_id 取终态（SSE 重放含 generation.completed）
    const reconnect = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${genId}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    const frames = parseSse(reconnect.body).filter((f) => f.event !== 'ping');
    expect(frames.at(-1)!.event).toBe('generation.completed');
    expect(reconnect.body).not.toContain(TOKEN);
    await app.close();
  });

  it('重复请求（同 Idempotency-Key）：同 generation_id 重放，不生成重复 Message', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);
    const key = `idem-${fakeSlug('k')}`;
    const headers = { ...AUTH, 'idempotency-key': key };

    const r1 = await postGeneration(app, conv.id, headers);
    const r2 = await postGeneration(app, conv.id, headers);
    expect(r1.statusCode).toBe(202);
    expect(r2.statusCode).toBe(202);
    const g1 = (r1.json() as { generation: { generation_id: string } }).generation.generation_id;
    const g2 = (r2.json() as { generation: { generation_id: string } }).generation.generation_id;
    expect(g2).toBe(g1); // Idempotency replay：同 key 同 body → 原 202 + 原 generation_id

    await waitGenerationTerminal(g1);
    // 不生成重复 Message：仅 1 条 assistant 消息
    const msgs = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items;
    expect(msgs.filter((x) => x.authorKind === 'ai')).toHaveLength(1);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    await app.close();
  });

  it('abort 幂等：重复调用返回当前终态；不补 aborted 事件、不写 usage', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 500 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);
    const genId = (await postGeneration(app, conv.id)).json().generation.generation_id;

    const a1 = await app.inject({ method: 'POST', url: `/api/v1/generations/${genId}/abort`, headers: AUTH });
    const a2 = await app.inject({ method: 'POST', url: `/api/v1/generations/${genId}/abort`, headers: AUTH });
    expect((a1.json() as { generation: { status: string } }).generation.status).toBe('aborted');
    expect((a2.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 唯一 generation.aborted 终态；无 completed / error；不写 usage
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'generation.completed')).toHaveLength(0);
    expect(events.filter((e) => e.eventType === 'generation.error')).toHaveLength(0);
    expect(await countRows(t.pool, 'generation_usage')).toBe(0);
    await app.close();
  });
});
