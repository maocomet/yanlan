import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationLifecycleSink } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import { createMockExternalRuntime, type MockExternalRuntimeServer } from '../src/external/index.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { ExternalRuntimeChatRuntime } from '../src/runtime/external-adapter-runtime.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { UnifiedToolExecutor, ToolRegistry } from '../src/tools/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 6.1 · Mock External 主链路 tool 闭环（chat_backend_test，验收项）：
 * tool.call → running 行 → 统一 ToolExecutor 执行（fake handler）→ completed 行 +
 * `tool.completed` 事件 + `POST /v1/tool-results` 回传 → 续链 → generation.completed。
 * 证明「真实 ToolExecutor 执行（fake handler）经 Mock 主链路跑通一次完整 tool 事件序列」，
 * 且 tool_call 行与 tool.started / tool.completed 事件同代一致。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const TOKEN = 'mock-service-token-9a2f';

runIfDb('6.1 · Mock External tool 闭环（chat_backend_test）', () => {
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

  it('tool-loop 场景：tool.call → running 行 → executor 执行 → completed 行 + tool.completed 事件 + tool-results 回传 → generation.completed', async () => {
    mock = createMockExternalRuntime({ serviceToken: TOKEN, defaultScenario: 'tool-loop' });
    await mock.start();

    // seed agent + conversation
    const actor = await new (await import('../src/repository/index.js')).ActorRepository(t.db).create({
      slug: `ag-${ulid().slice(0, 8)}`,
      name: '测试 Agent',
    });
    const convId = (await new ConversationRepository(t.db).create({ agentId: actor.id, title: '会话' })).id;

    // active generation
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
      startedAt: new Date(),
    });

    // 统一 ToolExecutor（fake web_search handler）
    const registry = new ToolRegistry();
    registry.registerBuiltin('web_search', async () => ({
      status: 'completed',
      result: { answer: '北京今天晴，23°C', sources: ['https://weather.example/beijing'] },
    }));
    const executor = new UnifiedToolExecutor({ registry });

    // sink（含 toolCallRepo：tool_call 行生命周期）
    const sink = new GenerationLifecycleSink({
      tx: new TransactionManager(t.db),
      generationRepo: genRepo,
      linkRepo: new GenerationMessageLinkRepository(t.db),
      messageRepo: new MessageRepository(t.db),
      usageRepo: new GenerationUsageRepository(t.db),
      eventRepo: new GenerationEventRepository(t.db),
      bus: new GenerationEventBus(),
      gen,
      request: { generationId: gen.id, conversationId: convId, agentId: 'ag', model: 'mock', systemPrompt: 'sp', messages: [] },
      toolCallRepo: new ToolCallRepository(t.db),
    });

    const runtime = new ExternalRuntimeChatRuntime({ baseUrl: mock.baseUrl, serviceToken: TOKEN });
    const result = await runtime.stream(
      {
        generationId: gen.id,
        conversationId: convId,
        agentId: 'ag',
        model: 'mock',
        systemPrompt: 'sp',
        messages: [{ messageId: 'm1', role: 'user', content: '北京今天天气？' }],
        tools: [{ name: 'web_search', description: '搜索' }],
      },
      { sink: sink.handle, toolExecutor: executor },
    );

    expect(result.status).toBe('completed');

    // tool_call 行：web_search completed + 结果（fake handler 返回值）
    const rows = await new ToolCallRepository(t.db).listByGeneration(gen.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].toolName).toBe('web_search');
    expect(rows[0].status).toBe('completed');
    expect(rows[0].callSeq).toBe(1);
    expect(rows[0].startedAt).toBeTruthy();
    expect(rows[0].finishedAt).toBeTruthy();
    expect(rows[0].result).toEqual({ answer: '北京今天晴，23°C', sources: ['https://weather.example/beijing'] });

    // tool 事件与行同代一致
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    const toolStarted = events.find((e) => e.eventType === 'tool.started');
    const toolCompleted = events.find((e) => e.eventType === 'tool.completed');
    expect(toolStarted).toBeDefined();
    expect(toolCompleted).toBeDefined();
    expect((toolStarted!.payload as { tool_call_id: string }).tool_call_id).toBe(rows[0].id);
    expect((toolCompleted!.payload as { tool_call_id: string }).tool_call_id).toBe(rows[0].id);
    // 事件序（text.delta 经 DeltaCoalescer 100ms 窗合并，条数不定 → 过滤后比业务事件序）：
    // generation.started → message.started → tool.started → tool.completed → message.completed → generation.completed
    const business = events.map((e) => e.eventType).filter((t) => t !== 'text.delta');
    expect(business).toEqual([
      'generation.started',
      'message.started',
      'tool.started',
      'tool.completed',
      'message.completed',
      'generation.completed',
    ]);

    // Mock 收到 tool-results 回传（闭环）
    expect(mock.toolResults).toHaveLength(1);
    expect(mock.toolResults[0].external_tool_call_id).toBe('ext_t1');
    expect(mock.toolResults[0].status).toBe('completed');

    // generation 终态
    expect((await genRepo.findById(gen.id))!.status).toBe('completed');
  });
});
