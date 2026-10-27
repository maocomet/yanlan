import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setAgentConfigurationState } from '../src/agent/configuration-state.js';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  GenerationRepository,
  MessageRepository,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };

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

interface ConversationLike {
  id: string;
  agent_id: string;
  title: string | null;
  last_message_at: string | null;
}
interface MessageLike {
  id: string;
  conversation_id: string;
  conversation_seq: number;
  author_kind: string;
  content: string;
  status: string;
  deleted_at: string | null;
  edited_at: string | null;
}

runIfDb('5.1 · Conversation / Message API 基础（chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  }, 120_000);

  async function makeApp() {
    return buildApp({ config: testConfig(), db: t.db, logger: false });
  }

  async function seedAgent(): Promise<string> {
    const repo = new ActorRepository(t.db);
    const row = await repo.create({ slug: 'test-agent', name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({
      agentId: row.id,
      userManaged: setAgentConfigurationState({}, 'ready'),
    });
    return row.id;
  }

  async function createConversation(app: Awaited<ReturnType<typeof makeApp>>, agentId: string, title?: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: AUTH,
      payload: title !== undefined ? { agent_id: agentId, title } : { agent_id: agentId },
    });
    expect(res.statusCode).toBe(201);
    return res.json().conversation as ConversationLike;
  }

  async function postMessage(app: Awaited<ReturnType<typeof makeApp>>, convId: string, content: string) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${convId}/messages`,
      headers: AUTH,
      payload: { content },
    });
    expect(res.statusCode).toBe(201);
    return res.json().message as MessageLike;
  }

  it('POST /conversations → 201：含 id/agent_id/title；空会话不设置 last_message_at', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId, '标题');
    expect(conv.id).toBeTruthy();
    expect(conv.agent_id).toBe(agentId);
    expect(conv.title).toBe('标题');
    expect(conv.last_message_at).toBeNull();
    await app.close();
  });

  it('POST /conversations：agent 不存在 → 404', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: AUTH,
      payload: { agent_id: 'no-such-agent' },
    });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('not_found');
    await app.close();
  });

  it('GET /conversations：按 agent_id 列表 newest-first；缺 agent_id → 400', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const c1 = await createConversation(app, agentId);
    const c2 = await createConversation(app, agentId);

    const res = await app.inject({ method: 'GET', url: `/api/v1/conversations?agent_id=${agentId}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const ids = (res.json().conversations as ConversationLike[]).map((c) => c.id);
    expect(ids).toEqual([c2.id, c1.id]); // 空会话 last_message_at 为 epoch → 按 id 倒序（后建在前）

    const bad = await app.inject({ method: 'GET', url: '/api/v1/conversations', headers: AUTH });
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as { error: { code: string } }).error.code).toBe('validation_error');
    await app.close();
  });

  it('POST /conversations/:id/messages → 201：只落库（seq=1、author_kind=user、status=complete），不触发生成', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'hello');

    expect(msg.conversation_id).toBe(conv.id);
    expect(msg.conversation_seq).toBe(1);
    expect(msg.author_kind).toBe('user');
    expect(msg.status).toBe('complete');

    // 首条消息写入同事务更新 last_message_at
    const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(detail.json().conversation.last_message_at).toBeTruthy();

    expect(await countRows(t.pool, 'message')).toBe(1);
    expect(await countRows(t.pool, 'generation')).toBe(0); // 只落库不触发生成
    await app.close();
  });

  it('POST message：会话不存在 → 404；空 content → 400', async () => {
    const app = await makeApp();
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations/nope/messages',
      headers: AUTH,
      payload: { content: 'x' },
    });
    expect(missing.statusCode).toBe(404);

    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '' },
    });
    expect(empty.statusCode).toBe(400);
    const ws = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: '   ' },
    });
    expect(ws.statusCode).toBe(400);
    await app.close();
  });

  it('POST messages:batch → 201：原子写入、seq 连续递增', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: AUTH,
      payload: { messages: [{ content: 'a' }, { content: 'b' }, { content: 'c' }] },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.count).toBe(3);
    expect(body.messages.map((m: MessageLike) => m.conversation_seq)).toEqual([1, 2, 3]);

    // 与单条共享锁语义：batch 后再单条，seq 继续递增
    const next = await postMessage(app, conv.id, 'd');
    expect(next.conversation_seq).toBe(4);
    await app.close();
  });

  it('batch 非法 body → 400，且无任何消息写入（原子）', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);

    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: AUTH,
      payload: { messages: [] },
    });
    expect(empty.statusCode).toBe(400);
    const badItem = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: AUTH,
      payload: { messages: [{ content: 'ok' }, { content: '' }] },
    });
    expect(badItem.statusCode).toBe(400);
    expect(await countRows(t.pool, 'message')).toBe(0);
    await app.close();
  });

  it('batch 路由静态冒号：/messagesXYZ → 404；/messages 单条不受影响', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);

    // 精确 /messages:batch 正常（既有测试已覆盖）；误拼 /messagesXYZ → 404
    const xyz = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messagesXYZ`,
      headers: AUTH,
      payload: { messages: [{ content: 'x' }] },
    });
    expect(xyz.statusCode).toBe(404);

    // /messages 单条不受影响（seq 从 1 起）
    const single = await postMessage(app, conv.id, 'single');
    expect(single.conversation_seq).toBe(1);
    await app.close();
  });

  it('并发 seq 分配互斥：并发 POST + batch → 无重复 seq、区间连续', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const convId = conv.id;

    const tasks: Promise<{ statusCode: number }>[] = [];
    for (let i = 0; i < 8; i += 1) {
      tasks.push(
        app.inject({
          method: 'POST',
          url: `/api/v1/conversations/${convId}/messages`,
          headers: AUTH,
          payload: { content: `single-${i}` },
        }),
      );
    }
    tasks.push(
      app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${convId}/messages:batch`,
        headers: AUTH,
        payload: { messages: [{ content: 'b1' }, { content: 'b2' }] },
      }),
    );
    tasks.push(
      app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${convId}/messages:batch`,
        headers: AUTH,
        payload: { messages: [{ content: 'b3' }] },
      }),
    );

    const results = await Promise.all(tasks);
    for (const r of results) {
      expect(r.statusCode).toBe(201);
    }

    const msgRepo = new MessageRepository(t.db);
    const page = await msgRepo.listByConversation(convId, { order: 'asc', limit: 200, includeDeleted: true });
    const seqs = page.items.map((m) => m.conversationSeq).sort((a, b) => a - b);
    const expected = Array.from({ length: 11 }, (_, i) => i + 1);
    expect(seqs).toEqual(expected); // 8 单条 + 2 + 1 = 11，连续无重复
    await app.close();
  });

  it('GET /conversations/:id/messages：默认 newest-first，cursor 翻页', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    for (let i = 1; i <= 5; i += 1) await postMessage(app, conv.id, `msg-${i}`);

    const p1 = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}/messages?limit=2`, headers: AUTH });
    expect(p1.statusCode).toBe(200);
    const b1 = p1.json();
    expect(b1.messages.map((m: MessageLike) => m.conversation_seq)).toEqual([5, 4]);
    expect(b1.next_cursor).toBeTruthy();

    const p2 = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/messages?limit=2&cursor=${encodeURIComponent(b1.next_cursor)}`,
      headers: AUTH,
    });
    const b2 = p2.json();
    expect(b2.messages.map((m: MessageLike) => m.conversation_seq)).toEqual([3, 2]);

    const p3 = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/messages?limit=2&cursor=${encodeURIComponent(b2.next_cursor)}`,
      headers: AUTH,
    });
    const b3 = p3.json();
    expect(b3.messages.map((m: MessageLike) => m.conversation_seq)).toEqual([1]);
    expect(b3.next_cursor).toBeNull();

    // 畸形 cursor → 400（而非 500）
    const bad = await app.inject({
      method: 'GET',
      url: `/api/v1/conversations/${conv.id}/messages?cursor=abc`,
      headers: AUTH,
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('GET /conversations/:id：含最近 N 条消息（conversation_seq 升序）；不存在 → 404', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    for (let i = 1; i <= 3; i += 1) await postMessage(app, conv.id, `msg-${i}`);

    const res = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversation.id).toBe(conv.id);
    expect(body.recent_messages.map((m: MessageLike) => m.conversation_seq)).toEqual([1, 2, 3]);

    const missing = await app.inject({ method: 'GET', url: '/api/v1/conversations/nope', headers: AUTH });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('DELETE /conversations/:id 软删：置 deleted_at、幂等重删、列表/详情仍可见（既有 repo 语义）', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);

    const del = await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(del.statusCode).toBe(200);
    expect((del.json().conversation as ConversationLike).deleted_at).toBeTruthy();

    // 幂等重删
    const del2 = await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(del2.statusCode).toBe(200);
    expect((del2.json().conversation as ConversationLike).deleted_at).toBeTruthy();

    // 既有 4.6 Repository 语义：deleted 会话在详情 / 列表仍返回并携带 deleted_at
    const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(detail.statusCode).toBe(200);
    expect((detail.json().conversation as ConversationLike).deleted_at).toBeTruthy();

    const list = await app.inject({ method: 'GET', url: `/api/v1/conversations?agent_id=${agentId}`, headers: AUTH });
    const listed = (list.json().conversations as ConversationLike[]).find((c) => c.id === conv.id);
    expect(listed?.deleted_at).toBeTruthy();
    await app.close();
  });

  it('DELETE /conversations/:id：不存在 → 404', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/conversations/nope', headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe('not_found');
    await app.close();
  });

  it('DELETE /conversations/:id 软删不物理删除：关联 Message / Generation 历史保留', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    await postMessage(app, conv.id, 'm1');
    await postMessage(app, conv.id, 'm2');

    const genRepo = new GenerationRepository(t.db);
    await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });

    const del = await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(del.statusCode).toBe(200);
    expect((del.json().conversation as ConversationLike).deleted_at).toBeTruthy();

    // 物理删除未发生：message / generation 行仍在，历史 API 仍可读
    expect(await countRows(t.pool, 'message')).toBe(2);
    expect(await countRows(t.pool, 'generation')).toBe(1);
    const list = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH });
    expect(list.statusCode).toBe(200);
    expect(list.json().messages.length).toBe(2);
    await app.close();
  });

  it('deleted Conversation 历史只读：POST/batch/PATCH/DELETE 写入均 409 invalid_state，历史完全不变', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const m1 = await postMessage(app, conv.id, 'keep-1');
    await postMessage(app, conv.id, 'keep-2');

    // 软删会话 → 历史只读
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(del.statusCode).toBe(200);

    // POST 单条 → 409 invalid_state
    const post = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: AUTH,
      payload: { content: 'x' },
    });
    expect(post.statusCode).toBe(409);
    expect((post.json() as { error: { code: string } }).error.code).toBe('invalid_state');

    // POST batch → 409 invalid_state
    const batch = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: AUTH,
      payload: { messages: [{ content: 'y' }] },
    });
    expect(batch.statusCode).toBe(409);
    expect((batch.json() as { error: { code: string } }).error.code).toBe('invalid_state');

    // PATCH 编辑 → 409 invalid_state
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${m1.id}`,
      headers: AUTH,
      payload: { content: 'edited' },
    });
    expect(patch.statusCode).toBe(409);
    expect((patch.json() as { error: { code: string } }).error.code).toBe('invalid_state');

    // DELETE 该会话下 message → 409 invalid_state
    const delMsg = await app.inject({
      method: 'DELETE',
      url: `/api/v1/conversations/${conv.id}/messages/${m1.id}`,
      headers: AUTH,
    });
    expect(delMsg.statusCode).toBe(409);
    expect((delMsg.json() as { error: { code: string } }).error.code).toBe('invalid_state');

    // 历史完全不变：2 条消息原样（content 未改、未软删、无 revision）
    const list = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH });
    expect(list.statusCode).toBe(200);
    const msgs = list.json().messages as MessageLike[];
    expect(msgs.length).toBe(2);
    expect(msgs.map((m) => m.content).sort()).toEqual(['keep-1', 'keep-2']);
    expect(msgs.every((m) => m.deleted_at === null)).toBe(true);

    const revisions = await app.inject({ method: 'GET', url: `/api/v1/messages/${m1.id}/revisions`, headers: AUTH });
    expect(revisions.statusCode).toBe(200);
    expect(revisions.json().revisions.length).toBe(0);

    // GET 只读仍允许（详情含最近消息）
    const detail = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}`, headers: AUTH });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().recent_messages.length).toBe(2);
    await app.close();
  });

  it('DELETE 软删：历史 API 仍返回该消息并携带 deleted_at；幂等重删', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'to-delete');

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json().message.deleted_at).toBeTruthy();

    const list = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conv.id}/messages`, headers: AUTH });
    const deletedItem = list.json().messages.find((m: MessageLike) => m.id === msg.id);
    expect(deletedItem).toBeTruthy();
    expect(deletedItem.deleted_at).toBeTruthy();

    const del2 = await app.inject({
      method: 'DELETE',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
    });
    expect(del2.statusCode).toBe(200);
    expect(del2.json().message.deleted_at).toBeTruthy();

    // 不属于该会话 → 404
    const otherConv = await createConversation(app, agentId);
    const wrong = await app.inject({
      method: 'DELETE',
      url: `/api/v1/conversations/${otherConv.id}/messages/${msg.id}`,
      headers: AUTH,
    });
    expect(wrong.statusCode).toBe(404);
    await app.close();
  });

  it('幂等（创建类 POST）：同 key 同 body 重放原 201 + 原响应；同 key 异 body → 409', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);

    // conversation
    const key = 'idem-conv-1';
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { ...AUTH, 'idempotency-key': key },
      payload: { agent_id: agentId, title: 't' },
    });
    expect(first.statusCode).toBe(201);
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { ...AUTH, 'idempotency-key': key },
      payload: { agent_id: agentId, title: 't' },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(first.json());

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { ...AUTH, 'idempotency-key': key },
      payload: { agent_id: agentId, title: 'different' },
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { error: { code: string } }).error.code).toBe('conflict');

    // message
    const mkey = 'idem-msg-1';
    const m1 = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: { ...AUTH, 'idempotency-key': mkey },
      payload: { content: 'x' },
    });
    expect(m1.statusCode).toBe(201);
    const m2 = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages`,
      headers: { ...AUTH, 'idempotency-key': mkey },
      payload: { content: 'x' },
    });
    expect(m2.statusCode).toBe(201);
    expect(m2.json()).toEqual(m1.json());

    // batch
    const bkey = 'idem-batch-1';
    const b1 = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: { ...AUTH, 'idempotency-key': bkey },
      payload: { messages: [{ content: 'a' }, { content: 'b' }] },
    });
    expect(b1.statusCode).toBe(201);
    const b2 = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conv.id}/messages:batch`,
      headers: { ...AUTH, 'idempotency-key': bkey },
      payload: { messages: [{ content: 'a' }, { content: 'b' }] },
    });
    expect(b2.statusCode).toBe(201);
    expect(b2.json()).toEqual(b1.json());
    await app.close();
  });

  it('GET /messages/:mid/revisions：消息不存在 → 404', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/messages/nope/revisions', headers: AUTH });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('GET /conversations 与 /conversations/:id/messages：会话不存在 → 404', async () => {
    const app = await makeApp();
    const convList = await app.inject({ method: 'GET', url: '/api/v1/conversations/nope/messages', headers: AUTH });
    expect(convList.statusCode).toBe(404);
    const agentId = await seedAgent();
    const unknownAgent = await app.inject({ method: 'GET', url: `/api/v1/conversations?agent_id=ghost`, headers: AUTH });
    expect(unknownAgent.statusCode).toBe(404);
    void agentId;
    await app.close();
  });

  it('ConversationRepository.lockById 在事务外也返回行（FOR UPDATE 支持存在）', async () => {
    const agentId = await seedAgent();
    const convRepo = new ConversationRepository(t.db);
    const conv = await convRepo.create({ agentId, title: null, status: 'active' });
    const locked = await convRepo.lockById(conv.id);
    expect(locked?.id).toBe(conv.id);
  });
});
