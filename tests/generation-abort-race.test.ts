import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationRepository,
  MessageRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import type {
  ChatRuntime,
  RuntimeStreamDeps,
} from '../src/runtime/interface.js';
import {
  RuntimeRegistry,
  type NormalizedGenerateResult,
  type NormalizedGenerateRequest,
  type NormalizedUsage,
  type RuntimeHealthStatus,
  type RuntimeRunStatus,
  type StreamResult,
} from '../src/runtime/index.js';
import { InMemorySecretStore, type SecretStore } from '../src/secret/index.js';
import { buildApp } from '../src/server/app.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { GenerationLifecycleService, GenerationRunRegistry } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.5 Review A/B/C 专项（chat_backend_test）：
 * - **A. TOCTOU 消除（barrier race）**：executor 已完成最后 active check、卡在真正 outbound 之前；
 *   abort CAS 赢 → 释放 barrier → 断言**没有新 outbound run 被创建**（generation-scoped cancel signal
 *   在 outbound 前被 runtime 消费）。
 * - **B. 非 External fake ChatRuntime**：stream 与 abort 不是同一 runtime/shared control 就无法取消；
 *   证明当前正式装配（GenerationRunRegistry 共享 handle）能取消正在运行的同一 run（不依赖远程 POST /abort）。
 * - **C. streaming partial 不变量**：terminal/recovery 后不遗留旧 Generation 的 streaming assistant message
 *   （recoverOrphans 终态事务 markPartials）。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };
const TOKEN = 'mock-token-race';
const TOKEN_REF = 'mock-race-token-ref';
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

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}
function makeDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (cond()) return;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/**
 * 非 External fake ChatRuntime（Review B：stream 与 abort 必须共享同一实例/control 才能取消）：
 * - `activeRuns` 是实例内部状态；只有**同一实例**的 `abort()` 能取消正在跑的 run；
 * - `stream` 消费 `deps.signal`：outbound 前已 aborted → **不创建新 outbound run**；流中 aborted → 唯一 aborted；
 * - 测试注入两个 barrier：`beforeOutboundHold`（真正 outbound 前）/ `midStreamHold`（message.started 后）。
 */
class FakeChatRuntime implements ChatRuntime {
  readonly runtimeType = 'fake';
  streamCalls = 0;
  streamFinished = 0;
  abortCalls = 0;
  outboundRuns = 0;
  midStreamReached = 0;
  private readonly activeRuns = new Map<string, { controller: AbortController }>();
  private readonly beforeOutboundHold?: Deferred;
  private readonly midStreamHold?: Deferred;

  constructor(opts: { beforeOutboundHold?: Deferred; midStreamHold?: Deferred } = {}) {
    this.beforeOutboundHold = opts.beforeOutboundHold;
    this.midStreamHold = opts.midStreamHold;
  }

  async stream(req: NormalizedGenerateRequest, deps: RuntimeStreamDeps): Promise<StreamResult> {
    this.streamCalls += 1;
    try {
      if (this.beforeOutboundHold !== undefined) await this.beforeOutboundHold.promise;
      // 消费 generation-scoped cancel signal：outbound 前已 aborted → 不创建新 run
      if (deps.signal?.aborted === true) {
        return { status: 'aborted', messageIds: [], usage: null };
      }
      this.outboundRuns += 1;
      const controller = new AbortController();
      this.activeRuns.set(req.generationId, { controller });
      const onAbort = (): void => controller.abort();
      deps.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await deps.sink('generation.started', {
          generation_id: req.generationId,
          conversation_id: req.conversationId,
          started_at: new Date().toISOString(),
        });
        await deps.sink('message.started', { generation_id: req.generationId, message_id: 'race-msg-1', seq_in_generation: 1 });
        if (this.midStreamHold !== undefined) {
          // 只有 message.started 的异步 DB sink 已完成后才算真正到达 mid-stream barrier。
          // `outboundRuns` 在 sink 之前递增，不能作为事件已持久化的同步信号。
          this.midStreamReached += 1;
          await this.midStreamHold.promise;
        }
        if (controller.signal.aborted) {
          await deps.sink('generation.aborted', {
            generation_id: req.generationId,
            status: 'aborted',
            finished_at: new Date().toISOString(),
          });
          return { status: 'aborted', messageIds: [], usage: null };
        }
        await deps.sink('text.delta', { generation_id: req.generationId, message_id: 'race-msg-1', delta: '你好' });
        await deps.sink('message.completed', {
          generation_id: req.generationId,
          message_id: 'race-msg-1',
          role: 'assistant',
          content: '你好',
          seq: 1,
        });
        await deps.sink('generation.completed', {
          generation_id: req.generationId,
          status: 'completed',
          message_ids: ['race-msg-1'],
          finished_at: new Date().toISOString(),
          usage: null,
        });
        return { status: 'completed', messageIds: ['race-msg-1'], usage: null };
      } finally {
        deps.signal?.removeEventListener('abort', onAbort);
        this.activeRuns.delete(req.generationId);
      }
    } finally {
      this.streamFinished += 1;
    }
  }

  async abort(generationId: string): Promise<RuntimeRunStatus> {
    this.abortCalls += 1;
    // 只有同一实例存在 active run 才能取消（Review B：不共享 handle/control 则无法取消）
    const run = this.activeRuns.get(generationId);
    if (run !== undefined) {
      run.controller.abort();
      return 'aborted';
    }
    return 'aborted';
  }

  async generate(): Promise<NormalizedGenerateResult> {
    throw new Error('fake: generate not used');
  }
  async status(): Promise<RuntimeHealthStatus> {
    return { status: 'ok', service: 'fake' };
  }
  async usage(): Promise<NormalizedUsage> {
    return { accuracy: 'unavailable' };
  }
}

function makeFakeRegistry(fake: FakeChatRuntime): RuntimeRegistry {
  const registry = new RuntimeRegistry();
  registry.register('external', () => fake);
  return registry;
}

runIfDb('5.5 Review · Runtime cancellation（非 External fake / barrier race / recovery partial，chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterEach(async () => {
    // 无 mock server；app 各自 close。
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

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

  async function seedExternalRuntime(agentId: string): Promise<void> {
    const external = await new (await import('../src/repository/index.js')).ExternalRuntimeConfigRepository(t.db).create({
      name: fakeSlug('ext'),
      baseUrl: 'http://127.0.0.1:1/v1', // fake runtime 不真正出站；仅占位
      authTokenRef: TOKEN_REF,
      capabilities: {},
    });
    await new (await import('../src/repository/index.js')).RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'external',
      model: 'fake',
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

  async function seedChain(): Promise<{ conv: ConversationRow }> {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    await seedExternalRuntime(agent.id);
    const conv = await seedConversation(agent.id);
    await userMsg(conv.id, 'M1');
    return { conv };
  }

  async function makeApp(opts: {
    bus?: GenerationEventBus;
    secretStore?: SecretStore;
    runtimeRegistry?: RuntimeRegistry;
  } = {}) {
    const bus = opts.bus ?? new GenerationEventBus();
    const secretStore = opts.secretStore ?? new InMemorySecretStore(KEY_B64);
    return buildApp({
      config: testConfig(),
      db: t.db,
      logger: false,
      bus,
      secretStore,
      runtimeRegistry: opts.runtimeRegistry,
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

  it('Review A（barrier race）：executor 完成最后 active check、卡在 outbound 前 → abort CAS 赢 → 释放 barrier 后不创建新 outbound run', async () => {
    const beforeOutbound = makeDeferred();
    const fake = new FakeChatRuntime({ beforeOutboundHold: beforeOutbound });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore, runtimeRegistry: makeFakeRegistry(fake) });
    const { conv } = await seedChain();

    const res = await postGeneration(app, conv.id);
    expect(res.statusCode).toBe(202);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    // executor 已注册 run control 并卡在真正 outbound 之前（streamCalls=1，尚未创建 outbound run）
    await waitFor(() => fake.streamCalls === 1);
    expect(fake.outboundRuns).toBe(0);

    // abort CAS 赢 → 本地 cancel（signal）+ 对同一 fake handle 调 abort
    const ab = await postAbort(app, genId);
    expect(ab.statusCode).toBe(200);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 释放 barrier → fake.stream 消费 signal（已 aborted）→ 不创建 outbound run
    beforeOutbound.resolve();
    await waitFor(() => fake.streamFinished === 1);

    // 断言没有新 outbound run 被创建（abort 赢于 outbound 前）
    expect(fake.outboundRuns).toBe(0);
    expect(fake.abortCalls).toBe(1);
    // 事件唯一终态：只有 route 的 generation.aborted
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.map((e) => e.eventType)).toEqual(['generation.aborted']);
    await app.close();
  });

  it('Review B：非 External fake runtime——abort 取消同一实例的正在运行 run（不依赖远程 /abort）', async () => {
    const mid = makeDeferred();
    const fake = new FakeChatRuntime({ midStreamHold: mid });
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore, runtimeRegistry: makeFakeRegistry(fake) });
    const { conv } = await seedChain();

    const res = await postGeneration(app, conv.id);
    const genId = (res.json() as { generation: { generation_id: string } }).generation.generation_id;

    // fake 已创建 outbound run 并卡在 mid-stream（started + message.started 已发）
    await waitFor(() => fake.midStreamReached === 1);
    expect(fake.outboundRuns).toBe(1);
    expect(fake.activeRuns.size).toBe(1);

    // abort CAS 赢 → cancel run control + 对**同一实例** fake.abort() → 该 run 的 controller 被取消
    const ab = await postAbort(app, genId);
    expect((ab.json() as { generation: { status: string } }).generation.status).toBe('aborted');

    // 释放 mid-stream barrier → fake 检查 controller aborted → 唯一 generation.aborted，不完成
    mid.resolve();
    await waitFor(() => fake.streamFinished === 1);
    expect(fake.abortCalls).toBe(1);
    expect(fake.activeRuns.size).toBe(0);

    // 事件序列：started → message.started → aborted（无 completed）；DB 终态 aborted；部分消息标 error
    const events = await new GenerationEventRepository(t.db).listByGeneration(genId);
    expect(events.map((e) => e.eventType)).toEqual(['generation.started', 'message.started', 'generation.aborted']);
    const genRow = await new GenerationRepository(t.db).findById(genId);
    expect(genRow!.status).toBe('aborted');
    const aiStreaming = await new MessageRepository(t.db).listStreamingByConversation(conv.id);
    expect(aiStreaming).toHaveLength(0);
    await app.close();
  });

  it('Review C：启动恢复（recoverOrphans）不遗留旧 Generation 的 streaming assistant message', async () => {
    const secretStore = new InMemorySecretStore(KEY_B64);
    await secretStore.set(TOKEN_REF, TOKEN);
    const app = await makeApp({ secretStore });
    const agent = await seedAgent();
    await seedProfile(agent.id);
    const conv = await seedConversation(agent.id);

    // seed orphan streaming Generation + 一个 streaming assistant 消息（模拟重启前 in-flight）
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'streaming',
    });
    const msgRepo = new MessageRepository(t.db);
    const partial = await msgRepo.create({
      id: ulid(),
      conversationId: conv.id,
      conversationSeq: await msgRepo.nextConversationSeq(conv.id),
      authorKind: 'ai',
      agentId: agent.id,
      role: 'assistant',
      contentType: 'text',
      content: '部分',
      status: 'streaming',
      createdAt: new Date(),
    });

    const lifecycle = new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new (await import('../src/repository/index.js')).GenerationMessageLinkRepository(t.db),
      messageRepo: msgRepo,
      usageRepo: new (await import('../src/repository/index.js')).GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      registry: new RuntimeRegistry(),
      secretStore,
      runRegistry: new GenerationRunRegistry(),
    });
    const recovered = await lifecycle.recoverOrphans();
    expect(recovered).toBe(1);

    // terminal/recovery 后不遗留旧 Generation 的 streaming assistant message
    const streaming = await msgRepo.listStreamingByConversation(conv.id);
    expect(streaming).toHaveLength(0);
    expect((await msgRepo.findById(partial.id))!.status).toBe('error');
    const row = await genRepo.findById(gen.id);
    expect(row!.status).toBe('failed');
    expect(row!.errorCode).toBe('stream_interrupted');
    await app.close();
  });
});
