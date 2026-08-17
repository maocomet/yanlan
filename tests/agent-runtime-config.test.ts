import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ExternalRuntimeConfigRepository,
  ProviderConnectionRepository,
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

interface AgentLike {
  id: string;
  slug: string;
  name: string;
}
interface ProfileLike {
  agent_id: string;
  system_prompt: string;
  last_edited_by: string;
}
interface RuntimeConfigLike {
  id: string;
  agent_id: string;
  runtime_type: string;
  model: string;
  provider_connection_id: string | null;
  external_runtime_config_id: string | null;
}

runIfDb('5.7 · Agent / RuntimeConfig 配置管理 API（chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t.pool.end();
  });

  async function makeApp() {
    return buildApp({ config: testConfig(), db: t.db, logger: false });
  }

  async function createAgent(app: Awaited<ReturnType<typeof makeApp>>, slug = 'test-agent', name = '测试 Agent') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: AUTH,
      payload: { slug, name },
    });
    expect(res.statusCode).toBe(201);
    return res.json().agent as AgentLike;
  }

  /** 直接落库一个 provider 连接（密文为占位 Buffer；RuntimeConfig 绑定只需存在 + provider 匹配）。 */
  async function seedProviderConnection(provider: 'openrouter' | 'glm'): Promise<string> {
    const repo = new ProviderConnectionRepository(t.db);
    const row = await repo.create({
      provider,
      name: provider,
      apiKeyCiphertext: Buffer.from('fake-envelope'),
      keyRef: `${provider}:sk_fake`,
      status: 'ok',
      enabled: 1,
    });
    return row.id;
  }

  async function seedExternalRuntimeConfig(): Promise<string> {
    const repo = new ExternalRuntimeConfigRepository(t.db);
    const row = await repo.create({
      name: 'mock-external',
      baseUrl: 'http://mock-external.local',
      authTokenRef: 'external:token',
      capabilities: {},
    });
    return row.id;
  }

  describe('Agent API 最小集', () => {
    it('POST /agents → 201；原子创建 ai_actor + 空 agent_profile', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const profile = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(profile).toBeDefined();
      expect(profile!.systemPrompt).toBe('');
      expect(profile!.lastEditedBy).toBe('system');
      await app.close();
    });

    it('POST /agents slug 重复 → 409 conflict', async () => {
      const app = await makeApp();
      await createAgent(app, 'dup');
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers: AUTH,
        payload: { slug: 'dup', name: '另一个' },
      });
      expect(res.statusCode).toBe(409);
      expect((res.json() as { error: { code: string } }).error.code).toBe('conflict');
      await app.close();
    });

    it('POST /agents slug 非法（大写/下划线）→ 400 validation_error', async () => {
      const app = await makeApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers: AUTH,
        payload: { slug: 'Bad_Agent', name: 'x' },
      });
      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it('GET /agents 列表 + GET /agents/:id（含 profile + runtime_config=null）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const list = await app.inject({ method: 'GET', url: '/api/v1/agents', headers: AUTH });
      expect(list.statusCode).toBe(200);
      expect((list.json() as { agents: AgentLike[] }).agents).toHaveLength(1);

      const one = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH });
      expect(one.statusCode).toBe(200);
      const body = one.json() as { agent: AgentLike; profile: ProfileLike; runtime_config: unknown };
      expect(body.profile.system_prompt).toBe('');
      expect(body.runtime_config).toBeNull();

      const nf = await app.inject({ method: 'GET', url: '/api/v1/agents/no-such', headers: AUTH });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });

    it('PATCH /agents/:id/profile：更新 system_prompt（last_edited_by=user），partial 合并不丢 tagline', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      const p1 = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { tagline: '檐岚助手' },
      });
      expect(p1.statusCode).toBe(200);

      const p2 = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { system_prompt: '你是檐岚。' },
      });
      expect(p2.statusCode).toBe(200);
      const body = p2.json() as { profile: ProfileLike };
      expect(body.profile.system_prompt).toBe('你是檐岚。');
      expect(body.profile.last_edited_by).toBe('user');

      const stored = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(stored!.systemPrompt).toBe('你是檐岚。');
      expect(stored!.tagline).toBe('檐岚助手'); // 未提字段保留
      await app.close();
    });

    it('PATCH profile 空 body → 400；agent 不存在 → 404', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const empty = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: {},
      });
      expect(empty.statusCode).toBe(400);
      const nf = await app.inject({
        method: 'PATCH',
        url: '/api/v1/agents/no-such/profile',
        headers: AUTH,
        payload: { system_prompt: 'x' },
      });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });
  });

  describe('RuntimeConfig API', () => {
    it('PUT /agents/:id/runtime（openrouter）→ 200；绑定 provider_connection_id；不影响 Agent/Profile', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter');

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o-mini', params: { temperature: 0.7 } },
      });
      expect(res.statusCode).toBe(200);
      const rc = res.json().runtime_config as RuntimeConfigLike;
      expect(rc.runtime_type).toBe('openrouter');
      expect(rc.provider_connection_id).toBe(connId);
      expect(rc.model).toBe('openai/gpt-4o-mini');

      // 更换 Runtime 不影响 AI 身份 / Profile
      const actor = await new ActorRepository(t.db).findById(agent.id);
      expect(actor!.name).toBe('测试 Agent');
      const profile = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(profile!.systemPrompt).toBe('');

      // 幂等：再次 PUT 同配置 → update 而非新建（agent 至多一条 runtime_config）
      const again = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o-mini' },
      });
      expect(again.statusCode).toBe(200);
      expect((again.json() as { runtime_config: RuntimeConfigLike }).runtime_config.id).toBe(rc.id);
      await app.close();
    });

    it('PUT runtime：provider 与 runtime_type 不匹配 → 409；provider_connection 不存在 → 404', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const glmConn = await seedProviderConnection('glm');

      const mismatch = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: glmConn, model: 'x' },
      });
      expect(mismatch.statusCode).toBe(409);
      expect((mismatch.json() as { error: { code: string } }).error.code).toBe('conflict');

      const nf = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: 'no-such', model: 'x' },
      });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });

    it('PUT runtime：external → 200；provider→external 切换清空 provider_connection_id', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter');
      const extId = await seedExternalRuntimeConfig();

      await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'm' },
      });
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'mock-model' },
      });
      expect(res.statusCode).toBe(200);
      const rc = res.json().runtime_config as RuntimeConfigLike;
      expect(rc.runtime_type).toBe('external');
      expect(rc.external_runtime_config_id).toBe(extId);
      expect(rc.provider_connection_id).toBeNull();
      await app.close();
    });

    it('PUT runtime：非法 runtime_type → 400；external 缺 external_runtime_config_id → 400', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const badType = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'hacker', model: 'x' },
      });
      expect(badType.statusCode).toBe(400);

      const extMissing = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'external', model: 'x' },
      });
      expect(extMissing.statusCode).toBe(400);
      await app.close();
    });

    it('AuditLog：agent.create / profile_update / runtime_update 均落库，无 Secret', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter');
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { system_prompt: 'sys' },
      });
      await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'm' },
      });

      const audit = new AuditLogRepository(t.db);
      const rows = await audit.listAll();
      expect(rows.some((r) => r.action === 'agent.create')).toBe(true);
      expect(rows.some((r) => r.action === 'agent.profile_update')).toBe(true);
      expect(rows.some((r) => r.action === 'agent.runtime_update')).toBe(true);
      // AuditLog 脱敏：before/after 不出现敏感键值明文
      const joined = JSON.stringify(rows);
      expect(joined).not.toContain('ciphertext');
      await app.close();
    });
  });
});
