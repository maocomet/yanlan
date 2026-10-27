import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  createMockExternalRuntime,
  type MockExternalRuntimeServer,
} from '../src/external/index.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { InMemorySecretStore, type SecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.5 Generation abort（chat_backend_test）：`POST /api/v1/generations/:id/abort`。
 *
 * 覆盖顺序书 §5.5 验收：
 * - 幂等：重复 abort 返回相同终态；已终态（completed/failed/aborted）调用幂等返回当前状态；
 * - pending / running 中止（首事件前 / 流中）；
 * - streaming 中途 abort → 已产出事件保留 + 未完成消息标 error + `generation.aborted` 唯一终态；
 * - 竞态（abort 与 complete 并发）→ DB terminal CAS 只让一方胜、终态唯一，不双发；
 * - SSE 实时收到唯一 `generation.aborted`；
 * - aborted 不写 `generation_usage`；aborted 的 Trigger 下轮仍未回答（未标已回答）。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-service-token-abort';
const TOKEN_REF = 'mock-abort-token-ref';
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

/** 读取 SSE 直到连接关闭（timeout 兜底 destroy）。 */
function readSse(port: number, path: string, headers: Record<string, string>, timeoutMs = 3000): Promise<string> {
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

runIfDb('5.5 · Generation abort · 幂等 / 竞态 / 终态唯一（chat_backend_test）', () => {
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

  async function makeApp(opts: { bus?: GenerationEventBus; secretStore?: SecretStore } = {}) {
    const bus = opts.bus ?? new GenerationEventBus();
    const secretStore = opts.secretStore ?? new InMemorySecretStore(KEY_B64);
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus,
      secretStore,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  async function postGeneration(app: Awaited<ReturnType<typeof makeApp>>, convId: string) {
    return app.inject({ method: 'POST', url: `/api/v1/conversations/${convId}/generations`, headers: AUTH });
  }

  async function postAbort(app: Awaited<ReturnType<typeof makeApp>>, genId: string) {
    return app.inject({ method: 'POST', url: `/api/v1/generations/${genId}/abort`, headers: AUTH });
  }

  async function getGeneration(app: Awaited<ReturnType<typeof makeApp>>, genId: string) {
    return app.inject({ method: 'GET', url: `/api/v1/generations/${genId}`, headers: AUTH });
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

  it('404：abort 不存在的 Generation', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const res = await postAbort(app, 'does-not-exist');
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('幂等：abort 两次返回相同终态（aborted），无重复 aborted 事件，不写 usage', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 500 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    const a1 = await postAbort(app, genId);
    expect(a1.statusCode).toBe(200);
    expect((a1.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    const a2 = await postAbort(app, genId);
    expect(a2.statusCode).toBe(200);
    expect((a2.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 唯一 generation.aborted 终态；无 completed / error；不写 usage。
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'generation.completed')).toHaveLength(0);
    expect(events.filter((e) => e.eventType === 'generation.error')).toHaveLength(0);
    expect(await countRows(t.pool, 'generation_usage')).toBe(0);
    await app.close();
  });

  it('pending/running 中止（首事件前 abort）：aborted、mock run 被取消、无 assistant 消息、Trigger 未回答', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 500 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);
    const msg = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items[0]!;

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    // 首事件前（startDelay 窗口内）abort → CAS pending/running → aborted 赢
    const ab = await postAbort(app, genId);
    expect(ab.statusCode).toBe(200);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    const genRow = await new GenerationRepository(t.db).findById(genId);
    expect(genRow!.status).toBe('aborted');
    expect(genRow!.finishedAt).toBeTruthy();

    // mock run 被 best-effort runtime.abort() 取消（run 存在 → status aborted；或未注册 → 404 被吞）
    const run = m.runs.get(genId);
    if (run !== undefined) {
      expect(['aborted', 'running', 'pending']).toContain(run.status);
    }

    // 无 assistant 消息（首事件前中止，未产出）
    const aiMsgs = (await new MessageRepository(t.db).listByConversation(conv.id, { includeDeleted: true, limit: 50 })).items.filter(
      (mm) => mm.authorKind === 'ai',
    );
    expect(aiMsgs).toHaveLength(0);

    // Trigger 未回答：aborted 不标已回答（下轮自动仍会选到）
    const unanswered = await new MessageRepository(t.db).listUnansweredUserMessages(conv.id);
    expect(unanswered.map((x) => x.id)).toContain(msg.id);
    await app.close();
  });

  it('completed 后 abort 幂等返回 completed；不新增 aborted 事件', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;
    await waitGenerationTerminal(genId);

    const eventsBefore = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(eventsBefore.at(-1)!.eventType).toBe('generation.completed');

    const ab = await postAbort(app, genId);
    expect(ab.statusCode).toBe(200);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('completed');

    // 不新增 aborted 事件（终态唯一）
    const eventsAfter = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(eventsAfter).toHaveLength(eventsBefore.length);
    expect(eventsAfter.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(0);
    await app.close();
  });

  it('streaming 中途 abort（seed）：已产出事件保留 + 未完成消息标 error + 唯一 aborted 终态 + 不写 usage', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    // seed 一个 streaming Generation + 已产出的 assistant 消息（streaming）+ output link + message.started 事件
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock', base_url: m.baseUrl, auth_token_ref: TOKEN_REF },
      systemPromptSnapshot: '你是檐岚',
      status: 'streaming',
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

    const ab = await postAbort(app, gen.id);
    expect(ab.statusCode).toBe(200);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 已产出事件保留：message.started 仍在；aborted 是唯一终态（在 message.started 之后）
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.map((e) => e.eventType)).toEqual(['message.started', 'generation.aborted']);

    // 未完成消息最终化为 error（不是 error 的已完成消息保留；本例只有未完成消息）
    const row = await msgRepo.findById(partialMsg.id);
    expect(row!.status).toBe('error');

    // GET 快照：aborted + error=null + 不写 usage
    const snap = (await getGeneration(app, gen.id)).json();
    expect(snap.generation.status).toBe('aborted');
    expect(snap.generation.error).toBeNull();
    expect(snap.generation.output_messages[0].content).toBe('部分输出。');
    expect(await countRows(t.pool, 'generation_usage')).toBe(0);
    await app.close();
  });

  it('竞态（complete 先赢）：abort 幂等返回 completed，不补 aborted、不双终态', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    // seed running Generation（无事件）
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock', base_url: m.baseUrl, auth_token_ref: TOKEN_REF },
      systemPromptSnapshot: '你是檐岚',
      status: 'running',
    });

    // complete 先赢：terminal CAS completed
    const completedRow = await genRepo.casTerminal(gen.id, 'completed', new Date());
    expect(completedRow).toBeDefined();

    // abort 后到 → 幂等返回 completed，不补 aborted 事件
    const ab = await postAbort(app, gen.id);
    expect(ab.statusCode).toBe(200);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('completed');

    const row = await genRepo.findById(gen.id);
    expect(row!.status).toBe('completed');
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(0);
    expect(events.filter((e) => e.eventType === 'generation.completed')).toHaveLength(0); // 手动 CAS，无事件
    await app.close();
  });

  it('竞态（abort 先赢）：complete 后 CAS 失败、终态唯一（不双发）', async () => {
    const m = await startMock({ defaultScenario: 'normal' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock', base_url: m.baseUrl, auth_token_ref: TOKEN_REF },
      systemPromptSnapshot: '你是檐岚',
      status: 'running',
    });

    // abort 先赢：CAS running → aborted
    const ab = await postAbort(app, gen.id);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // complete 后到 → CAS 失败（返回 undefined），不产生双终态
    const completedRow = await genRepo.casTerminal(gen.id, 'completed', new Date());
    expect(completedRow).toBeUndefined();

    const row = await genRepo.findById(gen.id);
    expect(row!.status).toBe('aborted');
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'generation.completed')).toHaveLength(0);
    await app.close();
  });

  it('SSE 实时：abort 发布唯一 generation.aborted（live 通道），无 completed / error', async () => {
    const m = await startMock({ defaultScenario: 'normal', startDelayMs: 800 });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    expect(port).toBeGreaterThan(0);

    // 打开 SSE 后 abort（startDelay 窗口内 generation 仍 active）
    const reader = readSse(port, `/api/v1/generations/${genId}/stream`, { ...AUTH, accept: 'text/event-stream' });
    await new Promise((r) => setTimeout(r, 60)); // 等 subscribe + replay（无事件）进入 live loop
    const ab = await postAbort(app, genId);
    expect(ab.statusCode).toBe(200);

    const body = await reader;
    const frames = parseSse(body).filter((f) => f.event !== 'ping');
    const events = frames.map((f) => f.event);
    // 唯一 generation.aborted 终态（可能含最早到达的 started 等——startDelay 下通常只有 aborted）
    expect(events.filter((e) => e === 'generation.aborted')).toHaveLength(1);
    expect(events.filter((e) => e === 'generation.completed')).toHaveLength(0);
    expect(events.filter((e) => e === 'generation.error')).toHaveLength(0);
    expect(events.at(-1)).toBe('generation.aborted');
    await app.close();
  });

  it('abort 与已产出 completed 消息：完整完成的消息保留 complete，不误标 error', async () => {
    const m = await startMock({ defaultScenario: 'multi-bubble' });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const { conv } = await seedChain(m, 1);

    // seed streaming Generation + 1 条已 complete 的 assistant 消息（output link 已建）
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock', base_url: m.baseUrl, auth_token_ref: TOKEN_REF },
      systemPromptSnapshot: '你是檐岚',
      status: 'streaming',
    });
    const msgRepo = new MessageRepository(t.db);
    const doneMsg = await msgRepo.create({
      id: ulid(),
      conversationId: conv.id,
      conversationSeq: await msgRepo.nextConversationSeq(conv.id),
      authorKind: 'ai',
      agentId: conv.agentId,
      role: 'assistant',
      contentType: 'text',
      content: '已完成的回复。',
      status: 'complete',
      createdAt: new Date(),
    });
    await new GenerationMessageLinkRepository(t.db).create({
      id: ulid(),
      generationId: gen.id,
      messageId: doneMsg.id,
      direction: 'output',
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: '已完成的回复。',
    });
    // 再一条 streaming 的部分消息（无 output link）
    const partialMsg = await msgRepo.create({
      id: ulid(),
      conversationId: conv.id,
      conversationSeq: await msgRepo.nextConversationSeq(conv.id),
      authorKind: 'ai',
      agentId: conv.agentId,
      role: 'assistant',
      contentType: 'text',
      content: '部分',
      status: 'streaming',
      createdAt: new Date(),
    });

    const ab = await postAbort(app, gen.id);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 已完成消息保留 complete；未完成消息标 error
    expect((await msgRepo.findById(doneMsg.id))!.status).toBe('complete');
    expect((await msgRepo.findById(partialMsg.id))!.status).toBe('error');
    await app.close();
  });
});
