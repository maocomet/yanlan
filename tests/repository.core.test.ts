import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TransactionManager } from '../src/db/db.js';
import {
  ActorRepository,
  ConversationRepository,
  GenerationEventRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  MessageRepository,
  MessageRevisionRepository,
} from '../src/repository/index.js';
import type {
  ActorRow,
  ConversationRow,
  GenerationRow,
  MessageRow,
} from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

function fakeSlug(prefix: string): string {
  return `${prefix}-${ulid().toLowerCase()}`;
}

async function seedActor(t: TestDb): Promise<ActorRow> {
  return new ActorRepository(t.db).create({
    slug: fakeSlug('actor'),
    name: '测试 Agent',
    kind: 'ai',
    status: 'active',
  });
}

async function seedConversation(t: TestDb, agentId: string): Promise<ConversationRow> {
  return new ConversationRepository(t.db).create({ agentId, title: '会话' });
}

async function seedMessage(t: TestDb, conversationId: string, opts: { seq?: number; content?: string } = {}): Promise<MessageRow> {
  const repo = new MessageRepository(t.db);
  const seq = opts.seq ?? (await repo.nextConversationSeq(conversationId));
  return repo.create({
    conversationId,
    conversationSeq: seq,
    authorKind: 'user',
    role: 'user',
    content: opts.content ?? `消息-${seq}`,
  });
}

runIfDb('4.6-A · Core Repositories（chat_backend_test）', () => {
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

  describe('ActorRepository', () => {
    it('create / findById / findBySlug / findByFuxiaActorId / defaults', async () => {
      const repo = new ActorRepository(t.db);
      const actor = await repo.create({
        slug: fakeSlug('actor'),
        name: '檐岚',
        fuxiaActorId: `fx-${ulid()}`,
      });
      expect(actor.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/); // ULID
      expect(actor.kind).toBe('ai');
      expect(actor.status).toBe('active');
      expect(actor.createdAt).toBeInstanceOf(Date);
      expect(actor.updatedAt).toBeInstanceOf(Date);

      await expect(repo.findById(actor.id)).resolves.toMatchObject({ name: '檐岚' });
      await expect(repo.findBySlug(actor.slug)).resolves.toMatchObject({ id: actor.id });
      await expect(repo.findByFuxiaActorId(actor.fuxiaActorId!)).resolves.toMatchObject({ id: actor.id });
    });

    it('update 更新字段并刷新 updatedAt', async () => {
      const repo = new ActorRepository(t.db);
      const actor = await seedActor(t);
      await new Promise((r) => setTimeout(r, 5));
      const updated = await repo.update(actor.id, { name: '新名字', status: 'disabled' });
      expect(updated).toMatchObject({ name: '新名字', status: 'disabled' });
      expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(actor.updatedAt.getTime());
    });

    it('list 游标分页：5 条按 id 升序、next_cursor 到 null', async () => {
      const repo = new ActorRepository(t.db);
      for (let i = 0; i < 5; i += 1) await repo.create({ slug: fakeSlug('a'), name: `n${i}` });

      const page1 = await repo.list({ limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.next_cursor).not.toBeNull();

      const page2 = await repo.list({ limit: 2, cursor: page1.next_cursor! });
      expect(page2.items).toHaveLength(2);
      expect(page2.items[0]!.id > page1.items[1]!.id).toBe(true); // 升序

      const page3 = await repo.list({ limit: 2, cursor: page2.next_cursor! });
      expect(page3.items).toHaveLength(1);
      expect(page3.next_cursor).toBeNull();
    });

    it('唯一约束：重复 slug → 抛错', async () => {
      const repo = new ActorRepository(t.db);
      const slug = fakeSlug('dup');
      await repo.create({ slug, name: 'a' });
      await expect(repo.create({ slug, name: 'b' })).rejects.toThrow();
    });

    it('FK 约束：conversation 引用不存在的 agent → 抛错', async () => {
      const repo = new ConversationRepository(t.db);
      await expect(repo.create({ agentId: 'nonexistent-agent', title: 'x' })).rejects.toThrow();
    });
  });

  describe('ConversationRepository', () => {
    it('create / findById / update / softDelete', async () => {
      const actor = await seedActor(t);
      const repo = new ConversationRepository(t.db);
      const conv = await repo.create({ agentId: actor.id, title: '会话A', pinned: 1 });
      expect(conv.status).toBe('active');
      expect(conv.pinned).toBe(1);

      await expect(repo.findById(conv.id)).resolves.toMatchObject({ title: '会话A' });
      await expect(repo.update(conv.id, { status: 'archived' })).resolves.toMatchObject({ status: 'archived' });
      await expect(repo.softDelete(conv.id)).resolves.toMatchObject({ deletedAt: expect.any(Date) });
    });

    it('listByAgent 按 (last_message_at, id) 游标分页，newest-first', async () => {
      const actor = await seedActor(t);
      const repo = new ConversationRepository(t.db);
      const base = Date.now();
      const c1 = await repo.create({ agentId: actor.id, lastMessageAt: new Date(base + 1000), title: 'c1' });
      const c2 = await repo.create({ agentId: actor.id, lastMessageAt: new Date(base + 3000), title: 'c2' });
      const c3 = await repo.create({ agentId: actor.id, lastMessageAt: new Date(base + 2000), title: 'c3' });

      // newest-first：c2(3000) → c3(2000) → c1(1000)
      const page1 = await repo.listByAgent(actor.id, { limit: 2 });
      expect(page1.items.map((c) => c.id)).toEqual([c2.id, c3.id]);
      expect(page1.next_cursor).not.toBeNull();

      const page2 = await repo.listByAgent(actor.id, { limit: 2, cursor: page1.next_cursor! });
      expect(page2.items.map((c) => c.id)).toEqual([c1.id]);
      expect(page2.next_cursor).toBeNull();
    });
  });

  describe('MessageRepository', () => {
    it('nextConversationSeq 单调分配 1,2,3；create/findById', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const repo = new MessageRepository(t.db);
      expect(await repo.nextConversationSeq(conv.id)).toBe(1);
      const m1 = await repo.create({
        conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: '你好',
      });
      expect(await repo.nextConversationSeq(conv.id)).toBe(2);
      await repo.create({ conversationId: conv.id, conversationSeq: 2, authorKind: 'user', role: 'user', content: '在吗' });
      await expect(repo.findById(m1.id)).resolves.toMatchObject({ content: '你好' });
    });

    it('listByConversation 游标分页：3 条 asc 顺序 + next_cursor', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      await seedMessage(t, conv.id, { content: 'm1' });
      await seedMessage(t, conv.id, { content: 'm2' });
      await seedMessage(t, conv.id, { content: 'm3' });

      const repo = new MessageRepository(t.db);
      const page1 = await repo.listByConversation(conv.id, { limit: 2 });
      expect(page1.items.map((m) => m.conversationSeq)).toEqual([1, 2]);
      expect(page1.next_cursor).toBe('2');

      const page2 = await repo.listByConversation(conv.id, { limit: 2, cursor: page1.next_cursor! });
      expect(page2.items.map((m) => m.conversationSeq)).toEqual([3]);
      expect(page2.next_cursor).toBeNull();
    });

    it('listByConversation desc 方向（newest-first）', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      await seedMessage(t, conv.id);
      await seedMessage(t, conv.id);
      await seedMessage(t, conv.id);
      const repo = new MessageRepository(t.db);
      const page = await repo.listByConversation(conv.id, { limit: 10, order: 'desc' });
      expect(page.items.map((m) => m.conversationSeq)).toEqual([3, 2, 1]);
    });

    it('softDelete 默认过滤、includeDeleted 可包含', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const m = await seedMessage(t, conv.id);
      await new MessageRepository(t.db).softDelete(m.id);

      const repo = new MessageRepository(t.db);
      const hidden = await repo.listByConversation(conv.id);
      expect(hidden.items).toHaveLength(0);
      const shown = await repo.listByConversation(conv.id, { includeDeleted: true });
      expect(shown.items).toHaveLength(1);
      expect(shown.items[0]!.deletedAt).toBeInstanceOf(Date);
    });

    it('唯一约束：同 (conversation_id, conversation_seq) → 抛错', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const repo = new MessageRepository(t.db);
      await repo.create({ conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: 'a' });
      await expect(
        repo.create({ conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: 'b' }),
      ).rejects.toThrow();
    });
  });

  describe('MessageRevisionRepository', () => {
    it('create / listByMessage 按 revision_seq 升序 / nextRevisionSeq', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const msg = await seedMessage(t, conv.id);
      const repo = new MessageRevisionRepository(t.db);
      expect(await repo.nextRevisionSeq(msg.id)).toBe(1);
      await repo.create({ messageId: msg.id, revisionSeq: 1, contentBefore: 'v0', editedAt: new Date(), editedBy: 'user' });
      await repo.create({ messageId: msg.id, revisionSeq: 2, contentBefore: 'v1', editedAt: new Date(), editedBy: 'ai' });

      const list = await repo.listByMessage(msg.id);
      expect(list.map((r) => [r.revisionSeq, r.contentBefore, r.editedBy])).toEqual([
        [1, 'v0', 'user'],
        [2, 'v1', 'ai'],
      ]);
      await expect(repo.findLatest(msg.id)).resolves.toMatchObject({ revisionSeq: 2 });
    });

    it('FK 约束：引用不存在 message → 抛错', async () => {
      const repo = new MessageRevisionRepository(t.db);
      await expect(
        repo.create({ messageId: 'nope', revisionSeq: 1, contentBefore: 'x', editedAt: new Date() }),
      ).rejects.toThrow();
    });
  });

  describe('GenerationRepository', () => {
    async function seedGeneration(conversationId: string, status = 'completed'): Promise<GenerationRow> {
      return new GenerationRepository(t.db).create({
        conversationId,
        runtimeSnapshot: { runtime_type: 'openrouter', provider: 'openrouter', model: 'gpt-4o' },
        systemPromptSnapshot: '你是檐岚',
        status: status as GenerationRow['status'],
      });
    }

    it('create（runtime_snapshot / system_prompt_snapshot 必填）/ findById', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const gen = await seedGeneration(conv.id, 'running');
      expect(gen.runtimeSnapshot).toEqual({ runtime_type: 'openrouter', provider: 'openrouter', model: 'gpt-4o' });
      expect(gen.systemPromptSnapshot).toBe('你是檐岚');
      await expect(new GenerationRepository(t.db).findById(gen.id)).resolves.toMatchObject({ status: 'running' });
    });

    it('findByStatus 状态扫描', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      await seedGeneration(conv.id, 'completed');
      await seedGeneration(conv.id, 'completed');
      await seedGeneration(conv.id, 'failed');

      const repo = new GenerationRepository(t.db);
      const completed = await repo.findByStatus(['completed']);
      expect(completed.items).toHaveLength(2);
      expect(completed.items.every((g) => g.status === 'completed')).toBe(true);

      const active = await repo.findByStatus(['pending', 'running', 'streaming']);
      expect(active.items).toHaveLength(0);
      expect(await repo.countByStatus(['failed'])).toBe(1);
    });

    it('findActiveByConversation 单会话 active', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const gen = await seedGeneration(conv.id, 'streaming');
      await expect(new GenerationRepository(t.db).findActiveByConversation(conv.id)).resolves.toMatchObject({ id: gen.id });
    });

    it('single active：同会话两条 active → partial unique index 冲突抛错', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      await seedGeneration(conv.id, 'running');
      await expect(seedGeneration(conv.id, 'pending')).rejects.toThrow();
    });

    it('updateStatus 迁移并写 startedAt/finishedAt', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const gen = await seedGeneration(conv.id, 'pending');
      const started = new Date();
      const updated = await new GenerationRepository(t.db).updateStatus(gen.id, 'running', { startedAt: started });
      expect(updated).toMatchObject({ status: 'running', startedAt: started });
      await expect(new GenerationRepository(t.db).updateStatus(gen.id, 'completed', { finishedAt: new Date() }))
        .resolves.toMatchObject({ status: 'completed' });
    });

    it('FK：generation 引用不存在 conversation → 抛错', async () => {
      await expect(seedGeneration('nonexistent')).rejects.toThrow();
    });
  });

  describe('GenerationMessageLinkRepository（snapshot + is_trigger）', () => {
    it('listInputsByGeneration 按 seq_in_generation 拉取输入快照含 is_trigger', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const repo = new MessageRepository(t.db);
      const m1 = await repo.create({ conversationId: conv.id, conversationSeq: 1, authorKind: 'user', role: 'user', content: '问题A' });
      const m2 = await repo.create({ conversationId: conv.id, conversationSeq: 2, authorKind: 'user', role: 'user', content: '问题B' });
      const gen = await new GenerationRepository(t.db).create({
        conversationId: conv.id,
        runtimeSnapshot: {},
        systemPromptSnapshot: 'sp',
        status: 'completed',
      });

      const linkRepo = new GenerationMessageLinkRepository(t.db);
      await linkRepo.create({
        generationId: gen.id, messageId: m1.id, direction: 'input', seqInGeneration: 1,
        isTrigger: true, roleSnapshot: 'user', contentSnapshot: '问题A',
      });
      await linkRepo.create({
        generationId: gen.id, messageId: m2.id, direction: 'input', seqInGeneration: 2,
        isTrigger: false, roleSnapshot: 'user', contentSnapshot: '问题B',
      });

      const inputs = await linkRepo.listInputsByGeneration(gen.id);
      expect(inputs.map((l) => [l.seqInGeneration, l.isTrigger, l.contentSnapshot])).toEqual([
        [1, true, '问题A'],
        [2, false, '问题B'],
      ]);
      await expect(linkRepo.hasTriggerLink(m1.id)).resolves.toBe(true);
      await expect(linkRepo.hasTriggerLink(m2.id)).resolves.toBe(false);
    });

    it('唯一约束：同 (generation_id, message_id) 重复 → 抛错', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const m = await seedMessage(t, conv.id);
      const gen = await new GenerationRepository(t.db).create({
        conversationId: conv.id, runtimeSnapshot: {}, systemPromptSnapshot: 'sp', status: 'completed',
      });
      const linkRepo = new GenerationMessageLinkRepository(t.db);
      const input = { generationId: gen.id, messageId: m.id, direction: 'input' as const, seqInGeneration: 1, isTrigger: true, roleSnapshot: 'user', contentSnapshot: 'c' };
      await linkRepo.create(input);
      await expect(linkRepo.create(input)).rejects.toThrow();
    });
  });

  describe('GenerationUsageRepository', () => {
    it('upsert：同 generation 先建后更，仅 1 行且字段覆盖', async () => {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      const gen = await new GenerationRepository(t.db).create({
        conversationId: conv.id, runtimeSnapshot: {}, systemPromptSnapshot: 'sp', status: 'completed',
      });
      const repo = new GenerationUsageRepository(t.db);
      await repo.upsert({
        generationId: gen.id, inputTokens: 10, outputTokens: 20, totalTokens: 30, accuracy: 'official',
      });
      await repo.upsert({
        generationId: gen.id, inputTokens: 40, outputTokens: 50, totalTokens: 90, accuracy: 'estimated',
        estimatedFields: [{ kind: 'token' }],
      });

      const usage = await repo.getByGeneration(gen.id);
      expect(usage).toMatchObject({ inputTokens: 40, outputTokens: 50, totalTokens: 90, accuracy: 'estimated' });
      expect(await countRows(t.pool, 'generation_usage')).toBe(1);
    });
  });

  describe('GenerationEventRepository（append / listAfter / prune / deleteExpired）', () => {
    async function seedGen(): Promise<GenerationRow> {
      const actor = await seedActor(t);
      const conv = await seedConversation(t, actor.id);
      return new GenerationRepository(t.db).create({
        conversationId: conv.id, runtimeSnapshot: {}, systemPromptSnapshot: 'sp', status: 'running',
      });
    }

    it('append 后按 generation_id + seq 顺序读取；listAfter 只返回 seq>n', async () => {
      const gen = await seedGen();
      const repo = new GenerationEventRepository(t.db);
      await repo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: { generation_id: gen.id } });
      await repo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: { delta: '你' } });
      await repo.append({ generationId: gen.id, seq: 3, eventType: 'generation.completed', payload: { status: 'completed' } });

      const all = await repo.listByGeneration(gen.id);
      expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(all[1]!.payload).toEqual({ delta: '你' });

      const after = await repo.listAfter(gen.id, 1);
      expect(after.map((e) => e.seq)).toEqual([2, 3]);
      expect(await repo.maxSeq(gen.id)).toBe(3);
    });

    it('pruneBefore 按序裁剪 seq<n；deleteExpired 按 created_at 清理', async () => {
      const gen = await seedGen();
      const gen2 = await seedGen();
      const repo = new GenerationEventRepository(t.db);
      await repo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: {} });
      await repo.append({ generationId: gen.id, seq: 2, eventType: 'text.delta', payload: {} });
      await repo.append({ generationId: gen2.id, seq: 1, eventType: 'generation.started', payload: {} });

      expect(await repo.pruneBefore(gen.id, 2)).toBe(1); // 删除 seq<2 → 仅 seq=1
      expect((await repo.listByGeneration(gen.id)).map((e) => e.seq)).toEqual([2]);

      // deleteExpired：把 gen2 的事件 created_at 改旧（模拟过期），再清理
      await t.pool.query(
        `UPDATE generation_event SET created_at = now() - interval '2 hours' WHERE generation_id = $1`,
        [gen2.id],
      );
      expect(await repo.deleteExpired(new Date(Date.now() - 60 * 60 * 1000))).toBe(1);
      expect(await countRows(t.pool, 'generation_event')).toBe(1);
    });

    it('唯一约束：同 (generation_id, seq) 重复 → 抛错', async () => {
      const gen = await seedGen();
      const repo = new GenerationEventRepository(t.db);
      await repo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: {} });
      await expect(repo.append({ generationId: gen.id, seq: 1, eventType: 'text.delta', payload: {} })).rejects.toThrow();
    });

    it('CASCADE：删除 generation → generation_event / link / usage 连带删除', async () => {
      const gen = await seedGen();
      const repo = new GenerationEventRepository(t.db);
      await repo.append({ generationId: gen.id, seq: 1, eventType: 'generation.started', payload: {} });
      await new GenerationUsageRepository(t.db).upsert({ generationId: gen.id, totalTokens: 1 });
      await new GenerationRepository(t.db).delete(gen.id);
      expect(await countRows(t.pool, 'generation_event')).toBe(0);
      expect(await countRows(t.pool, 'generation_usage')).toBe(0);
    });
  });

  describe('Transaction（事务提交 / 回滚）', () => {
    it('commit：事务内写入 → 提交后可见', async () => {
      const txm = new TransactionManager(t.db);
      const actor = await txm.tx(async (client) => {
        return new ActorRepository(client).create({ slug: fakeSlug('tx'), name: '事务提交' });
      });
      await expect(new ActorRepository(t.db).findById(actor.id)).resolves.toMatchObject({ name: '事务提交' });
    });

    it('rollback：事务内写入后抛错 → 数据不落库', async () => {
      const txm = new TransactionManager(t.db);
      const slug = fakeSlug('tx');
      await expect(
        txm.tx(async (client) => {
          const repo = new ActorRepository(client);
          await repo.create({ slug, name: '应回滚' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      await expect(new ActorRepository(t.db).findBySlug(slug)).resolves.toBeUndefined();
      expect(await countRows(t.pool, 'ai_actor')).toBe(0);
    });

    it('事务内违反唯一约束 → 整体回滚', async () => {
      const txm = new TransactionManager(t.db);
      const slug = fakeSlug('tx');
      await new ActorRepository(t.db).create({ slug, name: '已存在' });
      await expect(
        txm.tx(async (client) => {
          await new ActorRepository(client).create({ slug, name: '重复' });
        }),
      ).rejects.toThrow();
      expect(await countRows(t.pool, 'ai_actor')).toBe(1);
    });
  });
});
