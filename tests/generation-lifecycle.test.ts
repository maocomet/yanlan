import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import type { GenerationCompletedPayload } from '../src/events/types.js';
import {
  createMockExternalRuntime,
  type MockExternalRuntimeServer,
} from '../src/external/index.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore, type SecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { startApp } from '../src/server/start.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { GenerationLifecycleService, GenerationRunRegistry } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.4 Generation 生命周期编排（chat_backend_test）：
 * pending → running → streaming → 终态；Mock External Runtime 端到端 Chat Core 主链路；
 * SSE 实时接线（无缝衔接：先订阅取 high-water mark → 重放 → live）；assistant 落库 + output link +
 * generation_usage 落库（与 generation_event 同事务）；terminal CAS guard；启动恢复（orphan）。
 *
 * 覆盖顺序书 §5.4 验收：
 * - 端到端 Mock 链：完整事件序列与第三关 §6.2 一致；GET generation 终态快照正确；
 * - 落库断言：message / link（input+output）/ usage / event 全在库；
 * - 原子一致性：message.completed 时 message + output link durable；generation.completed 时
 *   output + usage + terminal durable（同一 DB transaction）；无"事件已发、状态未落库"；
 * - 无缝衔接：replay 结束到 live 之间落库的事件不丢失、不重复；
 * - 断线重连：Last-Event-ID 补发 seq > n；
 * - 启动恢复：遗留 active → failed/stream_interrupted、active 锁释放、Trigger 未回答、无重复出站；
 * - 错误终态：generation.error 统一信封；部分消息标记 error。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

/**
 * R3-3：SSH 隧道环境感知的终态等待超时。
 * 缺省 5000ms（本地/低延迟 DB）；SSH 隧道下完整生命周期约 20~25s，设
 * `TEST_ASYNC_TERMINAL_TIMEOUT_MS`（如 60000）延长等待——**不是冒充通过**：
 * 等待后仍断言真实终态与 DB 一致性（waitGenerationTerminal 只等终态，不吞断言）。
 */
const ASYNC_TERMINAL_TIMEOUT_MS = (() => {
  const raw = Number(process.env.TEST_ASYNC_TERMINAL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 5000;
})();

/** R3-3：SSE 读取窗口（隧道下让 seq gap catch-up + live 送达有足够时间）。缺省 3000ms。 */
const SSE_READ_TIMEOUT_MS = (() => {
  const raw = Number(process.env.TEST_SSE_READ_TIMEOUT_MS ?? process.env.TEST_ASYNC_TERMINAL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 3000;
})();

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-9a2f';
const TOKEN_REF = 'mock-ext-token-ref';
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

/** 读取 SSE 直到连接关闭（timeout 兜底 destroy）。 */
function readSse(
  port: number,
  path: string,
  headers: Record<string, string>,
  timeoutMs = SSE_READ_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path, headers },
      (res) => {
        let buf = '';
        const done = (): void => resolve(buf);
        res.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
        });
        res.on('close', done);
        res.on('end', done);
        res.on('error', done);
      },
    );
    req.on('error', () => resolve(''));
    setTimeout(() => {
      req.destroy();
    }, timeoutMs);
  });
}

runIfDb('5.4 · Generation 生命周期编排 · Mock 端到端（chat_backend_test）', () => {
  let t: TestDb;
  let mock: MockExternalRuntimeServer | undefined;
  type TestApp = Awaited<ReturnType<typeof buildApp>>;
  const openApps = new Set<TestApp>();
  const generationsByApp = new Map<TestApp, Set<string>>();

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    if (t === undefined) return;
    const errors: unknown[] = [];
    if (mock !== undefined) {
      try {
        await mock.stop();
      } catch (err) {
        errors.push(err);
      } finally {
        mock = undefined;
      }
    }

    // 先给真实 executor 完成的机会。若超时，走同一 app 的业务 abort 路径尽力取消，
    // 再等待终态 commit 可见；不直接改数据库终态。首次超时仍会使测试明确失败。
    try {
      await waitAllActiveTerminal();
    } catch (timeoutError) {
      errors.push(timeoutError);
      await abortTrackedActiveGenerations(errors);
      try {
        await waitAllActiveTerminal();
      } catch (settleError) {
        errors.push(settleError);
      }
    } finally {
      const closeResults = await Promise.allSettled([...openApps].map(async (app) => app.close()));
      for (const result of closeResults) {
        if (result.status === 'rejected') errors.push(result.reason);
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, 'generation-lifecycle 后台收尾失败');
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
    return new (await import('../src/repository/index.js')).ActorRepository(t.db).create({
      slug: fakeSlug('ag'),
      name: '测试 Agent',
    });
  }

  async function seedProfile(agentId: string, systemPrompt = '你是檐岚'): Promise<void> {
    await new (await import('../src/repository/index.js')).AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  async function seedExternalRuntime(agentId: string, baseUrl: string): Promise<void> {
    const external = await new (await import('../src/repository/index.js')).ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl,
      authTokenRef: TOKEN_REF,
      capabilities: {},
    });
    await new (await import('../src/repository/index.js')).RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: 'mock',
      params: {},
      capabilities: {},
      externalRuntimeConfigId: external.id,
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
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id, mockSrv.baseUrl);
    const conv = await seedConversation(agent.id);
    for (let i = 1; i <= n; i += 1) {
      await userMsg(conv.id, `M${i}`);
    }
    return { conv };
  }

  function trackApp(app: TestApp): TestApp {
    openApps.add(app);
    generationsByApp.set(app, new Set());
    const close = app.close.bind(app);
    app.close = async (): Promise<void> => {
      try {
        await close();
      } finally {
        openApps.delete(app);
        generationsByApp.delete(app);
      }
    };
    return app;
  }

  async function makeApp(opts: { bus?: GenerationEventBus; secretStore?: SecretStore } = {}) {
    const bus = opts.bus ?? new GenerationEventBus();
    const secretStore = opts.secretStore ?? new InMemorySecretStore(KEY_B64);
    return trackApp(buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    }));
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string, body?: unknown) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/generations`,
      headers: AUTH,
      payload: (body as Record<string, unknown>) ?? undefined,
    });
    if (response.statusCode === 202) {
      const generationId = (response.json() as { generation?: { generation_id?: string } }).generation?.generation_id;
      if (generationId !== undefined) generationsByApp.get(app)?.add(generationId);
    }
    return response;
  }

  async function getGeneration(app: Awaited<ReturnType<typeof makeApp>>, genId: string) {
    return app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
  }

  /** 等 Mock 中某 generation 到终态（DB 侧就绪），供时序敏感测试。缺省用环境感知超时。 */
  async function waitGenerationTerminal(genId: string, timeoutMs = ASYNC_TERMINAL_TIMEOUT_MS): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const g = await repo.findById(genId);
      if (g !== undefined && !['pending', 'running', 'streaming'].includes(g.status)) return;
      if (Date.now() > deadline) throw new Error(`generation ${genId} 未在 ${timeoutMs}ms 内终态`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /**
   * R3-3：等待真实生命周期（`startedAt` 已设）的 Generation 终态（后台收尾；有界，防污染下一测试）。
   * Review A3/A4 等手动构造 `status='running'` 且 `startedAt=null` 的 Generation（无 lifecycle executor、
   * 无后台事务）→ 跳过，避免 afterEach 空等超时。
   */
  async function waitAllActiveTerminal(timeoutMs = ASYNC_TERMINAL_TIMEOUT_MS): Promise<void> {
    const repo = new GenerationRepository(t.db);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const active = await repo.findByStatus(['pending', 'running', 'streaming'], { limit: 100 });
      const trackedIds = new Set([...generationsByApp.values()].flatMap((ids) => [...ids]));
      const realLifecycle = active.items.filter((g) => trackedIds.has(g.id) || g.startedAt !== null);
      if (realLifecycle.length === 0) return;
      if (Date.now() > deadline) {
        throw new Error(
          `[generation-lifecycle] ${realLifecycle.length} 个 lifecycle generation 未在 ${timeoutMs}ms 内终态：` +
            realLifecycle.map((g) => g.id).join(', '),
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** 只取消本套件通过 postGeneration 调度、且仍有对应 executor app 的真实生命周期。 */
  async function abortTrackedActiveGenerations(errors: unknown[]): Promise<void> {
    const repo = new GenerationRepository(t.db);
    for (const [app, generationIds] of generationsByApp) {
      if (!openApps.has(app)) continue;
      for (const generationId of generationIds) {
        const generation = await repo.findById(generationId);
        if (generation === undefined || !['pending', 'running', 'streaming'].includes(generation.status)) {
          continue;
        }
        try {
          const response = await app.inject({
            method: 'POST',
            url: `/api/v1/generations/${generationId}/abort`,
            headers: AUTH,
          });
          if (response.statusCode !== 200) {
            errors.push(new Error(`generation ${generationId} 收尾 abort 返回 HTTP ${response.statusCode}`));
          }
        } catch (err) {
          errors.push(err);
        }
      }
    }
  }

  it('端到端 Mock 主链路：POST messages×3 → 202 → SSE 完整事件序列 → GET generation 终态快照', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 3);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    // SSE：完整事件序列（generation.started → message.started → text.delta* → message.completed → generation.completed）
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${genId}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.headers['content-type']).toContain('text/event-stream');
    const frames = parseSse(streamRes.body);
    const events = frames.filter((f) => f.event !== 'ping').map((f) => f.event);
    expect(events).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    // seq 单调递增无缺口
    const seqs = frames
      .filter((f) => f.id !== undefined)
      .map((f) => Number(f.id))
      .sort((a, b) => a - b);
    expect([...new Set(seqs)]).toEqual(seqs);
    expect(seqs[0]).toBe(1);
    const completed = frames.find((f) => f.event === 'generation.completed')!;
    expect(JSON.parse(completed.data).status).toBe('completed');

    // GET generation 终态快照：completed / output_messages / usage / snapshots
    const snap = await getGeneration(app, genId);
    expect(snap.statusCode).toBe(200);
    const body = snap.json();
    expect(body.generation.status).toBe('completed');
    expect(body.generation.runtime_snapshot).toBeDefined();
    expect(body.generation.system_prompt_snapshot).toBe('你是檐岚');
    expect(body.generation.output_messages).toHaveLength(1);
    expect(body.generation.output_messages[0].role).toBe('assistant');
    expect(body.generation.output_messages[0].content).toBe('你好！我是檐岚。');
    expect(body.generation.trigger_messages.map((x: { conversation_seq: number }) => x.conversation_seq)).toEqual([1, 2, 3]);
    expect(body.generation.usage).toBeDefined();
    expect(body.generation.usage.accuracy).toBe('official');
    expect(body.generation.usage.input_tokens).toBe(120);
    expect(body.generation.error).toBeNull();
    expect(body.generation.finished_at).toBeTruthy();
    await app.close();
  });

  it('落库断言：message(assistant) + link(input+output) + usage + event 全在库；conversation_seq 接续用户消息', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 3);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    // message：3 user + 1 assistant；assistant 为 ai/assistant/complete
    const allMsgs = await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 200 });
    expect(allMsgs.items).toHaveLength(4);
    const aiMsg = allMsgs.items.find((mm) => mm.authorKind === 'ai')!;
    expect(aiMsg.authorKind).toBe('ai');
    expect(aiMsg.role).toBe('assistant');
    expect(aiMsg.status).toBe('complete');
    expect(aiMsg.content).toBe('你好！我是檐岚。');
    expect(aiMsg.conversationSeq).toBe(4); // 接续用户消息 1..3

    // links：input×3（is_trigger=true）+ output×1
    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(genId);
    const inputs = links.filter((l) => l.direction === 'input');
    const outputs = links.filter((l) => l.direction === 'output');
    expect(inputs).toHaveLength(3);
    expect(inputs.every((l) => l.isTrigger === true)).toBe(true);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      direction: 'output',
      messageId: aiMsg.id,
      seqInGeneration: 1,
      roleSnapshot: 'assistant',
      contentSnapshot: '你好！我是檐岚。',
    });

    // usage：official + 数值
    const usage = await new GenerationUsageRepository(t.db).getByGeneration(genId);
    expect(usage).toBeDefined();
    expect(usage!.accuracy).toBe('official');
    expect(usage!.inputTokens).toBe(120);
    expect(usage!.outputTokens).toBe(80);
    expect(usage!.totalTokens).toBe(200);

    // event：started / message.started / text.delta / message.completed / generation.completed
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.map((e) => e.eventType)).toEqual([
      'generation.started',
      'message.started',
      'text.delta',
      'message.completed',
      'generation.completed',
    ]);
    await app.close();
  });

  it('multi-bubble：一次 Generation 多个 assistant 气泡（Message != Generation）', async () => {
    const m = await startMock({ defaultScenario: 'multi-bubble' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${genId}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    const events = parseSse(streamRes.body).map((f) => f.event);
    expect(events.filter((e) => e === 'message.started')).toHaveLength(2);
    expect(events.filter((e) => e === 'message.completed')).toHaveLength(2);
    const completed = parseSse(streamRes.body).find((f) => f.event === 'generation.completed')!;
    expect((JSON.parse(completed.data) as GenerationCompletedPayload).message_ids).toHaveLength(2);

    const links = await new GenerationMessageLinkRepository(t.db).listOutputsByGeneration(genId);
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.seqInGeneration)).toEqual([1, 2]);
    const snap = (await getGeneration(app, genId)).json();
    expect(snap.generation.output_messages).toHaveLength(2);
    expect(snap.generation.output_messages.map((x: { content: string }) => x.content)).toEqual([
      '第一条消息：你好。',
      '第二条消息：再见。',
    ]);
    await app.close();
  });

  it('错误终态（scenario=error）：generation.error + failed/error_code + 部分消息标 error + Secret 不泄漏', async () => {
    const m = await startMock({ defaultScenario: 'error' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/v1/generations/${genId}/stream`,
      headers: { ...AUTH, accept: 'text/event-stream' },
    });
    const frames = parseSse(streamRes.body);
    const last = frames.at(-1)!;
    expect(last.event).toBe('generation.error');
    const errPayload = JSON.parse(last.data);
    expect(errPayload.status).toBe('failed');
    expect(errPayload.error.code).toBe('provider_error');
    // Mock 错误消息内嵌 service token → 编排必须剥离
    expect(last.data).not.toContain(TOKEN);

    const genRow = await new GenerationRepository(t.db).findById(genId);
    expect(genRow!.status).toBe('failed');
    expect(genRow!.errorCode).toBe('provider_error');
    expect(genRow!.finishedAt).toBeTruthy();

    // 部分 assistant 消息标记 error
    const aiMsgs = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items.filter(
      (mm) => mm.authorKind === 'ai',
    );
    expect(aiMsgs.length).toBeGreaterThan(0);
    expect(aiMsgs.every((mm) => mm.status === 'error')).toBe(true);

    // GET generation 快照：failed + error 信封
    const snap = (await getGeneration(app, genId)).json();
    expect(snap.generation.status).toBe('failed');
    expect(snap.generation.error.code).toBe('provider_error');
    expect(JSON.stringify(snap)).not.toContain(TOKEN);
    await app.close();
  });

  it('连接失败（runtime 不可达）：generation.error（external_runtime_error / timeout），无重复终态', async () => {
    // external_runtime_config 指向死端口；snapshot 冻结该 base_url
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, 'http://127.0.0.1:1/v1'); // 不可达
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    const genRow = await new GenerationRepository(t.db).findById(genId);
    expect(genRow!.status).toBe('failed');
    expect(['external_runtime_error', 'timeout', 'provider_error']).toContain(genRow!.errorCode);
    // 唯一终态：只有一条 generation.error 事件
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.filter((e) => e.eventType === 'generation.error')).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'generation.completed')).toHaveLength(0);
    // active 锁释放：可再创建新 Generation
    const res2 = await postGeneration(app, conv.id);
    expect(res2.statusCode).toBe(202);
    await app.close();
  });

  it('SSE 无缝衔接（DB 为真源）：先订阅 → Hdb=DB persisted max seq → 重放 seq≤Hdb → live 消费 seq>Hdb，无丢失无重复', async () => {
    const bus = new GenerationEventBus();
    const app = await makeApp({ bus });
    // seed running generation + 已发布事件 seq1（模拟 orchestrator 已 publish）
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    const started = await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, conversation_id: 'c', started_at: iso() } });
    bus.publish(gen.id, { id: started.seq, event: 'generation.started', data: started.payload });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    expect(port).toBeGreaterThan(0);

    const reader = readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' });
    // 等 subscribe + replay 完成
    await new Promise((r) => setTimeout(r, 60));
    // 切换点注入：replay 结束到 live 生效之间 commit+publish 的事件必须不丢失
    const delta = await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { generation_id: gen.id, message_id: 'm1', delta: '你好' } });
    bus.publish(gen.id, { id: delta.seq, event: 'text.delta', data: delta.payload });
    const completed = await eventRepo.append({ generationId: gen.id, seq: 3, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: ['m1'], finished_at: iso() } });
    bus.publish(gen.id, { id: completed.seq, event: 'generation.completed', data: completed.payload });

    const body = await reader;
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3]);
    expect(frames.map((f) => f.event)).toEqual(['generation.started', 'text.delta', 'generation.completed']);
    await app.close();
  });

  it('断线重连：Last-Event-ID 补发 seq > n；已收到的事件不重复', async () => {
    const bus = new GenerationEventBus();
    const app = await makeApp({ bus });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    const ev1 = await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, started_at: iso() } });
    bus.publish(gen.id, { id: 1, event: 'generation.started', data: ev1.payload });
    const ev2 = await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: iso() } });
    bus.publish(gen.id, { id: 2, event: 'generation.completed', data: ev2.payload });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    // 首次连接拿到 seq 1,2
    const first = await readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' });
    expect(parseSse(first).map((f) => Number(f.id))).toEqual([1, 2]);
    // 重连 Last-Event-ID:1 → 只补 seq 2
    const reconnect = await readSse(port, `/api/v1/generations/${gen.id}/stream`, {
      ...AUTH,
      accept: 'text/event-stream',
      'last-event-id': '1',
    });
    expect(parseSse(reconnect).map((f) => Number(f.id))).toEqual([2]);
    await app.close();
  });

  // ── 5.4 Review A：DB 是事件真源，bus 只是实时通知层 ─────────────────────────

  it('Review A1（进程重启/新 bus）：bus 从未 publish（H=0）但 DB 已有 seq 1..N → 重连全部重放', async () => {
    const app = await makeApp({ bus: new GenerationEventBus() });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    // 只 append 落库、从不 publish（模拟进程重启后新 bus 无任何已 publish 记录）
    await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, started_at: iso() } });
    await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { generation_id: gen.id, message_id: 'm1', delta: '你好' } });
    await eventRepo.append({ generationId: gen.id, seq: 3, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: iso() } });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const body = await readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' });
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3]);
    expect(frames.map((f) => f.event)).toEqual(['generation.started', 'text.delta', 'generation.completed']);
    await app.close();
  });

  it('Review A2（commit 成功但故意不 publish）：重连仍从 DB 恢复（含未 publish 事件）', async () => {
    const bus = new GenerationEventBus();
    const app = await makeApp({ bus });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    // seq1 publish，seq2/seq3 只 commit 不 publish
    const ev1 = await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, started_at: iso() } });
    bus.publish(gen.id, { id: 1, event: 'generation.started', data: ev1.payload });
    await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { generation_id: gen.id, message_id: 'm1', delta: '你好' } });
    await eventRepo.append({ generationId: gen.id, seq: 3, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: iso() } });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const body = await readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' });
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    // DB 是真源：未 publish 的 seq 2/3 经 replay 恢复
    expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3]);
    await app.close();
  });

  it('Review A3（subscribe ↔ Hdb 查询之间注入 commit+publish）：不丢不重，序列完整', async () => {
    const bus = new GenerationEventBus();
    const app = await makeApp({ bus });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    const ev1 = await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, started_at: iso() } });
    bus.publish(gen.id, { id: 1, event: 'generation.started', data: ev1.payload });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    // 启动读的同时注入 commit+publish seq 2/3（subscribe↔Hdb 窗口内落地），断言不丢不重
    const [body] = await Promise.all([
      readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' }),
      (async () => {
        await new Promise((r) => setTimeout(r, 10));
        const d = await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { generation_id: gen.id, message_id: 'm1', delta: '你好' } });
        bus.publish(gen.id, { id: 2, event: 'text.delta', data: d.payload });
        const c = await eventRepo.append({ generationId: gen.id, seq: 3, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: iso() } });
        bus.publish(gen.id, { id: 3, event: 'generation.completed', data: c.payload });
      })(),
    ]);
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3]); // 无丢失、无重复
    await app.close();
  });

  it('Review A4（live 中 seq gap）：不静默跳过，DB catch-up 缺失区间后得到完整单调序列', async () => {
    const bus = new GenerationEventBus();
    const app = await makeApp({ bus });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: (await seedConversation((await seedAgent()).id)).id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });
    const eventRepo = new GenerationEventRepository(t.db);
    const ev1 = await eventRepo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id, started_at: iso() } });
    bus.publish(gen.id, { id: 1, event: 'generation.started', data: ev1.payload });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

    const reader = readSse(port, `/api/v1/generations/${gen.id}/stream`, { ...AUTH, accept: 'text/event-stream' });
    await new Promise((r) => setTimeout(r, 60)); // 等 subscribe + replay(seq1) + 进入 live loop
    // 故意制造 gap：seq2 只 commit 不 publish；seq3 commit+publish → live 收到 3 时发现缺 2
    await eventRepo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { generation_id: gen.id, message_id: 'm1', delta: '你好' } });
    const ev3 = await eventRepo.append({ generationId: gen.id, seq: 3, eventType: 'message.completed', payload: { generation_id: gen.id, message_id: 'm1', role: 'assistant', content: '你好', seq: 1 } });
    bus.publish(gen.id, { id: 3, event: 'message.completed', data: ev3.payload });
    await new Promise((r) => setTimeout(r, 60)); // 等 gap catch-up 完成
    const ev4 = await eventRepo.append({ generationId: gen.id, seq: 4, eventType: 'generation.completed', payload: { generation_id: gen.id, status: 'completed', message_ids: [], finished_at: iso() } });
    bus.publish(gen.id, { id: 4, event: 'generation.completed', data: ev4.payload });

    const body = await reader;
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3, 4]); // gap 已被 DB catch-up 补齐，单调完整
    await app.close();
  });

  it('Review B（启动恢复接入启动路径）：startApp boot 时自动 recoverOrphans，非手动调用 service', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id, 'http://127.0.0.1:1/v1'); // 不可达，不应被调用
    const conv = await seedConversation(agent.id);
    const msg = await userMsg(conv.id, 'M1');
    // 3 个遗留 active Generation（pending/running/streaming，跨会话以满足 single-active）
    const genRepo = new GenerationRepository(t.db);
    const orphans: Array<{ id: string; status: string }> = [];
    for (const status of ['pending', 'running', 'streaming'] as const) {
      const c = await seedConversation(agent.id);
      const g = await genRepo.create({
        conversationId: c.id,
        runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
        systemPromptSnapshot: 'sp',
        status,
      });
      orphans.push({ id: g.id, status });
    }

    // 真实启动路径：startApp（DB ready 后、接受请求前执行 recoverOrphans；失败 fail-fast）
    const app = trackApp(await startApp({ config: testConfig(), db: t.db, secretStore, logger: false }));

    // 全部 orphan 已被恢复为 failed / stream_interrupted
    for (const o of orphans) {
      const row = await genRepo.findById(o.id);
      expect(row!.status).toBe('failed');
      expect(row!.errorCode).toBe('stream_interrupted');
      expect(row!.finishedAt).toBeTruthy();
      const events = await new GenerationEventRepository(t.db).listByGeneration(o.id);
      expect(events.at(-1)!.eventType).toBe('generation.error');
    }
    // 未调用 Runtime（不重放 outbound）
    expect(await countRows(t.pool, 'generation_usage')).toBe(0);
    // active 锁释放：可创建新 Generation
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    await waitGenerationTerminal((res.json() as { generation: { generation_id: string } }).generation.generation_id);
    // Trigger 仍未回答（failed 不标已回答）
    const unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).toContain(msg.id);
    await app.close();
  });

  it('Review C（assistant conversation_seq 行锁）：generation message.started 与用户 POST/batch 并发，seq 全唯一', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 200 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id, m.baseUrl);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M0'); // seq 1

    const genRes = await postGeneration(app, conv.id);
    expect(genRes.statusCode).toBe(202);
    const genId = (genRes.json() as { generation: { generation_id: string } }).generation.generation_id;

    // 与 assistant message.started 并发：2 条单条 POST + 1 个 batch（2 条）
    const [p1, p2, pb] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH, payload: { content: 'U1' } }),
      app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH, payload: { content: 'U2' } }),
      app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages:batch`, headers: AUTH, payload: { messages: [{ content: 'B1' }, { content: 'B2' }] } }),
    ]);
    expect([p1, p2, pb].map((r) => r.statusCode)).toEqual([201, 201, 201]);

    await waitGenerationTerminal(genId);
    const all = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 200 })).items;
    // 1 (M0) + 2 单条 + 2 batch + 1 assistant = 6 条
    expect(all).toHaveLength(6);
    const seqs = all.map((x) => x.conversationSeq).sort((a, b) => a - b);
    expect(new Set(seqs).size).toBe(seqs.length); // 全部唯一
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]); // 无重复、无冲突、连续
    const ai = all.find((x) => x.authorKind === 'ai')!;
    expect(ai.status).toBe('complete');
    await app.close();
  });

  it('启动恢复（orphan）：遗留 active → failed/stream_interrupted + generation.error 事件 + active 锁释放 + Trigger 未回答 + 无重复出站', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id);
    await seedExternalRuntime(agent.id, m.baseUrl);
    const conv = await seedConversation(agent.id);
    const msg = await userMsg(conv.id, 'M1');

    // 直接落库 3 个遗留 active Generation（pending/running/streaming，无任何出站请求发出）
    const genRepo = new GenerationRepository(t.db);
    const g1 = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'pending',
    });
    // running / streaming 需不同 conversation（single-active partial unique index 限制同会话）
    const conv2 = await seedConversation(agent.id);
    const g2 = await genRepo.create({
      conversationId: conv2.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });
    const conv3 = await seedConversation(agent.id);
    const g3 = await genRepo.create({
      conversationId: conv3.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'streaming',
    });
    // 假造已开始出站：记录 mock 运行数（应为 0，恢复不得发起任何请求）
    expect(m.runs.size).toBe(0);

    const lifecycle = new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry: new (await import('../src/runtime/index.js')).RuntimeRegistry(),
      secretStore,
      runRegistry: new GenerationRunRegistry(),
    });
    const recovered = await lifecycle.recoverOrphans();
    expect(recovered).toBe(3);

    // 全部终结为 failed / stream_interrupted
    for (const g of [g1, g2, g3]) {
      const row = await genRepo.findById(g.id);
      expect(row!.status).toBe('failed');
      expect(row!.errorCode).toBe('stream_interrupted');
      expect(row!.finishedAt).toBeTruthy();
    }
    // 每条遗留 active 都有一条 generation.error 事件
    for (const g of [g1, g2, g3]) {
      const events = await new GenerationEventRepository(t.db).listByGeneration(g.id);
      expect(events.at(-1)!.eventType).toBe('generation.error');
    }
    // 无重复出站请求（Mock 未收到任何 /v1/generate）
    expect(m.runs.size).toBe(0);

    // Trigger 未回答：recoverOrphans 后 M1 仍算未答复（failed 不标已回答，下轮自动仍会选到）
    const unansweredBefore = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unansweredBefore.map((x) => x.id)).toContain(msg.id);

    // active 锁释放：原会话可创建新 Generation（走 Mock 主链路；新 Generation completed 后才标已回答）
    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    await waitGenerationTerminal((res.json() as { generation: { generation_id: string } }).generation.generation_id);
    const newGen = await new GenerationRepository(t.db).findById(
      (res.json() as { generation: { generation_id: string } }).generation.generation_id,
    );
    expect(newGen!.status).toBe('completed');
    await app.close();
  });

  it('原子一致性：generation.completed 事件存在 ⇒ terminal CAS + usage + output links 已 durable（同一事务）；无"事件已发、状态未落库"', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    const eventRepo = new GenerationEventRepository(t.db);
    const events = await eventRepo.listByGeneration(genId);
    const terminalEvt = events.find((e) => e.eventType === 'generation.completed');
    expect(terminalEvt).toBeDefined();

    // 终态事件已落库 ⇒ 同一事务内 terminal CAS / usage / output 必须已 durable
    const genRow = await new GenerationRepository(t.db).findById(genId);
    expect(genRow!.status).toBe('completed');
    expect(genRow!.finishedAt).toBeTruthy();
    const usage = await new GenerationUsageRepository(t.db).getByGeneration(genId);
    expect(usage).toBeDefined();
    const outputs = await new GenerationMessageLinkRepository(t.db).listOutputsByGeneration(genId);
    expect(outputs).toHaveLength(1);
    const aiMsg = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items.find(
      (mm) => mm.authorKind === 'ai',
    );
    expect(aiMsg!.status).toBe('complete');
    await app.close();
  });

  it('terminal guard：已终态 Generation 不再执行（无重复终态事件、无重复出站）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    // 直接创建 completed Generation（无 events）
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
      finishedAt: new Date(),
    });

    const lifecycle = new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry: new (await import('../src/runtime/index.js')).RuntimeRegistry(),
      secretStore,
      runRegistry: new GenerationRunRegistry(),
    });
    await lifecycle.run(gen.id);

    // 已终态 → 不执行、不发出站、不产生任何事件
    expect(m.runs.size).toBe(0);
    expect(await countRows(t.pool, 'generation_event')).toBe(0);
    const row = await genRepo.findById(gen.id);
    expect(row!.status).toBe('completed');
    await app.close();
  });
});
