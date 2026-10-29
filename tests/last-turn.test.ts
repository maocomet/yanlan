import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  describe,
  it,
  expect,
  vi,
} from 'vitest';
import { sql } from 'drizzle-orm';
import {
  createTestDb,
  resolveTestDatabaseUrl,
  type TestDb,
} from './helpers/test-db.js';
import { buildApp } from '../src/server/app.js';
import {
  ActorRepository,
  ConversationRepository,
  MessageRepository,
  RuntimeConfigRepository,
  ProviderConnectionRepository,
  GenerationRepository,
  GenerationMessageLinkRepository,
  GenerationAttachmentLinkRepository,
  UserAccountRepository,
  AttachmentAssetRepository,
  MessageAttachmentRepository,
} from '../src/repository/index.js';
const url = resolveTestDatabaseUrl(),
  AUTH = { authorization: 'Bearer fictional-test-token' };
describe('API last turn (isolated DB, fake executor, no model calls)', () => {
  let t: TestDb,
    app: Awaited<ReturnType<typeof buildApp>>,
    cid: string,
    mid: string,
    pid: string,
    provider: string;
  const scheduled = vi.fn();
  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
    scheduled.mockClear();
    const actor = await new ActorRepository(t.db).create({
      slug: 'fictional',
      name: '虚构伙伴',
    });
    pid = actor.id;
    const connection = await new ProviderConnectionRepository(t.db).create({
      provider: 'openai-compatible',
      name: 'fake',
      baseUrl: 'https://example.com/v1',
      apiKeyCiphertext: Buffer.from('fictional'),
      keyRef: 'fictional-ref',
    });
    provider = connection.id;
    await new RuntimeConfigRepository(t.db).create({
      agentId: pid,
      runtimeType: 'openai-compatible',
      model: 'fictional-model',
      params: {},
      capabilities: {},
      providerConnectionId: provider,
    });
    const c = await new ConversationRepository(t.db).create({
      agentId: pid,
      title: 'fictional chat',
    });
    cid = c.id;
    const message = await new MessageRepository(t.db).create({
      conversationId: cid,
      conversationSeq: 1,
      authorKind: 'user',
      role: 'user',
      content: 'original',
      createdAt: new Date('2020-01-01'),
    });
    mid = message.id;
    app = await buildApp({
      db: t.db,
      logger: false,
      config: {
        host: '127.0.0.1',
        port: 0,
        nodeEnv: 'test',
        logLevel: 'silent',
        logRedact: true,
        maxRequestBodyBytes: 1048576,
        authToken: 'fictional-test-token',
      },
      generationExecutor: scheduled,
    });
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(async () => {
    await t.pool.end();
  });
  async function state() {
    const r = await app.inject({
      url: `/api/v1/conversations/${cid}/last-turn`,
      headers: AUTH,
    });
    expect(r.statusCode).toBe(200);
    return r.json();
  }
  async function gen() {
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/generations`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: { message_ids: [mid] },
    });
    expect(r.statusCode, r.body).toBe(202);
    return r.json().generation.generation_id as string;
  }
  async function finish(
    gid: string,
    status: 'completed' | 'failed' | 'aborted' = 'completed',
    text = 'reply-original',
  ) {
    const messages = new MessageRepository(t.db);
    const m = await messages.create({
      conversationId: cid,
      conversationSeq: await messages.nextConversationSeq(cid),
      authorKind: 'ai',
      agentId: pid,
      role: 'assistant',
      status: status === 'completed' ? 'complete' : 'error',
      content: text,
    });
    await new GenerationMessageLinkRepository(t.db).create({
      generationId: gid,
      messageId: m.id,
      direction: 'output',
      seqInGeneration: 1,
      isTrigger: false,
      roleSnapshot: 'assistant',
      contentSnapshot: text,
    });
    await new GenerationRepository(t.db).updateStatus(gid, status, {
      finishedAt: new Date(),
    });
    return m;
  }
  async function edit(
    content?: string,
    key = crypto.randomUUID(),
    prior?: Awaited<ReturnType<typeof state>>,
  ) {
    const s = prior || (await state());
    return app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/last-turn/generate`,
      headers: { ...AUTH, 'idempotency-key': key },
      payload: {
        message_id: mid,
        expected_content: s.content,
        expected_version: s.version,
        ...(content === undefined ? {} : { content }),
      },
    });
  }
  async function inputs(gid: string) {
    return (
      await new GenerationMessageLinkRepository(t.db).listInputsByGeneration(
        gid,
      )
    ).map((l) => l.contentSnapshot);
  }
  it.each([
    ["openai-compatible", "https://example.com/v1"],
    ["openrouter", "https://openrouter.ai/api/v1"],
    ["deepseek", "https://api.deepseek.com"],
    ["glm", "https://open.bigmodel.cn/api/paas/v4"],
  ])(
    "creates %s API generation with unreadable image/file placeholders",
    async (kind, baseUrl) => {
      await t.db.execute(
        sql`UPDATE provider_connection SET provider=${kind},base_url=${baseUrl} WHERE id=${provider}`,
      );
      await t.db.execute(
        sql`UPDATE runtime_config SET runtime_type=${kind} WHERE agent_id=${pid}`,
      );
      const user = await new UserAccountRepository(t.db).create({
        username: "attachment-test",
        passwordHash: "fictional",
      });
      for (const [ordinal, name, mime, type] of [
        [0, "fictional.png", "image/png", "image"],
        [
          1,
          "fictional.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "document",
        ],
      ] as const) {
        const asset = await new AttachmentAssetRepository(t.db).create({
          ownerUserId: user.id,
          storageKey: crypto.randomUUID(),
          originalName: name,
          mimeType: mime,
          sizeBytes: 10,
          sha256: "b".repeat(64),
          kind: type,
          status: "ready",
        });
        await new MessageAttachmentRepository(t.db).create({
          messageId: mid,
          attachmentId: asset.id,
          ordinal,
          role: "user",
        });
      }
      const gid = await gen();
      expect(await inputs(gid)).toEqual(["original"]);
      const links = await new GenerationAttachmentLinkRepository(
        t.db,
      ).listByGeneration(gid);
      expect(links).toHaveLength(2);
      for (const [index, link] of links.entries()) {
        expect(link.snapshot).toMatchObject({
          message_id: mid,
          content_part: {
            type: "derived_text",
            source: "placeholder",
            metadata: { processing_mode: "placeholder" },
          },
        });
        const snapshot = link.snapshot as { content_part: { text: string } };
        // Unsupported images deliberately expose only their filename; documents retain an honest unreadable marker.
        if(index===0)expect(snapshot.content_part.text).toBe("fictional.png");
        else expect(snapshot.content_part.text).toContain("未提供附件内容");
      }
      expect(scheduled).toHaveBeenCalledTimes(1);
    },
  );
  it('edits a completed last user message regardless of age, preserves revisions/generations and rebuilds snapshot', async () => {
    const old = await gen(),
      reply = await finish(old);
    const response = await edit('new content');
    expect(response.statusCode, response.body).toBe(202);
    const next = response.json().generation.generation_id;
    expect(await inputs(next)).toEqual(['new content']);
    expect(
      (await new GenerationRepository(t.db).findById(next))?.parentGenerationId,
    ).toBe(old);
    expect(
      (await new MessageRepository(t.db).findById(reply.id))?.content,
    ).toBe('reply-original');
    expect(
      (await t.pool.query('select content_before from message_revision')).rows,
    ).toEqual([{ content_before: 'original' }]);
    expect((await state()).hidden_message_ids).toContain(reply.id);
    expect(scheduled).toHaveBeenCalledTimes(2);
  });
  it.each(['pending', 'streaming'])(
    'confirms backend abort of %s before editing, with one active generation',
    async (status) => {
      const old = await gen();
      await new GenerationRepository(t.db).updateStatus(
        old,
        status as 'pending' | 'streaming',
      );
      const response = await edit('during stream');
      expect(response.statusCode, response.body).toBe(202);
      expect((await new GenerationRepository(t.db).findById(old))?.status).toBe(
        'aborted',
      );
      expect(
        (
          await t.pool.query(
            "select count(*)::int n from generation where status in ('pending','running','streaming')",
          )
        ).rows[0].n,
      ).toBe(1);
    },
  );
  it.each(['failed', 'aborted'])(
    'allows editing after %s and retains partial output',
    async (status) => {
      const old = await gen(),
        partial = await finish(old, status as 'failed' | 'aborted', 'partial');
      const response = await edit('after terminal');
      expect(response.statusCode, response.body).toBe(202);
      expect((await state()).hidden_message_ids).toContain(partial.id);
      expect(await inputs(response.json().generation.generation_id)).toEqual([
        'after terminal',
      ]);
    },
  );
  it('regenerates identical text without unnecessary revision, hides old answer and retains all versions', async () => {
    const old = await gen();
    await finish(old);
    const response = await edit();
    expect(response.statusCode, response.body).toBe(202);
    const next = response.json().generation.generation_id;
    await finish(next, 'completed', 'reply-second');
    expect(await inputs(next)).toEqual(['original']);
    expect((await state()).versions).toHaveLength(2);
    expect(
      (await t.pool.query('select count(*)::int n from message_revision'))
        .rows[0].n,
    ).toBe(0);
  });
  it('switches versions with their user revision; next context includes only the selected turn', async () => {
    const old = await gen(),
      a = await finish(old);
    const response = await edit('edited');
    expect(response.statusCode, response.body).toBe(202);
    const next = response.json().generation.generation_id,
      b = await finish(next, 'completed', 'reply-edited');
    const s = await state();
    const choose = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/last-turn/select`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: {
        message_id: mid,
        generation_id: old,
        expected_version: s.version,
      },
    });
    expect(choose.statusCode, choose.body).toBe(200);
    const reloaded = await state();
    expect(reloaded.content).toBe('original');
    expect(reloaded.hidden_message_ids).toContain(b.id);
    expect(reloaded.hidden_message_ids).not.toContain(a.id);
    const messages = new MessageRepository(t.db);
    const user = await messages.create({
      conversationId: cid,
      conversationSeq: await messages.nextConversationSeq(cid),
      authorKind: 'user',
      role: 'user',
      content: 'next question',
    });
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/generations`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: { message_ids: [user.id] },
    });
    expect(r.statusCode, r.body).toBe(202);
    expect(await inputs(r.json().generation.generation_id)).toEqual([
      'original',
      'reply-original',
      'next question',
    ]);
    const historical = await edit('too old');
    expect(historical.statusCode).toBe(409);
  });

  it('next turn sees the edited user and chosen reply, never the original user or discarded answer', async () => {
    const old = await gen();
    await finish(old);
    const changed = await edit('new user version');
    const selected = changed.json().generation.generation_id;
    await finish(selected, 'completed', 'new answer version');
    const messages = new MessageRepository(t.db),
      user = await messages.create({
        conversationId: cid,
        conversationSeq: await messages.nextConversationSeq(cid),
        authorKind: 'user',
        role: 'user',
        content: 'follow-up',
      });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/generations`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: { message_ids: [user.id] },
    });
    expect(response.statusCode, response.body).toBe(202);
    expect(await inputs(response.json().generation.generation_id)).toEqual([
      'new user version',
      'new answer version',
      'follow-up',
    ]);
  });
  it('legacy completed versions without a selection row choose only the latest applicable reply', async () => {
    const old = await gen();
    await finish(old);
    const newer = await gen();
    await finish(newer, 'completed', 'legacy-latest');
    await t.db.execute(
      sql`DELETE FROM chat_turn_selection WHERE message_id=${mid}`,
    );
    const messages = new MessageRepository(t.db),
      user = await messages.create({
        conversationId: cid,
        conversationSeq: await messages.nextConversationSeq(cid),
        authorKind: 'user',
        role: 'user',
        content: 'next legacy',
      });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/generations`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: { message_ids: [user.id] },
    });
    expect(response.statusCode, response.body).toBe(202);
    expect(await inputs(response.json().generation.generation_id)).toEqual([
      'original',
      'legacy-latest',
      'next legacy',
    ]);
  });
  it('stale edits cannot abort a newer active reply', async () => {
    const old = await gen();
    await finish(old);
    const stale = await state();
    const changed = await edit('current version');
    const active = changed.json().generation.generation_id;
    const rejected = await edit('outdated request', crypto.randomUUID(), stale);
    expect(rejected.statusCode).toBe(409);
    expect(
      (await new GenerationRepository(t.db).findById(active))?.status,
    ).toBe('pending');
  });
  it('a failed replacement does not make the edited user answered by an obsolete completed generation', async () => {
    const old = await gen();
    await finish(old);
    const changed = await edit('pending question');
    const next = changed.json().generation.generation_id;
    await finish(next, 'failed', 'failed partial');
    const unanswered = await new MessageRepository(
      t.db,
    ).listUnansweredUserMessages(cid);
    expect(unanswered.map((m) => m.id)).toContain(mid);
  });
  it('creation errors roll back edited text, revision and selected version together', async () => {
    const old = await gen();
    await finish(old);
    await t.db.execute(
      sql`UPDATE provider_connection SET enabled=0 WHERE id=${provider}`,
    );
    const response = await edit('should roll back');
    expect(response.statusCode).not.toBe(202);
    const s = await state();
    expect(s.content).toBe('original');
    expect(s.selected_generation_id).toBe(old);
    expect(s.versions).toHaveLength(1);
    expect(
      (await t.pool.query('select count(*)::int n from message_revision'))
        .rows[0].n,
    ).toBe(0);
  });
  it('concurrent duplicate requests and replay create exactly one replacement', async () => {
    const old = await gen();
    await finish(old);
    const s = await state(),
      key = crypto.randomUUID();
    const results = await Promise.all([
      edit('once', key, s),
      edit('once', key, s),
    ]);
    expect(results.some((r) => r.statusCode === 202)).toBe(true);
    const replay = await edit('once', key, s);
    expect(replay.statusCode, replay.body).toBe(202);
    expect((await state()).versions).toHaveLength(2);
    const conflict = await edit('again', crypto.randomUUID(), s);
    expect(conflict.statusCode).toBe(409);
  });
  it('rejects old retry snapshots after edits rather than restoring obsolete context', async () => {
    const old = await gen();
    await finish(old);
    const response = await edit('current');
    const next = response.json().generation.generation_id;
    await finish(next, 'completed', 'current reply');
    const retry = await app.inject({
      method: 'POST',
      url: `/api/v1/generations/${old}/retry`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: {},
    });
    expect(retry.statusCode).toBe(409);
  });
  it('does not edit or abort an external/Claude P conversation', async () => {
    await t.db.execute(
      sql`UPDATE runtime_config SET runtime_type='external',provider_connection_id=NULL WHERE agent_id=${pid}`,
    );
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${cid}/last-turn/generate`,
      headers: { ...AUTH, 'idempotency-key': crypto.randomUUID() },
      payload: {
        message_id: mid,
        expected_content: 'original',
        expected_version: 0,
        content: 'no',
      },
    });
    expect(response.statusCode).toBe(409);
    expect((await new MessageRepository(t.db).findById(mid))?.content).toBe(
      'original',
    );
    expect(scheduled).not.toHaveBeenCalled();
  });
});
