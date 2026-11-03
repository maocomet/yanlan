import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ConversationRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  MessageRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

/**
 * 6.1 · Tool call 读取 API（chat_backend_test）：
 * - `GET /tool-calls/:id`：返回完整 tool_call 行（arguments / result / error / status / 时间）；
 *   **Secret 绝不进入**（result / error_detail 深脱敏）；不存在 → 404；
 * - `GET /generations/:id`：工具信息只带摘要（6-8），完整结果不进入快照。
 */

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };

function testConfig(): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
  };
}

runIfDb('6.1 · Tool call 读取 API（chat_backend_test）', () => {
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

  async function seedGenWithToolCall(result: unknown = { url: 'https://example.com' }) {
    const gen = await new GenerationRepository(t.db).create({
      conversationId: convId,
      runtimeSnapshot: { runtime_type: 'external', model: 'mock' },
      systemPromptSnapshot: 'sp',
      status: 'completed',
      finishedAt: new Date(),
    });
    await new GenerationMessageLinkRepository(t.db).create({
      id: ulid(),
      generationId: gen.id,
      messageId: (await new MessageRepository(t.db).create({
        conversationId: convId,
        conversationSeq: await new MessageRepository(t.db).nextConversationSeq(convId),
        authorKind: 'user',
        role: 'user',
        content: 'M1',
        createdAt: new Date(),
      })).id,
      direction: 'input',
      seqInGeneration: 1,
      isTrigger: true,
      roleSnapshot: 'user',
      contentSnapshot: 'M1',
    });
    await new ToolCallRepository(t.db).create({
      id: 'tc1',
      generationId: gen.id,
      callSeq: 1,
      toolName: 'search',
      toolKind: 'builtin',
      arguments: { q: '北京', token: 'sk-arg-secret-0001' },
      result,
      status: 'completed',
      startedAt: new Date('2026-01-01T00:00:00Z'),
      finishedAt: new Date('2026-01-01T00:00:01Z'),
    });
    return gen;
  }

  it('GET /tool-calls/:id 返回完整行；result 深脱敏（Secret 绝不进入）', async () => {
    await seedGenWithToolCall({ url: 'https://example.com', auth: 'Bearer sk-live-abcdef-12345' });
    const app = buildApp({ db: t.db, config: testConfig() });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/tool-calls/tc1', headers: AUTH });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tool_call.tool_call_id).toBe('tc1');
      expect(body.tool_call.generation_id).toBeTruthy();
      expect(body.tool_call.call_seq).toBe(1);
      expect(body.tool_call.tool_name).toBe('search');
      expect(body.tool_call.tool_kind).toBe('builtin');
      expect(body.tool_call.status).toBe('completed');
      expect(body.tool_call.started_at).toBe('2026-01-01T00:00:00.000Z');
      expect(body.tool_call.finished_at).toBe('2026-01-01T00:00:01.000Z');
      // Secret 深脱敏：完整结果中的 sk- 不泄漏
      expect(JSON.stringify(body.tool_call.result)).not.toContain('sk-live-abcdef-12345');
      expect(JSON.stringify(body.tool_call.arguments)).not.toContain('sk-arg-secret-0001');
      expect(JSON.stringify(body)).not.toMatch(/sk-live-abcdef-12345|sk-arg-secret-0001/);
    } finally {
      await app.close();
    }
  });

  it('GET /tool-calls/:id 不存在 → 404', async () => {
    const app = buildApp({ db: t.db, config: testConfig() });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/tool-calls/nope', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('GET /generations/:id 快照只带工具摘要（大 result 不进入快照）', async () => {
    // 构造超大 result（摘要应截断）
    const big = { items: Array.from({ length: 100 }, (_, i) => ({ i, text: 'x'.repeat(200) })) };
    const gen = await seedGenWithToolCall(big);
    const app = buildApp({ db: t.db, config: testConfig() });
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${gen.id}`, headers: AUTH });
      expect(res.statusCode).toBe(200);
      const tool_calls = res.json().generation.tool_calls;
      expect(Array.isArray(tool_calls)).toBe(true);
      expect(tool_calls).toHaveLength(1);
      expect(tool_calls[0].tool_call_id).toBe('tc1');
      expect(tool_calls[0].status).toBe('completed');
      // 只带摘要：JSON 序列化远小于完整 result
      const serialized = JSON.stringify(tool_calls[0].result);
      expect(serialized.length).toBeLessThan(JSON.stringify(big).length);
      expect(serialized).toContain('[TRUNCATED_ITEMS]'); // 字段裁剪标记
    } finally {
      await app.close();
    }
  });
});
