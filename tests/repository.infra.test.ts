import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AuditLogRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationRepository,
  IdempotencyRecordRepository,
  MCPServerRepository,
  MessageRepository,
  ProviderConnectionRepository,
  RuntimeConfigRepository,
  SearchProviderConfigRepository,
  SettingsRepository,
  ToolCallRepository,
} from '../src/repository/index.js';
import type { ActorRow, GenerationRow } from '../src/repository/index.js';
import { ulid } from '../src/types/ulid.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

function fakeSlug(prefix: string): string {
  return `${prefix}-${ulid().toLowerCase()}`;
}

runIfDb('4.6-B · Infrastructure Repositories（chat_backend_test）', () => {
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

  async function seedActor(): Promise<ActorRow> {
    return new ActorRepository(t.db).create({ slug: fakeSlug('actor'), name: 'Agent' });
  }

  async function seedConversation(agentId: string) {
    return new ConversationRepository(t.db).create({ agentId });
  }

  async function seedGen(conversationId: string): Promise<GenerationRow> {
    return new GenerationRepository(t.db).create({
      conversationId,
      runtimeSnapshot: {},
      systemPromptSnapshot: 'sp',
      status: 'completed',
    });
  }

  describe('ProviderConnectionRepository（Secret 不泄漏）', () => {
    it('apiKeyCiphertext 存 BYTEA(Buffer)，读出仍为 Buffer 密文，无明文', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      // 模拟 SecretStore 加密后的密文（BYTEA 承载）：安全随机字节，与明文无关
      const plaintext = 'sk-or-very-secret-abc123';
      const cipher = randomBytes(32);
      const pc = await repo.create({
        provider: 'openrouter',
        name: 'OR 主连接',
        apiKeyCiphertext: cipher,
        keyRef: 'openrouter:sk_repo-test',
      });

      // 仓储只承载密文 Buffer：不解析、不解密、不回吐明文
      expect(pc.apiKeyCiphertext).toBeInstanceOf(Buffer);
      expect(pc.apiKeyCiphertext!.toString('utf8')).not.toContain(plaintext);

      const loaded = await repo.findById(pc.id);
      expect(loaded!.apiKeyCiphertext).toBeInstanceOf(Buffer);
      expect(loaded!.apiKeyCiphertext!.equals(cipher)).toBe(true); // 密文往返一致

      // 全量列举亦不透出明文
      const all = await repo.listAll();
      const joined = all.map((r) => [r.apiKeyCiphertext?.toString('utf8'), r.keyRef]).join(',');
      expect(joined).not.toContain(plaintext);
    });

    it('CRUD / listByProvider / update enabled', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      const pc = await repo.create({
        provider: 'glm', name: 'GLM', apiKeyCiphertext: Buffer.from('cipher'), status: 'untested', enabled: 1,
      });
      const updated = await repo.update(pc.id, { status: 'ok', enabled: 0 });
      expect(updated).toMatchObject({ status: 'ok', enabled: 0 });
      const list = await repo.listByProvider('glm');
      expect(list).toHaveLength(1);
      expect(list[0]!.name).toBe('GLM');
      expect(await repo.listEnabled()).toHaveLength(0);
    });

    it('CHECK 约束：非法 provider → 抛错', async () => {
      const repo = new ProviderConnectionRepository(t.db);
      await expect(
        repo.create({ provider: 'hacker', name: 'x', apiKeyCiphertext: Buffer.from('c') }),
      ).rejects.toThrow();
    });
  });

  describe('MCPServerRepository / AgentMCPLinkRepository', () => {
    it('mcp_server CRUD + name 唯一约束 + auth_token_ref 只存 ref', async () => {
      const repo = new MCPServerRepository(t.db);
      const srv = await repo.create({
        name: 'fuxia-mcp',
        url: 'https://mcp.example.com',
        authType: 'bearer',
        authTokenRef: 'mcp:fuxia:token',
      });
      expect(srv.authTokenRef).toBe('mcp:fuxia:token'); // secret_ref，不是 token 明文
      expect(srv.status).toBe('disconnected');

      await expect(repo.findByName('fuxia-mcp')).resolves.toMatchObject({ id: srv.id });
      await expect(repo.create({ name: 'fuxia-mcp', url: 'https://again' })).rejects.toThrow(); // UNIQUE
      await expect(repo.update(srv.id, { enabled: 0 })).resolves.toMatchObject({ enabled: 0 });
      await expect(repo.listEnabled()).resolves.toHaveLength(0);
    });

    it('agent_mcp_link CRUD / setEnabled / listEnabledServerIds / delete', async () => {
      const actor = await seedActor();
      const srv = await new MCPServerRepository(t.db).create({ name: fakeSlug('mcp'), url: 'https://m' });
      const linkRepo = new AgentMCPLinkRepository(t.db);
      await linkRepo.create({ agentId: actor.id, mcpServerId: srv.id, enabled: 1 });

      await expect(linkRepo.listByAgent(actor.id)).resolves.toHaveLength(1);
      await expect(linkRepo.findByAgentAndServer(actor.id, srv.id)).resolves.toMatchObject({ enabled: 1 });
      await expect(linkRepo.setEnabled(actor.id, srv.id, 0)).resolves.toMatchObject({ enabled: 0 });
      await expect(linkRepo.listEnabledServerIds(actor.id)).resolves.toEqual([]);
      await expect(linkRepo.setEnabled(actor.id, srv.id, 1)).resolves.toMatchObject({ enabled: 1 });
      await expect(linkRepo.listEnabledServerIds(actor.id)).resolves.toEqual([srv.id]);
      await expect(linkRepo.delete(actor.id, srv.id)).resolves.toBe(true);
      await expect(linkRepo.listByAgent(actor.id)).resolves.toHaveLength(0);
    });

    it('CASCADE：删 ai_actor → agent_mcp_link 连带删除；mcp_server 保留', async () => {
      const actor = await seedActor();
      const srv = await new MCPServerRepository(t.db).create({ name: fakeSlug('mcp'), url: 'https://m' });
      const linkRepo = new AgentMCPLinkRepository(t.db);
      await linkRepo.create({ agentId: actor.id, mcpServerId: srv.id });

      await new ActorRepository(t.db).delete(actor.id);
      expect(await countRows(t.pool, 'agent_mcp_link')).toBe(0);
      expect(await countRows(t.pool, 'mcp_server')).toBe(1);
    });
  });

  describe('RuntimeConfigRepository', () => {
    it('create / findByAgent（唯一）/ update', async () => {
      const actor = await seedActor();
      const repo = new RuntimeConfigRepository(t.db);
      const rc = await repo.create({
        agentId: actor.id, runtimeType: 'openrouter', model: 'gpt-4o', params: { temp: 0.7 },
      });
      expect(rc.params).toEqual({ temp: 0.7 });
      await expect(repo.findByAgent(actor.id)).resolves.toMatchObject({ model: 'gpt-4o' });
      await expect(repo.update(rc.id, { model: 'glm-4' })).resolves.toMatchObject({ model: 'glm-4' });
      // UNIQUE(agent_id)
      await expect(
        repo.create({ agentId: actor.id, runtimeType: 'glm', model: 'x' }),
      ).rejects.toThrow();
    });
  });

  describe('ToolCallRepository', () => {
    it('create / listByGeneration / updateStatus / nextCallSeq', async () => {
      const actor = await seedActor();
      const conv = await seedConversation(actor.id);
      const gen = await seedGen(conv.id);

      const repo = new ToolCallRepository(t.db);
      expect(await repo.nextCallSeq(gen.id)).toBe(1);
      const tc = await repo.create({
        generationId: gen.id, callSeq: 1, toolName: 'web_search', toolKind: 'builtin', arguments: { q: '檐岚' },
      });
      expect(tc.status).toBe('pending');

      await repo.create({ generationId: gen.id, callSeq: 2, toolName: 'mcp_call', toolKind: 'mcp' });
      expect(await repo.nextCallSeq(gen.id)).toBe(3);

      const list = await repo.listByGeneration(gen.id);
      expect(list.map((c) => c.callSeq)).toEqual([1, 2]);
      await expect(repo.updateStatus(tc.id, 'completed', { result: { ok: true }, finishedAt: new Date() }))
        .resolves.toMatchObject({ status: 'completed', result: { ok: true } });
      await expect(repo.findById(tc.id)).resolves.toMatchObject({ status: 'completed' });
    });
  });

  describe('SettingsRepository', () => {
    it('set/get/upsert/list/delete（JSONB value）', async () => {
      const repo = new SettingsRepository(t.db);
      await repo.set('message_edit_window_seconds', 300, '编辑窗口');
      await repo.set('sse_replay_retention_hours', 24);
      expect(await repo.get('message_edit_window_seconds')).toBe(300);

      await repo.set('message_edit_window_seconds', 600); // upsert 覆盖
      expect(await repo.get('message_edit_window_seconds')).toBe(600);
      expect(await countRows(t.pool, 'settings')).toBe(2);

      const map = await repo.getMany(['message_edit_window_seconds', 'sse_replay_retention_hours', 'nope']);
      expect(map.get('message_edit_window_seconds')).toBe(600);
      expect(map.has('nope')).toBe(false);

      expect(await repo.delete('sse_replay_retention_hours')).toBe(true);
      await expect(repo.get('sse_replay_retention_hours')).resolves.toBeUndefined();
      expect((await repo.list()).length).toBe(1);
    });
  });

  describe('ExternalRuntimeConfigRepository / SearchProviderConfigRepository', () => {
    it('external_runtime_config CRUD + name 唯一 + auth_token_ref 只存 ref', async () => {
      const repo = new ExternalRuntimeConfigRepository(t.db);
      const erc = await repo.create({
        name: 'fuxia-runtime', baseUrl: 'https://r.example.com', authTokenRef: 'external:service_token',
      });
      expect(erc.authTokenRef).toBe('external:service_token');
      await expect(repo.findByName('fuxia-runtime')).resolves.toMatchObject({ id: erc.id });
      await expect(repo.create({ name: 'fuxia-runtime', baseUrl: 'https://x' })).rejects.toThrow();
      await expect(repo.update(erc.id, { status: 'ok' })).resolves.toMatchObject({ status: 'ok' });
    });

    it('search_provider_config CRUD', async () => {
      const repo = new SearchProviderConfigRepository(t.db);
      const spc = await repo.create({
        provider: 'tavily', name: 'Tavily 主', apiKeyRef: 'tavily:key',
        apiKeyCiphertext: Buffer.from('encrypted-fixture-not-plaintext'), defaultMaxResults: 5,
      });
      expect(spc.apiKeyRef).toBe('tavily:key'); // 只存 ref
      // api_key_ciphertext BYTEA（Buffer）往返一致（密文不透明文由 Secret adapter 测试断言）
      expect(spc.apiKeyCiphertext).toBeInstanceOf(Buffer);
      expect(spc.apiKeyCiphertext!.equals(Buffer.from('encrypted-fixture-not-plaintext'))).toBe(true);
      await expect(repo.listByProvider('tavily')).resolves.toHaveLength(1);
      await expect(repo.update(spc.id, { defaultMaxResults: 10 })).resolves.toMatchObject({ defaultMaxResults: 10 });
      await expect(repo.findById(spc.id)).resolves.toMatchObject({ status: 'untested' });
    });
  });

  describe('AuditLogRepository（脱敏点集中）', () => {
    it('before/after 含 secret 字段 → 落库脱敏', async () => {
      const repo = new AuditLogRepository(t.db);
      const entry = await repo.create({
        actor: 'user',
        action: 'config.change',
        targetType: 'provider_connection',
        targetId: 'pc-1',
        before: { api_key: 'sk-leak-abc', name: '连接', enabled: 1 },
        after: { api_key: 'sk-leak-abc', name: '连接改', enabled: 0 },
        requestId: 'req-1',
      });
      expect(entry.before).toEqual({ api_key: '***', name: '连接', enabled: 1 });
      expect(entry.after).toEqual({ api_key: '***', name: '连接改', enabled: 0 });
      expect(JSON.stringify(entry)).not.toContain('sk-leak-abc');
    });

    it('listByTarget / list 游标 / deleteExpired', async () => {
      const repo = new AuditLogRepository(t.db);
      for (let i = 0; i < 3; i += 1) {
        await repo.create({ actor: 'system', action: 'x', targetType: 'agent', targetId: 'ag-1' });
      }
      const byTarget = await repo.listByTarget('agent', 'ag-1');
      expect(byTarget).toHaveLength(3);

      const page1 = await repo.list({ limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.next_cursor).not.toBeNull();
      const page2 = await repo.list({ limit: 2, cursor: page1.next_cursor! });
      expect(page2.items).toHaveLength(1);
      expect(page2.next_cursor).toBeNull();

      await t.pool.query(`UPDATE audit_log SET created_at = now() - interval '100 days'`);
      expect(await repo.deleteExpired(new Date(Date.now() - 90 * 24 * 3600 * 1000))).toBe(3);
      expect(await repo.count()).toBe(0);
    });
  });

  describe('IdempotencyRecordRepository', () => {
    it('create / findByScopeAndKey（UNIQUE）/ deleteExpired', async () => {
      const repo = new IdempotencyRecordRepository(t.db);
      const rec = await repo.create({
        scope: 'POST /api/v1/messages',
        idempotencyKey: 'key-1',
        requestHash: 'hash-1',
        resourceType: 'message',
        resourceId: 'msg-1',
        responseStatus: 201,
        responseSnapshot: { message: { id: 'msg-1' } },
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
      expect(rec.responseStatus).toBe(201);
      expect(rec.responseSnapshot).toEqual({ message: { id: 'msg-1' } });

      await expect(repo.findByScopeAndKey('POST /api/v1/messages', 'key-1'))
        .resolves.toMatchObject({ resourceId: 'msg-1' });

      // UNIQUE(scope, idempotency_key)
      await expect(
        repo.create({
          scope: 'POST /api/v1/messages',
          idempotencyKey: 'key-1',
          requestHash: 'hash-2',
          resourceType: 'message',
          resourceId: 'msg-2',
          responseStatus: 201,
          expiresAt: new Date(),
        }),
      ).rejects.toThrow();

      await t.pool.query(`UPDATE idempotency_record SET expires_at = now() - interval '1 hour'`);
      expect(await repo.deleteExpired(new Date())).toBe(1);
      expect(await repo.count()).toBe(0);
    });
  });

  describe('FK 删除策略（CASCADE / SET NULL / RESTRICT）', () => {
    it('message.agent_id → SET NULL；conversation.agent_id → RESTRICT', async () => {
      const actor = await seedActor();
      const conv = await seedConversation(actor.id);
      await new MessageRepository(t.db).create({
        conversationId: conv.id, conversationSeq: 1, authorKind: 'ai', agentId: actor.id, role: 'assistant', content: 'hi',
      });

      // conversation → ai_actor RESTRICT：删 agent 被拒
      await expect(new ActorRepository(t.db).delete(actor.id)).rejects.toThrow();

      // 删 conversation（CASCADE 删 message）后再删 agent 才可
      await new ConversationRepository(t.db).delete(conv.id);
      expect(await countRows(t.pool, 'message')).toBe(0);
      await expect(new ActorRepository(t.db).delete(actor.id)).resolves.toBe(true);
    });

    it('tool_call.mcp_server_id 删除 mcp_server → SET NULL', async () => {
      const actor = await seedActor();
      const conv = await seedConversation(actor.id);
      const gen = await seedGen(conv.id);
      const srv = await new MCPServerRepository(t.db).create({ name: fakeSlug('mcp'), url: 'https://m' });
      await new ToolCallRepository(t.db).create({
        generationId: gen.id, callSeq: 1, toolName: 'x', toolKind: 'mcp', mcpServerId: srv.id,
      });

      await new MCPServerRepository(t.db).delete(srv.id);
      const calls = await new ToolCallRepository(t.db).listByGeneration(gen.id);
      expect(calls[0]!.mcpServerId).toBeNull(); // SET NULL
    });
  });
});
