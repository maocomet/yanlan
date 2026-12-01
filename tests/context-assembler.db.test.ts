import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextAssembler, HistoryBuilder, TriggerSelector } from '../src/context/index.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationAttachmentLinkRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  ToolCallRepository,
  GenerationRepository,
  MessageRepository,
  type ActorRow,
  type ConversationRow,
} from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 5.2 ContextAssembler DB 集成测试（chat_backend_test）：真实仓储 seed
 * agent+profile+conversation+messages+generations+links → assembler 输出断言。
 * 验证真实 SQL：listUnansweredUserMessages（NOT EXISTS joined）、listCompletedByConversation、
 * listContextLinksByGeneration（join message 带 deleted_at）。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

function fakeSlug(prefix: string): string {
  return `${prefix}-${ulid().toLowerCase()}`;
}

runIfDb('5.2 · ContextAssembler DB 集成（chat_backend_test）', () => {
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

  async function seedAgent(slug = fakeSlug('ag')): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug, name: '测试 Agent', kind: 'ai', status: 'active' });
  }

  async function seedProfile(agentId: string, systemPrompt: string): Promise<void> {
    await new AgentProfileRepository(t.db).upsert({ agentId, systemPrompt });
  }

  async function seedConversation(agentId: string): Promise<ConversationRow> {
    return new ConversationRepository(t.db).create({ agentId, title: '会话' });
  }

  /** 发用户消息（conversation_seq 自动分配）。 */
  async function userMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'user',
      role: 'user',
      content,
    });
  }

  /** 发 assistant 消息（output link 需要真实 message 行，FK）。 */
  async function asstMsg(conversationId: string, content: string) {
    const repo = new MessageRepository(t.db);
    return repo.create({
      conversationId,
      conversationSeq: await repo.nextConversationSeq(conversationId),
      authorKind: 'ai',
      role: 'assistant',
      content,
    });
  }

  async function completedGen(conversationId: string, systemPromptSnapshot = 'sp') {
    return new GenerationRepository(t.db).create({
      conversationId,
      runtimeSnapshot: { runtime_type: 'external', provider: 'mock' },
      systemPromptSnapshot,
      status: 'completed',
    });
  }

  async function link(
    generationId: string,
    messageId: string,
    opts: { direction: 'input' | 'output'; seq: number; isTrigger?: boolean; roleSnapshot?: string; contentSnapshot?: string },
  ) {
    return new GenerationMessageLinkRepository(t.db).create({
      generationId,
      messageId,
      direction: opts.direction,
      seqInGeneration: opts.seq,
      isTrigger: opts.isTrigger ?? false,
      roleSnapshot: opts.roleSnapshot ?? (opts.direction === 'output' ? 'assistant' : 'user'),
      contentSnapshot: opts.contentSnapshot ?? '',
    });
  }

  function makeAssembler() {
    const triggerSelector = new TriggerSelector({
      messages: new MessageRepository(t.db),
    });
    const historyBuilder = new HistoryBuilder({
      generations: new GenerationRepository(t.db),
      links: new GenerationMessageLinkRepository(t.db),
    });
    return new ContextAssembler({
      agentProfile: new AgentProfileRepository(t.db),
      triggerSelector,
      historyBuilder,
    });
  }

  it('loads projected history in batches without changing selected turns or frozen source text', async () => {
    const conv = await seedConversation((await seedAgent()).id);
    const generations = new GenerationRepository(t.db);
    const links = new GenerationMessageLinkRepository(t.db);
    const attachments = new GenerationAttachmentLinkRepository(t.db);
    const calls = new ToolCallRepository(t.db);
    const events = new GenerationEventRepository(t.db);
    const retainedTriggers: string[] = [];
    for (let index = 0; index <= 65; index++) {
      const input = await userMsg(conv.id, 'fixture input ' + index);
      const output = await asstMsg(conv.id, 'fixture output ' + index);
      const generation = await generations.create({
        conversationId: conv.id,
        runtimeSnapshot: {
          runtime_type: 'external',
          context_messages: [
            { messageId: input.id, role: 'user', isTrigger: true, content: input.content, sourceContent: 'frozen ' + index },
            { messageId: 'archived-input', role: 'user', content: 'fixture earlier context copy' },
          ],
        },
        systemPromptSnapshot: 'fixture',
        status: 'completed',
      });
      await links.createMany([
        { generationId: generation.id, messageId: input.id, direction: 'input', seqInGeneration: 1, isTrigger: true, roleSnapshot: 'user', contentSnapshot: input.content },
        { generationId: generation.id, messageId: output.id, direction: 'output', seqInGeneration: 1, roleSnapshot: 'assistant', contentSnapshot: output.content },
      ]);
      if (index > 0) retainedTriggers.push(input.id);
      if (index === 16) {
        await calls.create({ generationId: generation.id, callSeq: 1, toolName: 'fictional_lookup', toolKind: 'builtin', status: 'completed', result: { value: 'fixture' } });
      }
    }
    const previous = new HistoryBuilder({
      generations: { listCompletedByConversation: generations.listCompletedByConversation.bind(generations) },
      links: { listContextLinksByGeneration: links.listContextLinksByGeneration.bind(links) },
      attachmentLinks: { listByGeneration: attachments.listByGeneration.bind(attachments) },
      toolCalls: { listByGeneration: calls.listByGeneration.bind(calls) },
      events: { listAfter: events.listAfter.bind(events) },
    });
    const expected = await previous.build(conv.id, undefined, retainedTriggers);
    const query = vi.spyOn(t.pool, 'query');
    try {
      const batched = new HistoryBuilder({ generations, links, attachmentLinks: attachments, toolCalls: calls, events });
      const actual = await batched.build(conv.id, undefined, retainedTriggers);
      expect(actual).toEqual(expected);
      expect(actual).toHaveLength(65);
      expect(actual[0]?.messages[0]?.sourceContent).toBe('frozen 1');
      expect(actual[15]?.messages[0]?.historyAfter?.length).toBeGreaterThan(0);
      expect(query.mock.calls.length).toBeLessThanOrEqual(8);
    } finally {
      query.mockRestore();
    }
  });

  it('因果顺序端到端：两轮 completed + 一条未答复 → 历史 + Trigger 正确', async () => {
    const agent = await seedAgent();
    await seedProfile(agent.id, '你是檐岚');
    const conv = await seedConversation(agent.id);

    const m1 = await userMsg(conv.id, 'A');
    const m2 = await userMsg(conv.id, 'B');
    const as1 = await asstMsg(conv.id, 'Reply AB');
    const m3 = await userMsg(conv.id, 'D');
    const m4 = await userMsg(conv.id, 'E');
    const as2 = await asstMsg(conv.id, 'Reply DE');
    const m5 = await userMsg(conv.id, 'G');

    const g1 = await completedGen(conv.id);
    await link(g1.id, m1.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'A' });
    await link(g1.id, m2.id, { direction: 'input', seq: 2, isTrigger: true, contentSnapshot: 'B' });
    await link(g1.id, as1.id, { direction: 'output', seq: 3, contentSnapshot: 'Reply AB' });

    const g2 = await completedGen(conv.id);
    await link(g2.id, m3.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'D' });
    await link(g2.id, m4.id, { direction: 'input', seq: 2, isTrigger: true, contentSnapshot: 'E' });
    await link(g2.id, as2.id, { direction: 'output', seq: 3, contentSnapshot: 'Reply DE' });

    const result = await makeAssembler().assemble({ agentId: agent.id, conversationId: conv.id });

    expect(result.systemPrompt).toBe('你是檐岚');
    expect(result.triggerMessageIds).toEqual([m5.id]);
    expect(result.messages.map((m) => [m.messageId, m.role, m.content, m.isTrigger])).toEqual([
      [m1.id, 'user', 'A', false],
      [m2.id, 'user', 'B', false],
      [as1.id, 'assistant', 'Reply AB', false],
      [m3.id, 'user', 'D', false],
      [m4.id, 'user', 'E', false],
      [as2.id, 'assistant', 'Reply DE', false],
      [m5.id, 'user', 'G', true],
    ]);
    expect(result.truncatedCount).toBe(0);
  });

  it('跨代去重：同消息在两个 completed Generation 均作为 Trigger → 只出现一次（因果最早）', async () => {
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);
    const m1 = await userMsg(conv.id, 'A');
    const as1 = await asstMsg(conv.id, 'Reply1');
    const as2 = await asstMsg(conv.id, 'Reply2');
    const m2 = await userMsg(conv.id, 'X');

    const g1 = await completedGen(conv.id);
    await link(g1.id, m1.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'A' });
    await link(g1.id, as1.id, { direction: 'output', seq: 2, contentSnapshot: 'Reply1' });
    const g2 = await completedGen(conv.id);
    await link(g2.id, m1.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'A' });
    await link(g2.id, as2.id, { direction: 'output', seq: 2, contentSnapshot: 'Reply2' });

    const result = await makeAssembler().assemble({ agentId: agent.id, conversationId: conv.id });

    expect(result.triggerMessageIds).toEqual([m2.id]);
    expect(result.messages.map((m) => m.messageId)).toEqual([m1.id, as1.id, as2.id, m2.id]);
    expect(result.messages.filter((m) => m.messageId === m1.id)).toHaveLength(1);
  });

  it('is_trigger=false input 不进历史；显式 trigger 只回答选中项', async () => {
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);
    const mCtx = await userMsg(conv.id, 'CTX');
    const m1 = await userMsg(conv.id, 'A');
    const as1 = await asstMsg(conv.id, 'Reply');
    const m2 = await userMsg(conv.id, 'B');

    const g1 = await completedGen(conv.id);
    await link(g1.id, mCtx.id, { direction: 'input', seq: 1, isTrigger: false, contentSnapshot: 'CTX' });
    await link(g1.id, m1.id, { direction: 'input', seq: 2, isTrigger: true, contentSnapshot: 'A' });
    await link(g1.id, as1.id, { direction: 'output', seq: 3, contentSnapshot: 'Reply' });

    const result = await makeAssembler().assemble({
      agentId: agent.id,
      conversationId: conv.id,
      triggerMessageIds: [m2.id],
    });

    expect(result.triggerMessageIds).toEqual([m2.id]);
    expect(result.messages.map((m) => m.messageId)).toEqual([m1.id, as1.id, m2.id]);
    expect(result.messages.some((m) => m.messageId === mCtx.id)).toBe(false);
  });

  it('deleted 消息排除出历史（link 快照仍在，当前 deleted_at 非空）', async () => {
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);
    const m1 = await userMsg(conv.id, 'A');
    const m2 = await userMsg(conv.id, 'B');
    const as1 = await asstMsg(conv.id, 'Reply');
    const m3 = await userMsg(conv.id, 'C');

    const g1 = await completedGen(conv.id);
    await link(g1.id, m1.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'A' });
    await link(g1.id, m2.id, { direction: 'input', seq: 2, isTrigger: true, contentSnapshot: 'B' });
    await link(g1.id, as1.id, { direction: 'output', seq: 3, contentSnapshot: 'Reply' });

    await new MessageRepository(t.db).softDelete(m1.id);

    const result = await makeAssembler().assemble({ agentId: agent.id, conversationId: conv.id });

    expect(result.triggerMessageIds).toEqual([m3.id]);
    expect(result.messages.map((m) => m.messageId)).toEqual([m2.id, as1.id, m3.id]);
    expect(result.messages.some((m) => m.messageId === m1.id)).toBe(false);
  });

  it('failed / aborted Trigger 仍算未答复 → 下一轮自动选中（failed 不构成本轮历史）', async () => {
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);
    const m1 = await userMsg(conv.id, 'A');
    const m2 = await userMsg(conv.id, 'B');

    const gFail = await new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external', provider: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'failed',
    });
    await link(gFail.id, m1.id, { direction: 'input', seq: 1, isTrigger: true, contentSnapshot: 'A' });

    const result = await makeAssembler().assemble({ agentId: agent.id, conversationId: conv.id });

    expect(result.triggerMessageIds).toEqual([m1.id, m2.id]);
    expect(result.messages.map((m) => m.messageId)).toEqual([m1.id, m2.id]);
    expect(result.messages.every((m) => m.isTrigger === true)).toBe(true);
  });

  it('AgentProfileRepository：缺失 profile → system_prompt 空串', async () => {
    const agent = await seedAgent();
    const conv = await seedConversation(agent.id);
    const result = await makeAssembler().assemble({ agentId: agent.id, conversationId: conv.id });
    expect(result.systemPrompt).toBe('');
  });
});
