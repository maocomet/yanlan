import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  MessageRevisionRepository,
  SettingsRepository,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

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

interface MessageLike {
  id: string;
  content: string;
  edited_at: string | null;
  deleted_at: string | null;
}
interface RevisionLike {
  revision_seq: number;
  content_before: string;
  edited_at: string;
  edited_by: string;
}

runIfDb('5.1 · 限时编辑 / MessageRevision（chat_backend_test）', () => {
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

  async function makeApp() {
    return buildApp({ config: testConfig(), db: t.db, logger: false });
  }

  async function seedAgent(): Promise<string> {
    const repo = new ActorRepository(t.db);
    const row = await repo.create({ slug: 'test-agent', name: '测试 Agent' });
    await new AgentProfileRepository(t.db).upsert({agentId:row.id,userManaged:{configuration_state:'ready'}});
    return row.id;
  }

  async function createConversation(app: Awaited<ReturnType<typeof makeApp>>, agentId: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: AUTH,
      payload: { agent_id: agentId },
    });
    expect(res.statusCode).toBe(201);
    return res.json().conversation as { id: string };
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

  async function listRevisions(app: Awaited<ReturnType<typeof makeApp>>, msgId: string) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/messages/${msgId}/revisions`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    return res.json().revisions as RevisionLike[];
  }

  it('窗口内编辑 → 200：content 更新、edited_at 置位、revision 写入（content_before=旧内容）', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    expect(res.statusCode).toBe(200);
    const updated = res.json().message as MessageLike;
    expect(updated.content).toBe('v1');
    expect(updated.edited_at).toBeTruthy();

    const revisions = await listRevisions(app, msg.id);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.revision_seq).toBe(1);
    expect(revisions[0]?.content_before).toBe('v0');
    expect(revisions[0]?.edited_by).toBe('user');
    await app.close();
  });

  it('连续编辑 → revision_seq 递增、content_before 为上一版', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v2' },
    });

    const revisions = await listRevisions(app, msg.id);
    expect(revisions.map((r) => r.revision_seq)).toEqual([1, 2]);
    expect(revisions.map((r) => r.content_before)).toEqual(['v0', 'v1']);
    await app.close();
  });

  it('超窗 → 409 edit_window_expired，不写 revision、content 不变', async () => {
    const settingsRepo = new SettingsRepository(t.db);
    await settingsRepo.set('message_edit_window_seconds', 1, 'test');

    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    // 把 created_at 移到窗口（1s）之前
    await t.pool.query(`UPDATE message SET created_at = now() - interval '2 minutes'`);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('edit_window_expired');

    const after = await new MessageRepository(t.db).findById(msg.id);
    expect(after?.content).toBe('v0');
    expect(await new MessageRevisionRepository(t.db).countByMessage(msg.id)).toBe(0);
    await app.close();
  });

  it('非 user 消息不可编辑 → 409 invalid_state', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);

    // 直接落一条 ai 消息（role=assistant）
    const msgRepo = new MessageRepository(t.db);
    const aiMsg = await msgRepo.create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: 'ai',
      role: 'assistant',
      contentType: 'text',
      content: 'assistant reply',
      status: 'complete',
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${aiMsg.id}`,
      headers: AUTH,
      payload: { content: 'edited' },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe('invalid_state');
    await app.close();
  });

  it('已快照不篡改：Generation 的 content_snapshot 编辑后不变（只影响未来）', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'original');

    // 模拟已提交 Generation：input link 记录 content_snapshot（不可变）
    const genRepo = new GenerationRepository(t.db);
    const linkRepo = new GenerationMessageLinkRepository(t.db);
    const gen = await genRepo.create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'external' },
      systemPromptSnapshot: 'system prompt',
      status: 'completed',
    });
    await linkRepo.create({
      generationId: gen.id,
      messageId: msg.id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: 'original',
    });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'edited-after-snapshot' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json().message as MessageLike).content).toBe('edited-after-snapshot');

    const links = await linkRepo.listByMessage(msg.id);
    expect(links).toHaveLength(1);
    expect(links[0]?.contentSnapshot).toBe('original'); // 历史快照未被篡改
    await app.close();
  });

  it('编辑已软删消息 → 404；不属于该会话 → 404', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    await app.inject({
      method: 'DELETE',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
    });
    const deleted = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    expect(deleted.statusCode).toBe(404);

    const otherConv = await createConversation(app, agentId);
    const wrong = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${otherConv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    expect(wrong.statusCode).toBe(404);
    await app.close();
  });

  it('PATCH 不扩展 Idempotency-Key：带 key 两次均执行（各写一条 revision，不判重）', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');
    const headers = { ...AUTH, 'idempotency-key': 'edit-key' };

    const r1 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers,
      payload: { content: 'v1' },
    });
    expect(r1.statusCode).toBe(200);
    const r2 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers,
      payload: { content: 'v1' },
    });
    expect(r2.statusCode).toBe(200);

    const revisions = await listRevisions(app, msg.id);
    expect(revisions).toHaveLength(2); // 两次都执行，不是重放
    const after = await new MessageRepository(t.db).findById(msg.id);
    expect(after?.content).toBe('v1');
    await app.close();
  });

  it('PATCH 空 content → 400', async () => {
    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: '' },
    });
    expect(res.statusCode).toBe(400);
    const ws = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: '   ' },
    });
    expect(ws.statusCode).toBe(400);
    await app.close();
  });

  it('settings 窗口值非法 → 回退默认 300s（窗口内仍可编辑）', async () => {
    const settingsRepo = new SettingsRepository(t.db);
    await settingsRepo.set('message_edit_window_seconds', 'abc', 'test'); // 非正整数

    const app = await makeApp();
    const agentId = await seedAgent();
    const conv = await createConversation(app, agentId);
    const msg = await postMessage(app, conv.id, 'v0');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/conversations/${conv.id}/messages/${msg.id}`,
      headers: AUTH,
      payload: { content: 'v1' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
