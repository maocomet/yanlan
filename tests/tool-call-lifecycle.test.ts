import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GenerationLifecycleSink } from '../src/chat/index.js';
import { TransactionManager } from '../src/db/db.js';
import type { ToolApprovalRequiredPayload, ToolStartedPayload } from '../src/events/types.js';
import {
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MCPServerRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { GenerationEventBus } from '../src/sse/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 6.1 · Tool call 生命周期与持久化（chat_backend_test）：
 * - `tool.started / tool.completed` 事件与 `tool_call` 行**同事务**（事件先 durable 再 emit，
 *   §13 #7 / D1：行生命周期归 lifecycle sink）；
 * - 行状态机：running → completed / failed（条件更新，abort 已 cancelled 不覆盖）；
 * - call_seq 分配；tool_kind / mcp_server_id 入行；
 * - 完整结果入 `tool_call.result`（Secret 深脱敏），SSE 事件 payload 只带摘要（6-8）；
 * - 幂等去重：同 idempotency_key 已 completed → 不重复建行 / 不重复终态（D2）；
 * - Mock External 主链路端到端：tool.call → running 行 → executor 执行 → completed 行 +
 *   `tool-results` 回传（验收：完整 tool 事件序列）。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

runIfDb('6.1 · Tool call 生命周期与持久化（chat_backend_test）', () => {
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

  /** 造一个 active（running）Generation + 装配好的 sink。 */
  async function makeSink(overrides: { parentGenerationId?: string; runtimeSnapshot?: unknown } = {}) {
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      runtimeSnapshot: overrides.runtimeSnapshot ?? { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
      parentGenerationId: overrides.parentGenerationId,
      startedAt: new Date(),
    });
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
    return { gen, sink };
  }

  function started(genId: string, over: Partial<ToolStartedPayload> = {}): ToolStartedPayload {
    return { generation_id: genId, tool_call_id: ulid(), tool_name: 'search', arguments: { q: 'x' }, ...over };
  }

  it('tool.started → 建 running 行 + tool.started 事件同事务；tool.completed → 终态行 + 事件同事务（完整结果入行 / 摘要入事件）', async () => {
    const { gen, sink } = await makeSink();
    const p1 = started(gen.id, { tool_call_id: 'tc1', arguments: { q: '北京天气' } });
    await sink.handle('tool.started', p1);

    // 行：running + started_at + call_seq + arguments
    const toolRepo = new ToolCallRepository(t.db);
    const row1 = await toolRepo.findById('tc1');
    expect(row1).toBeDefined();
    expect(row1!.status).toBe('running');
    expect(row1!.callSeq).toBe(1);
    expect(row1!.toolName).toBe('search');
    expect(row1!.toolKind).toBe('builtin');
    expect(row1!.startedAt).toBeTruthy();
    expect(row1!.finishedAt).toBeNull();
    expect((row1!.arguments as { q: string }).q).toBe('北京天气');

    // 事件：tool.started 已 durable（事件先 durable 再 emit 的落库侧）
    const evtRepo = new GenerationEventRepository(t.db);
    const evts1 = await evtRepo.listByGeneration(gen.id);
    expect(evts1.map((e) => e.eventType)).toEqual(['tool.started']);

    // completed：大结果（含 Secret）→ 完整结果入行（脱敏），事件 payload 只带摘要
    const big = { urls: ['u1', 'u2', 'u3'], detail: `data sk-abcdef-0123456789` };
    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc1',
      tool_name: 'search',
      status: 'completed',
      result: big,
    });

    const rowAfter = await toolRepo.findById('tc1');
    expect(rowAfter!.status).toBe('completed');
    expect(rowAfter!.finishedAt).toBeTruthy();
    expect(rowAfter!.result).toEqual({ urls: ['u1', 'u2', 'u3'], detail: 'data sk-***' }); // 完整结果 + Secret 脱敏
    expect(JSON.stringify(rowAfter!.result)).not.toContain('sk-abcdef');

    const evts2 = await evtRepo.listByGeneration(gen.id);
    const completedEvt = evts2.find((e) => e.eventType === 'tool.completed');
    expect(completedEvt).toBeDefined();
    const payload = completedEvt!.payload as { result?: unknown };
    expect(JSON.stringify(payload.result)).not.toContain('sk-abcdef'); // 事件 payload 脱敏
    expect(payload.result).toEqual(rowAfter!.result); // 小结果摘要透传 = 完整（脱敏后）
  });

  it('tool.approval_required is durable before SSE publication and contains only safe target metadata', async () => {
    const { gen, sink } = await makeSink();
    const payload: ToolApprovalRequiredPayload = {
      generation_id: gen.id,
      agent_id: '01K00000000000000000000302',
      approval_id: 'approval-safe-id',
      tool_name: 'set_my_avatar',
      expires_at: '2026-09-11T00:01:00.000Z',
      avatar: { avatar_asset_id: 'asset_1', original_name: 'cat.png', content_url: '/api/v1/avatar-assets/asset_1/content' },
    };
    await sink.handle('tool.approval_required', payload);
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: 'tool.approval_required', payload });
    expect(JSON.stringify(events[0]!.payload)).not.toMatch(/prompt|secret|token|arguments_hash/iu);
  });

  it('call_seq 递增；failed 终态写入 error_code / error_detail', async () => {
    const { gen, sink } = await makeSink();
    // mcp_server 行（tool_call.mcp_server_id FK 引用）
    await new MCPServerRepository(t.db).create({ id: 'ms1', name: '测试 MCP', url: 'https://mcp.test' });
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc1' }));
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc2', tool_name: 'db', tool_kind: 'mcp', mcp_server_id: 'ms1' }));
    const rows = await new ToolCallRepository(t.db).listByGeneration(gen.id);
    expect(rows.map((r) => r.callSeq)).toEqual([1, 2]);
    expect(rows[1].toolKind).toBe('mcp');
    expect(rows[1].mcpServerId).toBe('ms1');

    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc2',
      tool_name: 'db',
      status: 'failed',
      error: { code: 'tool_error', message: '连接失败（Bearer sk-zzz 无效）' },
    });
    const failed = await new ToolCallRepository(t.db).findById('tc2');
    expect(failed!.status).toBe('failed');
    expect(failed!.errorCode).toBe('tool_error');
    // redactSecretText 把 `Bearer sk-zzz` 整体打为 `Bearer ***`（sk- 算入值）
    expect((failed!.errorDetail as { message: string }).message).toBe('连接失败（Bearer *** 无效）'); // 脱敏

    const evt = (await new GenerationEventRepository(t.db).listByGeneration(gen.id)).find((e) => e.eventType === 'tool.completed');
    expect((evt!.payload as { error: { message: string } }).error.message).not.toContain('sk-zzz');
  });

  it('条件终态：行已被 abort 标 cancelled → tool.completed 不覆盖、不落事件', async () => {
    const { gen, sink } = await makeSink();
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc1' }));
    const toolRepo = new ToolCallRepository(t.db);
    // 模拟 abort 事务把行标 cancelled（generation 仍 active 以隔离变量）
    await toolRepo.cancelRunningByGeneration(gen.id, new Date());
    expect((await toolRepo.findById('tc1'))!.status).toBe('cancelled');

    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc1',
      tool_name: 'search',
      status: 'completed',
      result: { ok: true },
    });
    const row = await toolRepo.findById('tc1');
    expect(row!.status).toBe('cancelled'); // 不被覆盖
    expect(row!.result).toBeNull(); // 终态结果未写入
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.map((e) => e.eventType)).toEqual(['tool.started']); // 无 tool.completed 事件
  });

  it('幂等去重（D2）：同 idempotency_key 已 completed → 重复 tool.started 不建行、重复 tool.completed 不重复终态', async () => {
    const { gen, sink } = await makeSink();
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc1', idempotency_key: 'k1' }));
    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc1',
      tool_name: 'search',
      status: 'completed',
      result: { v: 1 },
    });

    // 同 key 重复触发（新 tool_call_id）→ 不建新行
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc2', idempotency_key: 'k1' }));
    await sink.handle('tool.completed', {
      generation_id: gen.id,
      tool_call_id: 'tc2',
      tool_name: 'search',
      status: 'completed',
      result: { v: 2 },
    });

    const rows = await new ToolCallRepository(t.db).listByGeneration(gen.id);
    expect(rows).toHaveLength(1); // 不重复建行
    expect(rows[0].id).toBe('tc1');
    expect((rows[0].result as { v: number }).v).toBe(1); // 原结果保留

    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.map((e) => e.eventType)).toEqual(['tool.started', 'tool.completed']); // 不重复事件
  });

  it('缺省未装配 toolCallRepo → 回退 5.x 透传持久化 + 广播（向后兼容）', async () => {
    const genRepo = new GenerationRepository(t.db);
    const gen = await genRepo.create({
      conversationId: convId,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'running',
    });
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
      // 无 toolCallRepo
    });
    await sink.handle('tool.started', started(gen.id, { tool_call_id: 'tc1' }));
    await sink.handle('tool.completed', { generation_id: gen.id, tool_call_id: 'tc1', tool_name: 'search', status: 'completed', result: { v: 1 } });
    const events = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
    expect(events.map((e) => e.eventType)).toEqual(['tool.started', 'tool.completed']);
    expect(await new ToolCallRepository(t.db).findById('tc1')).toBeUndefined(); // 不写行
  });
});
