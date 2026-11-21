import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { buildApp } from '../src/server/app.js';
import { loadConfig } from '../src/config/load.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import {
  ActorRepository,
  AgentProfileRepository,
  ConversationRepository,
  DeviceSessionRepository,
  GenerationRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { DeviceSessionService } from '../src/auth/device-session.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { OpenRouterRuntime } from '../src/runtime/openrouter/runtime.js';
import { ulid } from '../src/types/ulid.js';

function makePngBuffer(width = 32, height = 32, seed = 1): Buffer {
  const buf = Buffer.alloc(40);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  buf.writeUInt32BE(seed, 32);
  return buf;
}

describe('Stickers V1 DB & Fastify Integration Tests', () => {
  let t: TestDb;
  let dir: string;
  let app: FastifyInstance;
  let secretStore: InMemorySecretStore;
  let cookie: string;
  let userId: string;
  let agentId: string;
  let conversationId: string;
  let connectionId: string;
  let embeddingCalls: Array<{ url: string; body: Record<string, unknown> }>;
  let embeddingShouldFail = false;
  let lastChatSystemPrompt = '';
  let nextAssistantReply = '123<表情：开心>456<表情：不存在的表情>789';
  let rngValues: number[] = [];

  beforeAll(async () => {
    const dbUrl = resolveTestDatabaseUrl();
    if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for stickers-v1.db.test.ts');
    t = await createTestDb(dbUrl);
    dir = await mkdtemp('/tmp/yanlan-stickers-db-test-');
    await migrate(drizzle(t.pool), { migrationsFolder: 'drizzle' });
  });

  afterAll(async () => {
    await app?.close();
    await t?.pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await app?.close();
    await t.truncateAll();
    // Ensure sticker tables are also clean
    await t.pool.query('TRUNCATE TABLE message_sticker_v1, sticker_asset_v1, sticker_function_model_v1 RESTART IDENTITY CASCADE');

    embeddingCalls = [];
    embeddingShouldFail = false;
    lastChatSystemPrompt = '';
    nextAssistantReply = '123<表情：开心>456<表情：不存在的表情>789';
    rngValues = [];

    secretStore = new InMemorySecretStore(randomBytes(32).toString('base64'));
    const user = await new UserAccountRepository(t.db).create({
      username: 'fictional-sticker-owner',
      passwordHash: 'unused',
    });
    userId = user.id;
    const issued = await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(userId, {});
    cookie = `yanlan_session=${issued.token}`;

    const actor = await new ActorRepository(t.db).create({
      slug: 'fictional-sticker-agent',
      name: '虚构表情伙伴',
    });
    agentId = actor.id;
    await new AgentProfileRepository(t.db).upsert({
      agentId,
      systemPrompt: '你是一位温柔的朋友。',
      userManaged: { configuration_state: 'ready' },
    });

    const conn = await new ProviderConnectionRepository(t.db).create({
      provider: 'openai-compatible',
      name: '虚构提供商',
      baseUrl: 'https://fixture.example/v1',
      keyRef: 'openai-compatible:sk_fictional',
      apiKeyCiphertext: Buffer.from(await secretStore.encrypt('sk-fictional-secret')),
      enabled: 1,
    });
    connectionId = conn.id;
    await new ProviderModelRepository(t.db).upsertMany(
      connectionId,
      [{ modelId: 'fixture-chat', contextLength: 32768 }],
      new Date(),
    );
    await new RuntimeConfigRepository(t.db).create({
      agentId,
      runtimeType: 'openai-compatible',
      providerConnectionId: connectionId,
      model: 'fixture-chat',
      params: {},
      capabilities: { tools: false },
    });

    const conv = await new ConversationRepository(t.db).create({
      agentId,
      title: '虚构表情会话',
    });
    conversationId = conv.id;

    const registry = new RuntimeRegistry().register('openai-compatible', () =>
      new OpenRouterRuntime({
        apiKey: 'sk-fictional-secret',
        runtimeIdentity: 'openai-compatible',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const sys = body.messages?.find((m) => m.role === 'system');
          lastChatSystemPrompt = String(sys?.content ?? '');
          const sse =
            'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: nextAssistantReply }, finish_reason: 'stop' }],
            }) +
            '\n\ndata: [DONE]\n\n';
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    );

    app = buildApp({
      db: t.db,
      logger: false,
      secretStore,
      runtimeRegistry: registry,
      stickerRng: () => (rngValues.length > 0 ? rngValues.shift()! : 0.25),
      stickerEmbeddingFetch: async (url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        embeddingCalls.push({ url: String(url), body: parsed });
        if (embeddingShouldFail) {
          return new Response(JSON.stringify({ error: { message: 'upstream embedding outage' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        const inputText = String(parsed.input ?? '');
        const dim = typeof parsed.dimensions === 'number' ? parsed.dimensions : 4;
        // Deterministic vector based on semantic content
        const isCheer = inputText.includes('加油') || inputText.includes('必胜') || inputText.includes('旗开得胜');
        const baseVec = isCheer ? [0.95, 0.31, 0.02, 0.01] : [0.02, 0.11, 0.98, 0.15];
        const vector = Array.from({ length: dim }, (_, i) => baseVec[i % baseVec.length]!);
        return Response.json({
          data: [{ index: 0, embedding: vector }],
          usage: { prompt_tokens: 8, total_tokens: 8 },
        });
      },
      config: loadConfig({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        YANLAN_ATTACHMENT_DIR: dir,
        AVATAR_DATA_DIR: `${dir}/avatars`,
      }),
    });
  });

  it('enforces authentication on all sticker endpoints and serves private sticker content with strict headers', async () => {
    const unauthList = await app.inject({ method: 'GET', url: '/api/v1/stickers' });
    expect(unauthList.statusCode).toBe(401);

    const pngBase64 = makePngBuffer(48, 48, 101).toString('base64');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/stickers',
      headers: { cookie },
      payload: {
        data_base64: pngBase64,
        mime_type: 'image/png',
        original_name: 'my_cat_file_name.png',
      },
    });
    expect(created.statusCode).toBe(201);
    const sticker = created.json().sticker;
    // Uploaded stickers MUST default to empty name ("") rather than filename!
    expect(sticker.name).toBe('');
    expect(sticker.normalized_name).toBe('');
    expect(sticker.width).toBe(48);
    expect(sticker.height).toBe(48);

    const unauthContent = await app.inject({
      method: 'GET',
      url: `/api/v1/stickers/${sticker.id}/content`,
    });
    expect(unauthContent.statusCode).toBe(401);

    const authContent = await app.inject({
      method: 'GET',
      url: `/api/v1/stickers/${sticker.id}/content`,
      headers: { cookie },
    });
    expect(authContent.statusCode).toBe(200);
    expect(authContent.headers['x-content-type-options']).toBe('nosniff');
    expect(authContent.headers['cache-control']).toContain('no-store');
    expect(authContent.headers['content-security-policy']).toContain("script-src 'none'");
  });

  it('supports batch multi-file upload, AST SVG sanitization, in-place naming, and unnamed sticker ID binding', async () => {
    const maliciousSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="evil()"><script>alert(1)</script><circle cx="32" cy="32" r="20" fill="#779977"/></svg>`;
    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stickers',
      headers: { cookie },
      payload: {
        items: [
          {
            data_base64: makePngBuffer(32, 32, 1).toString('base64'),
            mime_type: 'image/png',
            original_name: 'first.png',
          },
          {
            data_base64: Buffer.from(maliciousSvg, 'utf8').toString('base64'),
            mime_type: 'image/svg+xml',
            original_name: 'second.svg',
          },
          {
            data_base64: Buffer.from('not-an-image', 'utf8').toString('base64'),
            mime_type: 'image/png',
            original_name: 'bad.png',
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(201);
    const body = batchRes.json();
    expect(body.stickers).toHaveLength(2);
    expect(body.errors).toHaveLength(1);
    const [unnamedSticker, svgSticker] = body.stickers;
    expect(unnamedSticker.name).toBe('');
    expect(svgSticker.name).toBe('');

    // Verify stored SVG has <script> and onload stripped
    const svgContent = await app.inject({
      method: 'GET',
      url: `/api/v1/stickers/${svgSticker.id}/content`,
      headers: { cookie },
    });
    expect(svgContent.statusCode).toBe(200);
    expect(svgContent.body).not.toContain('<script');
    expect(svgContent.body).not.toContain('onload');
    expect(svgContent.body).toContain('<circle');

    // Send a user message clicking the unnamed sticker -> bound via sticker_bindings
    const msgUnnamed = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: {
        content: '前文<表情：表情>后文',
        sticker_bindings: [
          {
            occurrence_index: 0,
            name: '表情',
            sticker_id: unnamedSticker.id,
          },
        ],
      },
    });
    expect(msgUnnamed.statusCode).toBe(201);
    const segments1 = msgUnnamed.json().message.sticker_segments;
    expect(segments1).toHaveLength(3);
    expect(segments1[0]).toMatchObject({ kind: 'text', text: '前文' });
    expect(segments1[1]).toMatchObject({
      kind: 'sticker',
      sticker_id: unnamedSticker.id,
      available: true,
    });
    expect(segments1[2]).toMatchObject({ kind: 'text', text: '后文' });

    // Now name svgSticker in-place as "开心"
    const renameRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/stickers/${svgSticker.id}`,
      headers: { cookie },
      payload: { name: '开心' },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.json().sticker.name).toBe('开心');
    expect(renameRes.json().sticker.normalized_name).toBe('开心');

    // If user clicks unnamedSticker `<表情：表情>` but manually edits the tag to `<表情：开心>`,
    // the old unnamedSticker binding is invalidated and it resolves to svgSticker ("开心")!
    const msgEditedTag = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: {
        content: '123<表情：开心>456',
        sticker_bindings: [
          {
            occurrence_index: 0,
            name: '表情',
            sticker_id: unnamedSticker.id,
          },
        ],
      },
    });
    expect(msgEditedTag.statusCode).toBe(201);
    const segments2 = msgEditedTag.json().message.sticker_segments;
    expect(segments2).toHaveLength(3);
    expect(segments2[1]).toMatchObject({
      kind: 'sticker',
      sticker_id: svgSticker.id,
      name: '开心',
    });
  });

  it('randomly selects among duplicate-name stickers on first send, persists stable history, and preserves history after deletion', async () => {
    const s1 = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/stickers',
        headers: { cookie },
        payload: {
          data_base64: makePngBuffer(32, 32, 11).toString('base64'),
          mime_type: 'image/png',
          name: '开心',
        },
      })
    ).json().sticker;

    const s2 = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/stickers',
        headers: { cookie },
        payload: {
          data_base64: makePngBuffer(32, 32, 22).toString('base64'),
          mime_type: 'image/png',
          name: '开心',
        },
      })
    ).json().sticker;

    // Trial 1 with rng=0.1 -> picks first candidate; Trial 2 with rng=0.9 -> picks second candidate
    rngValues.push(0.1, 0.9);
    const m1 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '第一条<表情：开心>' },
      })
    ).json().message;

    const m2 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '第二条<表情：开心>' },
      })
    ).json().message;

    const picked1 = m1.sticker_segments.find((s: { kind: string }) => s.kind === 'sticker').sticker_id;
    const picked2 = m2.sticker_segments.find((s: { kind: string }) => s.kind === 'sticker').sticker_id;
    expect(new Set([picked1, picked2])).toEqual(new Set([s1.id, s2.id]));

    // Delete s1 from the user's collection
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/stickers/${s1.id}`,
      headers: { cookie },
    });
    expect(delRes.statusCode).toBe(200);

    // Active collection only lists s2
    const listAfterDel = (
      await app.inject({ method: 'GET', url: '/api/v1/stickers', headers: { cookie } })
    ).json().stickers;
    expect(listAfterDel.map((s: { id: string }) => s.id)).toEqual([s2.id]);

    // Historical GET /messages still returns the exact persisted sticker_id for both m1 and m2,
    // and GET /api/v1/stickers/:s1/content still serves the image for historical messages!
    const history = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie },
      })
    ).json().messages;
    const histM1 = history.find((m: { id: string }) => m.id === m1.id);
    const histM2 = history.find((m: { id: string }) => m.id === m2.id);
    expect(histM1.sticker_segments.find((s: { kind: string }) => s.kind === 'sticker').sticker_id).toBe(picked1);
    expect(histM2.sticker_segments.find((s: { kind: string }) => s.kind === 'sticker').sticker_id).toBe(picked2);

    const deletedContentStillReadableForHistory = await app.inject({
      method: 'GET',
      url: `/api/v1/stickers/${s1.id}/content`,
      headers: { cookie },
    });
    expect(deletedContentStillReadableForHistory.statusCode).toBe(200);
  });

  it('injects STICKER_PROMPT only when active named stickers exist and resolves AI message.completed sticker segments', async () => {
    // 1. With 0 stickers, system prompt must NOT include STICKER_PROMPT
    const mUser1 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '你好呀' },
      })
    ).json().message;

    const gen1 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [mUser1.id] },
      })
    ).json().generation;

    for (let i = 0; i < 60; i += 1) {
      const g = await new GenerationRepository(t.db).findById(gen1.generation_id);
      if (g?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(lastChatSystemPrompt).not.toContain('[可选表情包格式]');

    // 2. Upload and name a sticker "开心", then generate again -> STICKER_PROMPT is injected and AI reply segments are persisted!
    const createdSticker = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/stickers',
        headers: { cookie },
        payload: {
          data_base64: makePngBuffer(32, 32, 77).toString('base64'),
          mime_type: 'image/png',
          name: '开心',
        },
      })
    ).json().sticker;

    const mUser2 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { content: '再来聊聊天' },
      })
    ).json().message;

    const gen2 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/generations`,
        headers: { cookie, 'idempotency-key': ulid() },
        payload: { message_ids: [mUser2.id] },
      })
    ).json().generation;

    for (let i = 0; i < 60; i += 1) {
      const g = await new GenerationRepository(t.db).findById(gen2.generation_id);
      if (g?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(lastChatSystemPrompt).toContain('[可选表情包格式]');

    const msgs = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie },
      })
    ).json().messages;
    const latestAi = msgs.find((m: { generation_id?: string; role: string }) => m.generation_id === gen2.generation_id && m.role === 'assistant');
    expect(latestAi).toBeDefined();
    expect(latestAi.sticker_segments).toEqual([
      { index: 0, kind: 'text', text: '123' },
      {
        index: 1,
        kind: 'sticker',
        sticker_id: createdSticker.id,
        name: '开心',
        raw_token: '<表情：开心>',
        mime_type: 'image/png',
        content_url: `/api/v1/stickers/${createdSticker.id}/content`,
        available: true,
      },
      { index: 2, kind: 'text', text: '456<表情：不存在的表情>789' },
    ]);
  });

  it('isolates dedicated Sticker Embedding functional model from memory embedding tables, handles dimension changes, and falls back silently on outage', async () => {
    // Upload sticker named "加油打气"
    const cheerSticker = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/stickers',
        headers: { cookie },
        payload: {
          data_base64: makePngBuffer(32, 32, 99).toString('base64'),
          mime_type: 'image/png',
          name: '加油打气',
        },
      })
    ).json().sticker;

    // Configure dedicated Sticker Embedding model (dimensions: 4)
    const getModel0 = await app.inject({
      method: 'GET',
      url: '/api/v1/function-models/stickers',
      headers: { cookie },
    });
    expect(getModel0.statusCode).toBe(200);
    expect(getModel0.json().model.status).toBe('unconfigured');

    const saveModel1 = await app.inject({
      method: 'PUT',
      url: '/api/v1/function-models/stickers',
      headers: { cookie },
      payload: {
        version: 0,
        selection: {
          connection_id: connectionId,
          model: 'text-embedding-3-small',
          dimensions: 4,
        },
      },
    });
    expect(saveModel1.statusCode).toBe(200);
    expect(saveModel1.json().model.version).toBe(1);

    // Trigger reindex and verify memory_function_model_v2 & memory_recall_embedding_v3 remain completely untouched (0 rows)
    const reindexRes = await app.inject({
      method: 'POST',
      url: '/api/v1/function-models/stickers/reindex',
      headers: { cookie },
    });
    expect(reindexRes.statusCode).toBe(200);
    expect(reindexRes.json().indexed).toBe(1);

    const memModelCount = (await t.pool.query('SELECT count(*)::int AS n FROM memory_function_model_v2')).rows[0].n;
    const memEmbedCount = (await t.pool.query('SELECT count(*)::int AS n FROM memory_recall_embedding_v3')).rows[0].n;
    expect(memModelCount).toBe(0);
    expect(memEmbedCount).toBe(0);

    // Verify outbound embedding payload only contains sticker name/aliases (never image bytes or chat context)
    expect(embeddingCalls.length).toBeGreaterThanOrEqual(1);
    const firstCallBody = JSON.stringify(embeddingCalls[0]!.body);
    expect(firstCallBody).toContain('加油打气');
    expect(firstCallBody).not.toContain('iVBOR');

    // Match via Stage 4 embedding query ("旗开得胜" -> matches "加油打气")
    const msgVecMatch = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: { content: '祝你<表情：旗开得胜>！' },
    });
    expect(msgVecMatch.statusCode).toBe(201);
    expect(msgVecMatch.json().message.sticker_segments).toHaveLength(3);
    expect(msgVecMatch.json().message.sticker_segments[1].sticker_id).toBe(cheerSticker.id);

    // Change dimensions from 4 to 8 -> invalidates old 4-dim vectors and re-indexes at 8 dims
    const saveModel2 = await app.inject({
      method: 'PUT',
      url: '/api/v1/function-models/stickers',
      headers: { cookie },
      payload: {
        version: 1,
        selection: {
          connection_id: connectionId,
          model: 'text-embedding-3-small',
          dimensions: 8,
        },
      },
    });
    expect(saveModel2.statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: '/api/v1/function-models/stickers/reindex',
      headers: { cookie },
    });
    const updatedRow = (
      await t.pool.query('SELECT embedding_dimensions, embedding_state FROM sticker_asset_v1 WHERE id = $1', [
        cheerSticker.id,
      ])
    ).rows[0];
    expect(updatedRow.embedding_dimensions).toBe(8);
    expect(updatedRow.embedding_state).toBe('ready');

    // Simulate upstream embedding 503 outage -> must fall back silently without failing message creation!
    embeddingShouldFail = true;
    const msgDuringOutage = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: { content: '本地匹配依然可用<表情：加油打气>以及未知词<表情：随便说说>' },
    });
    expect(msgDuringOutage.statusCode).toBe(201);
    expect(msgDuringOutage.json().message.sticker_segments[1].sticker_id).toBe(cheerSticker.id);
  });

  it('ignores legacy （）名称（） on new sends while preserving already-persisted legacy message_sticker_v1 rows', async () => {
    const happySticker = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/stickers',
        headers: { cookie },
        payload: {
          data_base64: makePngBuffer(32, 32, 55).toString('base64'),
          mime_type: 'image/png',
          name: '开心',
        },
      })
    ).json().sticker;

    // New send using legacy syntax should NOT resolve to sticker segments
    const newLegacyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/conversations/${conversationId}/messages`,
      headers: { cookie, 'idempotency-key': ulid() },
      payload: { content: '旧语法（）开心（）不解析' },
    });
    expect(newLegacyRes.statusCode).toBe(201);
    expect(newLegacyRes.json().message.sticker_segments).toBeUndefined();

    // Pre-existing historical message already persisted in message_sticker_v1 with legacy （）开心（）
    const legacyMsgId = newLegacyRes.json().message.id as string;
    const contentHash = createHash('sha256').update('旧语法（）开心（）不解析').digest('hex');
    const legacySegments = [
      { index: 0, kind: 'text', text: '旧语法' },
      {
        index: 1,
        kind: 'sticker',
        sticker_id: happySticker.id,
        name: '开心',
        raw_token: '（）开心（）',
        mime_type: 'image/png',
        content_url: `/api/v1/stickers/${happySticker.id}/content`,
        available: true,
      },
      { index: 2, kind: 'text', text: '不解析' },
    ];
    await t.pool.query(
      `INSERT INTO message_sticker_v1 (message_id, content_hash, conversation_id, role, segments)
       VALUES ($1, $2, $3, 'user', $4::jsonb)`,
      [legacyMsgId, contentHash, conversationId, JSON.stringify(legacySegments)],
    );

    const history = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: { cookie },
      })
    ).json().messages;
    const found = history.find((m: { id: string }) => m.id === legacyMsgId);
    expect(found.sticker_segments).toHaveLength(3);
    expect(found.sticker_segments[1].sticker_id).toBe(happySticker.id);
  });
});
