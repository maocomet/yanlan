import {sql} from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationLifecycleService, GenerationRetryService, GenerationRunRegistry } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import type { NormalizedGenerateRequest } from '../src/runtime/types.js';
import { ChatRuntime } from '../src/runtime/interface.js';
import { RuntimeRegistry } from '../src/runtime/index.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 6.1 · Generation retry 工具结果重用（chat_backend_test）：
 * - retry child 由父代 completed tool_call 行重建 `request.toolContext`（D3：独立字段，
 *   不扩展 NormalizedInputMessage.role）注入模型请求；
 * - completed 工具**不重放执行**：child 不产生新的 tool_call 行（不重复写入，6-6）；
 * - child 不把工具结果复制到 generation_message_link（D4：父代行 + 事件为事实源）；
 * - 沿 parent 链回溯（grandparent + parent 的 completed 工具都在 child 上下文中）；
 * - 结果取摘要（6-8），完整结果仍在父代行。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

/** 捕获 request 并产出正常终态事件的 fake runtime。 */
class CaptureRuntime implements ChatRuntime {
  readonly runtimeType = 'capture';
  captured: NormalizedGenerateRequest | undefined;

  async stream(req: NormalizedGenerateRequest, deps: import('../src/runtime/interface.js').RuntimeStreamDeps) {
    this.captured = req;
    await deps.sink('generation.started', {
      generation_id: req.generationId,
      agent_id: req.agentId,
      conversation_id: req.conversationId,
      runtime_type: 'capture',
      model: req.model,
      started_at: new Date().toISOString(),
    });
    await deps.sink('generation.completed', {
      generation_id: req.generationId,
      status: 'completed',
      message_ids: [],
      usage: null,
      finished_at: new Date().toISOString(),
    });
    return { status: 'completed', messageIds: [], usage: null, error: null } as const;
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

runIfDb('6.1 · Generation retry 工具结果重用（chat_backend_test）', () => {
  let t: TestDb;
  let convId: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
    const actor = await new (await import('../src/repository/index.js')).ActorRepository(t.db).create({
      slug: `ag-${ulid().slice(0, 8)}`,
      name: '测试 Agent',
    });
    convId = (await new ConversationRepository(t.db).create({ agentId: actor.id, title: '会话' })).id;
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  /** 造一个 Generation（可指定 status / parent / 运行时），并追加一条 user input link。 */
  async function seedGeneration(opts: { status: 'completed' | 'pending'; parentId?: string; parentStatus?: string }) {
    const msg = await new MessageRepository(t.db).create({
      conversationId: convId,
      conversationSeq: await new MessageRepository(t.db).nextConversationSeq(convId),
      authorKind: 'user',
      role: 'user',
      content: 'M1',
      createdAt: new Date(),
    });
    const gen = await new GenerationRepository(t.db).create({
      conversationId: convId,
      runtimeSnapshot: { runtime_type: 'capture', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: opts.status,
      parentGenerationId: opts.parentId,
      finishedAt: opts.status === 'completed' ? new Date() : undefined,
    });
    await new GenerationMessageLinkRepository(t.db).create({
      id: ulid(),
      generationId: gen.id,
      messageId: msg.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: 'M1',
    });
    return { gen, msg };
  }

  function makeLifecycle(capture: CaptureRuntime) {
    const registry = new RuntimeRegistry();
    registry.register('capture', () => capture);
    return new GenerationLifecycleService({
      tx: new TransactionManager(t.db),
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
  }

  it('a last-turn rebuild never inherits discarded tool results; later retry stops at that rebuild boundary',async()=>{
    const {gen:old}=await seedGeneration({status:'completed'});
    await new ToolCallRepository(t.db).create({id:'discarded-tool',generationId:old.id,callSeq:1,toolName:'search',toolKind:'builtin',arguments:{q:'discarded'},result:{text:'obsolete'},status:'completed',startedAt:new Date(),finishedAt:new Date()});
    const {gen:rebuilt}=await seedGeneration({status:'pending',parentId:old.id});
    await t.db.execute(sql`UPDATE generation SET runtime_snapshot=runtime_snapshot || '{"last_turn_rebuild":true}'::jsonb WHERE id=${rebuilt.id}`);
    const capture=new CaptureRuntime();await makeLifecycle(capture).run(rebuilt.id);expect(capture.captured?.toolContext).toBeUndefined();
    await new ToolCallRepository(t.db).create({id:'current-tool',generationId:rebuilt.id,callSeq:1,toolName:'search',toolKind:'builtin',arguments:{q:'current'},result:{text:'new'},status:'completed',startedAt:new Date(),finishedAt:new Date()});
    const {gen:retry}=await seedGeneration({status:'pending',parentId:rebuilt.id});
    const next=new CaptureRuntime();await makeLifecycle(next).run(retry.id);
    expect(JSON.stringify(next.captured?.toolContext)).toContain('current-tool');expect(JSON.stringify(next.captured?.toolContext)).not.toContain('discarded-tool');
  });

  it('retry child 注入 request.toolContext（父代 completed 工具重建）；不复制到 link；child 无重复 tool_call 行', async () => {
    const { gen: parent } = await seedGeneration({ status: 'completed' });
    await new ToolCallRepository(t.db).create({
      id: 'tc1',
      generationId: parent.id,
      callSeq: 1,
      toolName: 'search',
      toolKind: 'builtin',
      arguments: { q: '北京' },
      result: { urls: ['u1', 'u2'] },
      status: 'completed',
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    // 通过 retry service 创建子代（复用父代快照 + input links）
    const retryService = new GenerationRetryService({
      tx: new TransactionManager(t.db),
      generationRepo: new GenerationRepository(t.db),
      conversationRepo: new ConversationRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      linkRepo: new GenerationMessageLinkRepository(t.db),
    });
    const created = await retryService.retry({ generationId: parent.id });
    const childId = created.generationId;

    const capture = new CaptureRuntime();
    await makeLifecycle(capture).run(childId);

    expect(capture.captured).toBeDefined();
    const ctx = capture.captured!.toolContext!;
    expect(ctx).toBeDefined();
    expect(ctx).toHaveLength(2);
    expect(ctx[0]).toEqual({ role: 'assistant', toolCalls: [{ toolCallId: 'tc1', toolName: 'search', arguments: { q: '北京' } }] });
    expect(ctx[1]).toEqual({ role: 'tool', toolCallId: 'tc1', content: JSON.stringify({ urls: ['u1', 'u2'] }) }); // 摘要透传

    // 不复制工具结果到 link：child 只有 1 条 input link
    const links = await new GenerationMessageLinkRepository(t.db).listByGeneration(childId);
    expect(links).toHaveLength(1);
    expect(links[0].direction).toBe('input');

    // completed 不重放执行：child 无任何 tool_call 行（不重复写入）
    expect(await new ToolCallRepository(t.db).listByGeneration(childId)).toHaveLength(0);

    // 子代快照仍冻结父代 tools 声明（6.0，retry structuredClone 自动复制）
    const child = await new GenerationRepository(t.db).findById(childId);
    expect(child!.parentGenerationId).toBe(parent.id);
  });

  it('沿 parent 链回溯：grandparent + parent 的 completed 工具都在 child 上下文中（按序）', async () => {
    const { gen: gp } = await seedGeneration({ status: 'completed' });
    await new ToolCallRepository(t.db).create({
      id: 'tc-gp',
      generationId: gp.id,
      callSeq: 1,
      toolName: 'search',
      toolKind: 'builtin',
      arguments: { q: 'G' },
      result: { r: 'G' },
      status: 'completed',
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    const { gen: parent } = await seedGeneration({ status: 'completed', parentId: gp.id });
    await new ToolCallRepository(t.db).create({
      id: 'tc-p',
      generationId: parent.id,
      callSeq: 1,
      toolName: 'search',
      toolKind: 'builtin',
      arguments: { q: 'P' },
      result: { r: 'P' },
      status: 'completed',
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    const { gen: child } = await seedGeneration({ status: 'pending', parentId: parent.id });

    const capture = new CaptureRuntime();
    await makeLifecycle(capture).run(child.id);

    const ctx = capture.captured!.toolContext!;
    // 最老祖先优先：tc-gp → tc-p
    const calls = ctx.filter((m) => m.role === 'assistant').flatMap((m) => (m as { toolCalls: { toolCallId: string }[] }).toolCalls.map((c) => c.toolCallId));
    expect(calls).toEqual(['tc-gp', 'tc-p']);
  });

  it('非 retry（无 parent）→ 无 toolContext；父代无 completed 工具 → 无 toolContext', async () => {
    // 无 parent
    const { gen: solo } = await seedGeneration({ status: 'pending' });
    const c1 = new CaptureRuntime();
    await makeLifecycle(c1).run(solo.id);
    expect(c1.captured!.toolContext).toBeUndefined();

    // 有 parent 但父代无 completed 工具
    const { gen: parent } = await seedGeneration({ status: 'completed' });
    const { gen: child } = await seedGeneration({ status: 'pending', parentId: parent.id });
    const c2 = new CaptureRuntime();
    await makeLifecycle(c2).run(child.id);
    expect(c2.captured!.toolContext).toBeUndefined();
  });
});
