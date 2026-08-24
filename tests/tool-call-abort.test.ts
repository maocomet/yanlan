import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationAbortService, GenerationRunRegistry } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 6.1 · abort 取消 in-flight 工具（chat_backend_test）：
 * - abort 赢得 DB CAS → 本代 `running` tool_call 行 → `cancelled`（与 `generation.aborted` 同事务）；
 * - 已 completed 的 tool_call 行保留（不取消）；
 * - 幂等：重复 abort 返回相同终态、不补事件、不重复取消。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

runIfDb('6.1 · abort 取消 in-flight 工具（chat_backend_test）', () => {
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

  async function seedGenerationWithTools() {
    const actor = await new (await import('../src/repository/index.js')).ActorRepository(t.db).create({
      slug: `ag-${ulid().slice(0, 8)}`,
      name: '测试 Agent',
    });
    const convId = (await new ConversationRepository(t.db).create({ agentId: actor.id, title: '会话' })).id;
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
      startedAt: new Date(),
    });
    const toolRepo = new ToolCallRepository(t.db);
    const now = new Date();
    // 一个 running（in-flight）+ 一个已完成（应保留）
    await toolRepo.create({ id: 'tc-running', generationId: gen.id, callSeq: 1, toolName: 'search', toolKind: 'builtin', arguments: { q: 'a' }, status: 'running', startedAt: now });
    await toolRepo.create({ id: 'tc-done', generationId: gen.id, callSeq: 2, toolName: 'search', toolKind: 'builtin', arguments: { q: 'b' }, status: 'completed', result: { v: 1 }, startedAt: now, finishedAt: now });
    return { gen, toolRepo };
  }

  function makeAbortService() {
    return new GenerationAbortService({
      tx: new TransactionManager(t.db),
      generationRepo: new GenerationRepository(t.db),
      bus: new GenerationEventBus(),
      runRegistry: new GenerationRunRegistry(),
      toolCallRepo: new ToolCallRepository(t.db),
    });
  }

  it('abort 赢得 CAS → running tool_call 行 → cancelled（同事务）+ 已 completed 保留 + generation.aborted 事件', async () => {
    const { gen } = await seedGenerationWithTools();
    const svc = makeAbortService();
    const result = await svc.abort(gen.id);
    expect(result).toEqual({ generationId: gen.id, status: 'aborted', aborted: true });

    const genRow = await new GenerationRepository(t.db).findById(gen.id);
    expect(genRow!.status).toBe('aborted');
    expect(genRow!.finishedAt).toBeTruthy();

    const toolRepo = new ToolCallRepository(t.db);
    expect((await toolRepo.findById('tc-running'))!.status).toBe('cancelled');
    expect((await toolRepo.findById('tc-running'))!.finishedAt).toBeTruthy();
    expect((await toolRepo.findById('tc-done'))!.status).toBe('completed'); // 已完成保留
    expect((await toolRepo.findById('tc-done'))!.result).toEqual({ v: 1 });

    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.at(-1)!.eventType).toBe('generation.aborted');
  });

  it('幂等：重复 abort 返回相同终态、不补事件、不重复取消', async () => {
    const { gen } = await seedGenerationWithTools();
    const svc = makeAbortService();
    await svc.abort(gen.id);
    const again = await svc.abort(gen.id);
    expect(again).toEqual({ generationId: gen.id, status: 'aborted', aborted: false });

    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.filter((e) => e.eventType === 'generation.aborted')).toHaveLength(1);
    expect((await new ToolCallRepository(t.db).findById('tc-running'))!.status).toBe('cancelled');
  });

  it('completed 终态后 abort 幂等（不取消工具、不补事件）', async () => {
    const { gen } = await seedGenerationWithTools();
    const genRepo = new GenerationRepository(t.db);
    await genRepo.casTerminal(gen.id, 'completed', new Date());
    const svc = makeAbortService();
    const result = await svc.abort(gen.id);
    expect(result).toEqual({ generationId: gen.id, status: 'completed', aborted: false });
    // 已 completed 的工具行不受 abort 影响（本就 completed）
    expect((await new ToolCallRepository(t.db).findById('tc-running'))!.status).toBe('running'); // abort 未执行，running 保留
  });
});
