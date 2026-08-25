import { describe, expect, it } from 'vitest';
import {
  ContextAssembler,
  ContextBudgetExceededError,
  estimateTokens,
  HistoryBuilder,
  truncateContext,
  TriggerSelector,
} from '../src/context/index.js';
import type {
  AgentProfileRow,
  GenerationRow,
  LinkWithMessageStatus,
  MessageRow,
} from '../src/repository/index.js';

/**
 * 5.2 ContextAssembler 单元测试（fake 仓储，不依赖 DB）。
 * 核心场景（顺序书 5.2 验收）：因果顺序、跨代去重、trigger 分离、deleted 排除、
 * failed/aborted 未答复、截断、system_prompt 保留。
 */

// ── fake 数据构造 ───────────────────────────────────────────────

function msg(id: string, opts: Partial<MessageRow> = {}): MessageRow {
  return {
    id,
    conversationId: 'c1',
    conversationSeq: 0,
    authorKind: 'user',
    agentId: null,
    role: 'user',
    contentType: 'text',
    content: id,
    status: 'complete',
    editedAt: null,
    createdAt: new Date(),
    deletedAt: null,
    ...opts,
  };
}

function gen(id: string, conversationId = 'c1', status = 'completed'): GenerationRow {
  return {
    id,
    conversationId,
    agentId: null,
    runtimeConfigId: null,
    runtimeSnapshot: {},
    systemPromptSnapshot: '',
    status: status as GenerationRow['status'],
    parentGenerationId: null,
    errorCode: null,
    startedAt: null,
    finishedAt: null,
    createdAt: new Date(),
  };
}

function link(
  generationId: string,
  messageId: string,
  opts: Partial<LinkWithMessageStatus> = {},
): LinkWithMessageStatus {
  return {
    id: `link-${generationId}-${messageId}`,
    generationId,
    messageId,
    direction: 'input',
    seqInGeneration: 1,
    isTrigger: false,
    roleSnapshot: 'user',
    contentSnapshot: messageId,
    messageDeletedAt: null,
    ...opts,
  };
}

interface FakeDb {
  profiles: Map<string, AgentProfileRow>;
  messages: MessageRow[];
  generations: GenerationRow[];
  links: LinkWithMessageStatus[];
}

function makeAssembler(db: FakeDb): ContextAssembler {
  const triggerSelector = new TriggerSelector({
    messages: {
      // 与真实仓储 query 相同的 per-message 未答复判定（fake 复刻，保证单测覆盖业务规则）
      listUnansweredUserMessages: async (conversationId) =>
        db.messages
          .filter((m) => m.conversationId === conversationId && m.authorKind === 'user' && m.deletedAt === null)
          .filter((m) => {
            const answered = db.links.some(
              (l) =>
                l.messageId === m.id &&
                l.isTrigger === true &&
                l.direction === 'input' &&
                db.generations.some((g) => g.id === l.generationId && g.status === 'completed'),
            );
            return !answered;
          })
          .sort((a, b) => a.conversationSeq - b.conversationSeq),
      listByIds: async (ids) =>
        db.messages.filter((m) => ids.includes(m.id)).sort((a, b) => a.conversationSeq - b.conversationSeq),
    },
  });
  const historyBuilder = new HistoryBuilder({
    generations: {
      listCompletedByConversation: async (conversationId) =>
        db.generations
          .filter((g) => g.conversationId === conversationId && g.status === 'completed')
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    },
    links: {
      // 与真实仓储 query 相同的"仅 input(trigger) + output"过滤 + deleted 排除（fake 复刻）
      listContextLinksByGeneration: async (generationId) =>
        db.links
          .filter(
            (l) =>
              l.generationId === generationId &&
              (l.direction === 'output' || (l.direction === 'input' && l.isTrigger === true)) &&
              l.messageDeletedAt === null,
          )
          .sort((a, b) => a.seqInGeneration - b.seqInGeneration),
    },
  });
  return new ContextAssembler({
    agentProfile: {
      getByAgent: async (agentId) => db.profiles.get(agentId),
    },
    triggerSelector,
    historyBuilder,
  });
}

function profile(agentId: string, systemPrompt: string): AgentProfileRow {
  return {
    agentId,
    tagline: null,
    about: null,
    avatarEmoji: null,
    systemPrompt,
    aiManaged: {},
    userManaged: {},
    lastEditedBy: 'system',
    updatedAt: new Date(),
  };
}

// ── 核心场景 ────────────────────────────────────────────────────

describe('ContextAssembler · 因果顺序与 trigger 分离', () => {
  it('User A → Assistant A → User D → User E 按轮次因果恢复，不出现物理顺序错位', async () => {
    const db: FakeDb = {
      profiles: new Map([['ag1', profile('ag1', '你是檐岚')]]),
      messages: [
        msg('m1', { conversationSeq: 1, content: 'A' }),
        msg('m2', { conversationSeq: 2, content: 'B' }),
        msg('m3', { conversationSeq: 3, content: 'D' }),
        msg('m4', { conversationSeq: 4, content: 'E' }),
        msg('m5', { conversationSeq: 5, content: 'G' }), // 未答复 → 本轮 Trigger
      ],
      generations: [gen('g1'), gen('g2')],
      links: [
        link('g1', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'A' }),
        link('g1', 'm2', { direction: 'input', isTrigger: true, seqInGeneration: 2, contentSnapshot: 'B' }),
        link('g1', 'asst1', { direction: 'output', seqInGeneration: 3, roleSnapshot: 'assistant', contentSnapshot: 'Reply AB' }),
        link('g2', 'm3', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'D' }),
        link('g2', 'm4', { direction: 'input', isTrigger: true, seqInGeneration: 2, contentSnapshot: 'E' }),
        link('g2', 'asst2', { direction: 'output', seqInGeneration: 3, roleSnapshot: 'assistant', contentSnapshot: 'Reply DE' }),
      ],
    };

    const result = await makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1' });

    expect(result.systemPrompt).toBe('你是檐岚');
    expect(result.triggerMessageIds).toEqual(['m5']);
    expect(result.messages.map((m) => [m.messageId, m.role, m.content, m.isTrigger])).toEqual([
      ['m1', 'user', 'A', false],
      ['m2', 'user', 'B', false],
      ['asst1', 'assistant', 'Reply AB', false],
      ['m3', 'user', 'D', false],
      ['m4', 'user', 'E', false],
      ['asst2', 'assistant', 'Reply DE', false],
      ['m5', 'user', 'G', true],
    ]);
    expect(result.truncatedCount).toBe(0);
  });

  it('跨代去重：同 message 在多个 completed Generation 出现 → 只取因果最早，无 "A→旧assistant→A→旧assistant"', async () => {
    const db: FakeDb = {
      profiles: new Map(),
      messages: [msg('m1', { conversationSeq: 1, content: 'A' }), msg('m2', { conversationSeq: 2, content: 'X' })],
      generations: [gen('g1'), gen('g2')],
      links: [
        link('g1', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'A' }),
        link('g1', 'asst1', { direction: 'output', seqInGeneration: 2, roleSnapshot: 'assistant', contentSnapshot: 'Reply1' }),
        link('g2', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'A' }),
        link('g2', 'asst2', { direction: 'output', seqInGeneration: 2, roleSnapshot: 'assistant', contentSnapshot: 'Reply2' }),
      ],
    };

    const result = await makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1' });

    expect(result.triggerMessageIds).toEqual(['m2']);
    expect(result.messages.map((m) => m.messageId)).toEqual(['m1', 'asst1', 'asst2', 'm2']);
    // m1 只出现一次（因果最早 = g1）
    expect(result.messages.filter((m) => m.messageId === 'm1')).toHaveLength(1);
  });

  it('input-context（is_trigger=false）绝不进入下一轮历史；未回答且未选中不进上下文', async () => {
    const db: FakeDb = {
      profiles: new Map(),
      messages: [
        msg('m1', { conversationSeq: 1, content: 'A' }),
        msg('mCtx', { conversationSeq: 2, content: 'CTX' }),
        msg('m2', { conversationSeq: 3, content: 'B' }),
      ],
      generations: [gen('g1')],
      links: [
        link('g1', 'mCtx', { direction: 'input', isTrigger: false, seqInGeneration: 1, contentSnapshot: 'CTX' }),
        link('g1', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 2, contentSnapshot: 'A' }),
        link('g1', 'asst1', { direction: 'output', seqInGeneration: 3, roleSnapshot: 'assistant', contentSnapshot: 'Reply' }),
      ],
    };

    // 显式只选 m2 → m1 已答（历史）、mCtx 未回答未选中（历史 is_trigger=false 也不进）、m2 选中
    const result = await makeAssembler(db).assemble({
      agentId: 'ag1',
      conversationId: 'c1',
      triggerMessageIds: ['m2'],
    });

    expect(result.triggerMessageIds).toEqual(['m2']);
    expect(result.messages.map((m) => m.messageId)).toEqual(['m1', 'asst1', 'm2']);
    expect(result.messages.some((m) => m.messageId === 'mCtx')).toBe(false);
  });

  it('deleted 消息从历史排除（link 快照仍在，但当前 deleted_at 非空 → 不进入上下文）', async () => {
    const db: FakeDb = {
      profiles: new Map(),
      messages: [
        msg('m1', { conversationSeq: 1, content: 'A' }),
        msg('m2', { conversationSeq: 2, content: 'B' }),
        msg('m3', { conversationSeq: 3, content: 'C' }),
      ],
      generations: [gen('g1')],
      links: [
        link('g1', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'A', messageDeletedAt: new Date() }),
        link('g1', 'm2', { direction: 'input', isTrigger: true, seqInGeneration: 2, contentSnapshot: 'B' }),
        link('g1', 'asst1', { direction: 'output', seqInGeneration: 3, roleSnapshot: 'assistant', contentSnapshot: 'Reply' }),
      ],
    };

    const result = await makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1' });

    expect(result.triggerMessageIds).toEqual(['m3']);
    expect(result.messages.map((m) => m.messageId)).toEqual(['m2', 'asst1', 'm3']);
    expect(result.messages.some((m) => m.messageId === 'm1')).toBe(false);
  });

  it('failed / aborted Generation 的 Trigger 仍算未答复 → 下一轮自动选中', async () => {
    const db: FakeDb = {
      profiles: new Map(),
      messages: [msg('m1', { conversationSeq: 1, content: 'A' }), msg('m2', { conversationSeq: 2, content: 'B' })],
      generations: [gen('gFail', 'c1', 'failed')],
      links: [
        link('gFail', 'm1', { direction: 'input', isTrigger: true, seqInGeneration: 1, contentSnapshot: 'A' }),
      ],
    };

    const result = await makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1' });

    expect(result.triggerMessageIds).toEqual(['m1', 'm2']);
    // 历史为空（failed 不算轮次），两个 trigger 直接进入 messages
    expect(result.messages.map((m) => [m.messageId, m.isTrigger])).toEqual([
      ['m1', true],
      ['m2', true],
    ]);
  });

  it('显式 Trigger 过滤：非本会话 / 非 user / 已删消息被剔除', async () => {
    const selector = new TriggerSelector({
      messages: {
        listUnansweredUserMessages: async () => [],
        listByIds: async (ids) =>
          [
            msg('good', { conversationSeq: 3, content: 'G' }),
            msg('del', { conversationSeq: 2, content: 'D', deletedAt: new Date() }),
            msg('ai', { conversationSeq: 4, content: 'AI', authorKind: 'ai', role: 'assistant' }),
            msg('other', { conversationId: 'c2', conversationSeq: 1, content: 'O' }),
          ].filter((m) => ids.includes(m.id)),
      },
    });

    const rows = await selector.select('c1', ['good', 'del', 'ai', 'other']);
    expect(rows.map((r) => r.id)).toEqual(['good']);
  });

  it('system_prompt 缺失（无 agent_profile）→ 空串，不抛错', async () => {
    const db: FakeDb = { profiles: new Map(), messages: [], generations: [], links: [] };
    const result = await makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1' });
    expect(result.systemPrompt).toBe('');
    expect(result.messages).toEqual([]);
    expect(result.triggerMessageIds).toEqual([]);
  });
});

// ── 确定性截断（纯函数） ────────────────────────────────────────

describe('truncateContext · 确定性截断', () => {
  function msgOf(content: string): { messageId: string; role: 'user'; content: string; isTrigger: false } {
    return { messageId: content, role: 'user', content, isTrigger: false };
  }

  it('预算充足 → 全部历史 + Trigger 保留', () => {
    const out = truncateContext({
      systemPrompt: 'sp', // 2 tokens
      historyRounds: [[msgOf('aaaa'), msgOf('bbbb')], [msgOf('cccc'), msgOf('dddd')]],
      triggers: [msgOf('你好')],
      tokenBudget: 100,
    });
    expect(out.messages.map((m) => m.content)).toEqual(['aaaa', 'bbbb', 'cccc', 'dddd', '你好']);
    expect(out.droppedHistoryCount).toBe(0);
  });

  it('超窗 → 只留最近有效因果轮 + Trigger（旧轮整轮丢弃）', () => {
    // sp('sp')=1 + trigger('你好')=2 → base=3；预算 6 → 剩余 3
    const out = truncateContext({
      systemPrompt: 'sp',
      historyRounds: [[msgOf('aaaa'), msgOf('bbbb')], [msgOf('cccc'), msgOf('dddd')]], // r1 cost 2, r2 cost 2
      triggers: [msgOf('你好')],
      tokenBudget: 6,
    });
    expect(out.messages.map((m) => m.content)).toEqual(['cccc', 'dddd', '你好']);
    expect(out.droppedHistoryCount).toBe(2);
  });

  it('System Prompt + Trigger 恰好 == 预算 → 成功（历史全丢，必保留项不丢）', () => {
    const out = truncateContext({
      systemPrompt: 'sp', // 1 token
      historyRounds: [[msgOf('aaaa')]],
      triggers: [msgOf('abcdefghij')], // ceil(10/4)=3 tokens
      tokenBudget: 4, // 1+3 == 4，不超预算 → 成功，历史无剩余预算全丢
    });
    expect(out.messages.map((m) => m.content)).toEqual(['abcdefghij']);
    expect(out.droppedHistoryCount).toBe(1);
  });

  it('最新一轮单独超预算 → 取该轮最近后缀兜底', () => {
    // sp('sp')=1，无 trigger → 预算 3 → 剩余 2；r2 cost 3 放不下 → 取 r2 最近后缀
    const out = truncateContext({
      systemPrompt: 'sp',
      historyRounds: [[msgOf('a')], [msgOf('bbbb'), msgOf('cccccccc')]],
      triggers: [],
      tokenBudget: 3,
    });
    expect(out.messages.map((m) => m.content)).toEqual(['cccccccc']);
    expect(out.droppedHistoryCount).toBe(2); // r1(1) + r2 前缀(1)
  });

  it('estimateTokens 确定性：CJK ≈ 1/字，其他 ≈ 4 字/token', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcdefgh')).toBe(2);
    // '中文'=2 + ' mixed with english'=19 非CJK → ceil(19/4)=5
    expect(estimateTokens('中文 mixed with english')).toBe(7);
  });
});

describe('truncateContext · protected context 超预算 fail-closed（5.2 Review）', () => {
  function msgOf(content: string): { messageId: string; role: 'user'; content: string; isTrigger: false } {
    return { messageId: content, role: 'user', content, isTrigger: false };
  }

  it('超长 System Prompt 单独超预算 → 明确失败（ContextBudgetExceededError）', () => {
    // sp('a'.repeat(40)) = ceil(40/4)=10 > budget 5，无 Trigger
    expect(() =>
      truncateContext({
        systemPrompt: 'a'.repeat(40),
        historyRounds: [[msgOf('bbbb')]],
        triggers: [],
        tokenBudget: 5,
      }),
    ).toThrow(ContextBudgetExceededError);
  });

  it('System Prompt + 多个超长 Trigger > budget → 明确失败，携带预算明细', () => {
    // sp 'sp'=1 + t1 'abcdefghij'=3 + t2 'klmnopqrst'=3 = 7 > budget 6
    let caught: unknown;
    try {
      truncateContext({
        systemPrompt: 'sp',
        historyRounds: [[msgOf('aaaa')]],
        triggers: [msgOf('abcdefghij'), msgOf('klmnopqrst')],
        tokenBudget: 6,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContextBudgetExceededError);
    const e = caught as ContextBudgetExceededError;
    expect(e.code).toBe('context_budget_exceeded');
    expect(e.details).toEqual({ tokenBudget: 6, systemPromptTokens: 1, triggerTokens: 6 });
  });

  it('失败时不返回任何部分 Trigger / Context', () => {
    let caught: unknown;
    try {
      truncateContext({
        systemPrompt: 'sp',
        historyRounds: [],
        triggers: [msgOf('abcdefghij')],
        tokenBudget: 3, // 1 + 3 = 4 > 3
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContextBudgetExceededError);
    // 抛错即无返回值：不产生任何 messages / triggers
    expect(caught).not.toHaveProperty('messages');
  });

  it('protected == budget 边界：不失败，返回必保留项（无历史）', () => {
    const out = truncateContext({
      systemPrompt: 'sp', // 1
      historyRounds: [[msgOf('aaaa')]],
      triggers: [msgOf('你好')], // 2
      tokenBudget: 3, // 1+2 == 3 → 不超预算
    });
    expect(out.messages.map((m) => m.content)).toEqual(['你好']);
  });
});

describe('ContextAssembler · protected context 超预算 propagate（5.2 Review）', () => {
  it('assemble 遇超预算 Trigger → reject ContextBudgetExceededError（不返回部分 Context）', async () => {
    const db: FakeDb = {
      profiles: new Map([['ag1', profile('ag1', 'sp')]]), // 1 token
      messages: [msg('m1', { conversationSeq: 1, content: 'abcdefghij' })], // 3 tokens
      generations: [],
      links: [],
    };
    await expect(
      makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1', tokenBudget: 3 }), // 1+3=4 > 3
    ).rejects.toBeInstanceOf(ContextBudgetExceededError);
  });

  it('超长 System Prompt 单独超预算 → assemble reject', async () => {
    const db: FakeDb = {
      profiles: new Map([['ag1', profile('ag1', 'a'.repeat(40))]]), // 10 tokens
      messages: [msg('m1', { conversationSeq: 1, content: '你好' })],
      generations: [],
      links: [],
    };
    await expect(
      makeAssembler(db).assemble({ agentId: 'ag1', conversationId: 'c1', tokenBudget: 5 }), // 10 > 5
    ).rejects.toBeInstanceOf(ContextBudgetExceededError);
  });
});

describe('ContextAssembler · Gate 7 untrusted memory reference', () => {
  it('keeps recent real history before fitting/truncating the lower-priority memory reference', () => {
    const db: FakeDb = { profiles: new Map(), messages: [], generations: [], links: [] };
    const assembler = makeAssembler(db);
    const assembled = {
      systemPrompt: 'system',
      messages: [
        { messageId: 'old', role: 'user' as const, content: 'old history', isTrigger: false },
        { messageId: 'trigger', role: 'user' as const, content: '用户问题', isTrigger: true },
      ],
      triggerMessageIds: ['trigger'], truncatedCount: 0,
    };
    const out = assembler.includeMemoryReference(assembled, 'untrusted memory data'.repeat(20), 18);
    expect(out.messages.map((message) => message.messageId)).toEqual(['old', 'trigger']);
    expect(out.memoryReference).toBeDefined();
    expect(estimateTokens(out.systemPrompt) + out.messages.reduce((sum, message) => sum + estimateTokens(message.content), 0) + estimateTokens(out.memoryReference!)).toBeLessThanOrEqual(18);
    expect(out.memoryContextTruncated).toBe(true);
  });

  it('drops memory entirely when protected context consumes the budget', () => {
    const db: FakeDb = { profiles: new Map(), messages: [], generations: [], links: [] };
    const assembler = makeAssembler(db);
    const assembled = {
      systemPrompt: 'sp',
      messages: [{ messageId: 'trigger', role: 'user' as const, content: '你好', isTrigger: true }],
      triggerMessageIds: ['trigger'], truncatedCount: 0,
    };
    const out = assembler.includeMemoryReference(assembled, 'memory', 3);
    expect(out.memoryReference).toBeUndefined();
    expect(out.memoryContextTruncated).toBe(true);
    expect(out.messages).toEqual(assembled.messages);
  });
});
