import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AuditLogRepository,
  ExternalRuntimeConfigRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
} from '../src/repository/index.js';
import { APP_SYNC_NOTIFIER, buildApp } from '../src/server/app.js';
import type { AgentRouteTestHooks } from '../src/routes/agent.js';
import { buildGate7ERuntimeToolsPut } from '../scripts/gate7-e-preflight.js';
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
  configuration_state: 'pending' | 'ready';
}
interface ProfileLike {
  agent_id: string;
  system_prompt: string;
  last_edited_by: string;
  ai_managed: unknown;
  user_managed: unknown;
  updated_at: string;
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
    await t?.pool.end();
  });

  async function makeApp(partial: Partial<AppConfig> = {}, agentRouteTestHooks?: AgentRouteTestHooks) {
    return buildApp({ config: testConfig(partial), db: t.db, logger: false, agentRouteTestHooks });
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

  async function createDeviceSession(app: Awaited<ReturnType<typeof makeApp>>): Promise<string> {
    const setup = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: AUTH,
      payload: { username: 'sync-owner', password: 'correct-horse-battery-9' },
    });
    expect(setup.statusCode).toBe(201);
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'sync-owner', password: 'correct-horse-battery-9' },
    });
    expect(login.statusCode).toBe(200);
    const raw = login.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
    expect(cookie).toBeTruthy();
    return cookie!;
  }

  /**
   * 直接落库一个 provider 连接（密文为占位 Buffer；RuntimeConfig 绑定只需存在 + provider 匹配）。
   * Gate 1 §2.2 起 PUT runtime 校验 model 在该 connection 下存在且 available——缺省给该连接
   * 预置 `openai/gpt-4o-mini` 与 `m` 两个可用模型（既有用例模型名），保持原契约通过。
   */
  async function seedProviderConnection(
    provider: 'openrouter' | 'glm' | 'deepseek',
    models: string[] = ['openai/gpt-4o-mini', 'm'],
  ): Promise<string> {
    const repo = new ProviderConnectionRepository(t.db);
    const row = await repo.create({
      provider,
      name: provider,
      apiKeyCiphertext: Buffer.from('fake-envelope'),
      keyRef: `${provider}:sk_fake`,
      status: 'ok',
      enabled: 1,
    });
    if (models.length > 0) {
      await new ProviderModelRepository(t.db).upsertMany(
        row.id,
        models.map((modelId) => ({ modelId })),
        new Date(),
      );
    }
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
    it('POST /agents → 201；原子创建 ai_actor + 可恢复 pending agent_profile', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const profile = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(profile).toBeDefined();
      expect(profile!.systemPrompt).toBe('');
      expect(profile!.lastEditedBy).toBe('user');
      expect(profile!.userManaged).toMatchObject({ configuration_state: 'pending' });
      expect(agent.configuration_state).toBe('pending');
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
      expect((list.json() as { agents: AgentLike[] }).agents[0]?.configuration_state).toBe('pending');

      const one = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH });
      expect(one.statusCode).toBe(200);
      const body = one.json() as { agent: AgentLike; profile: ProfileLike; runtime_config: unknown };
      expect(body.profile.system_prompt).toBe('');
      expect(body.runtime_config).toBeNull();
      expect(body.agent.configuration_state).toBe('pending');

      const nf = await app.inject({ method: 'GET', url: '/api/v1/agents/no-such', headers: AUTH });
      expect(nf.statusCode).toBe(404);
      await app.close();
    });

    it('PATCH /agents/:id：编辑基础资料且 slug 冲突 fail-closed', async () => {
      const app = await makeApp();
      const agent = await createAgent(app, 'editable-agent', '编辑前');
      await createAgent(app, 'occupied-agent', '占用者');
      const updated = await app.inject({
        method: 'PATCH', url: `/api/v1/agents/${agent.id}`, headers: AUTH,
        payload: { slug: 'edited-agent', name: '编辑后' },
      });
      expect(updated.statusCode).toBe(200);
      expect((updated.json() as { agent: AgentLike }).agent).toMatchObject({ slug: 'edited-agent', name: '编辑后' });
      const conflict = await app.inject({
        method: 'PATCH', url: `/api/v1/agents/${agent.id}`, headers: AUTH,
        payload: { slug: 'occupied-agent' },
      });
      expect(conflict.statusCode).toBe(409);
      const stored = await new ActorRepository(t.db).findById(agent.id);
      expect(stored).toMatchObject({ slug: 'edited-agent', name: '编辑后' });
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

    // ── 7.0 AgentProfile 补全：DTO 暴露 ai_managed / user_managed；user_managed 可写（部分合并） ──

    it('7.0 GET /agents/:id profile 含 ai_managed / user_managed 预留字段（jsonb 原样透传）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      // Gate 7.5 创建后保留可恢复配置状态；ai_managed 仍为空。
      const init = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH });
      const initBody = init.json() as { profile: ProfileLike };
      expect(initBody.profile.ai_managed).toEqual({});
      expect(initBody.profile.user_managed).toEqual({ configuration_state: 'pending' });

      // ai_managed 经仓储落库（7.0 只预留/暴露，不开放 AI 写通道；验证 DTO 透传不解释内部结构）
      await new AgentProfileRepository(t.db).upsert({
        agentId: agent.id,
        aiManaged: { personality: '冷静', interest: ['代码', '设计'] },
      });
      const one = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH });
      const body = one.json() as { profile: ProfileLike };
      expect(body.profile.ai_managed).toEqual({ personality: '冷静', interest: ['代码', '设计'] });
      await app.close();
    });

    it('7.0 PATCH profile：更新 user_managed 后读取回显；last_edited_by=user', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      const p1 = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { user_managed: { nickname: '阿岚', theme: { primary: '#123456' } } },
      });
      expect(p1.statusCode).toBe(200);
      const body1 = p1.json() as { profile: ProfileLike };
      expect(body1.profile.user_managed).toEqual({ configuration_state: 'pending', nickname: '阿岚', theme: { primary: '#123456' } });
      expect(body1.profile.last_edited_by).toBe('user');

      const one = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH });
      const body = one.json() as { profile: ProfileLike };
      expect(body.profile.user_managed).toEqual({ configuration_state: 'pending', nickname: '阿岚', theme: { primary: '#123456' } });
      await app.close();
    });

    it('7.0 PATCH profile：user_managed 部分合并不覆盖未提顶层键（a 保留、b 被覆盖）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      const p1 = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { user_managed: { a: 1, b: 2 } },
      });
      expect(p1.statusCode).toBe(200);

      const p2 = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { user_managed: { b: 3, c: 4 } },
      });
      expect(p2.statusCode).toBe(200);
      const body = p2.json() as { profile: ProfileLike };
      expect(body.profile.user_managed).toEqual({ configuration_state: 'pending', a: 1, b: 3, c: 4 });

      const stored = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(stored!.userManaged).toEqual({ configuration_state: 'pending', a: 1, b: 3, c: 4 });
      await app.close();
    });

    it('Gate 7.5 R1：配置状态不能经任意 user_managed 旁路写入', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const res = await app.inject({
        method: 'PATCH', url: `/api/v1/agents/${agent.id}/profile`, headers: AUTH,
        payload: { user_managed: { configuration_state: 'ready' } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
      expect((await new AgentProfileRepository(t.db).getByAgent(agent.id))?.userManaged).toEqual({ configuration_state: 'pending' });
      await app.close();
    });

    it('Gate 7.5 R1：pending 禁止会话；完成接口验证 Runtime、幂等置 ready 并推进 sync', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const pendingConversation = await app.inject({
        method: 'POST', url: '/api/v1/conversations', headers: { ...AUTH, 'idempotency-key': 'pending-conversation' },
        payload: { agent_id: agent.id, title: '不可创建' },
      });
      expect(pendingConversation.statusCode).toBe(409);
      expect(pendingConversation.json().error.code).toBe('invalid_state');
      const cookie = await createDeviceSession(app);
      const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
      expect(bootstrap.statusCode).toBe(200);
      const before = bootstrap.json().sync;
      expect(before.agents.find((item: AgentLike) => item.id === agent.id).configuration_state).toBe('pending');
      const incomplete = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/configuration/complete`, headers: AUTH, payload: {} });
      expect(incomplete.statusCode).toBe(409);

      const connId = await seedProviderConnection('openrouter');
      expect((await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o-mini' },
      })).statusCode).toBe(200);
      const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
      const beforeComplete = notifier.currentSeq();
      const complete = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/configuration/complete`, headers: AUTH, payload: {} });
      expect(complete.statusCode).toBe(200);
      expect(complete.json().agent.configuration_state).toBe('ready');
      expect(notifier.currentSeq()).toBe(beforeComplete + 1);
      const replay = await app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/configuration/complete`, headers: AUTH, payload: {} });
      expect(replay.statusCode).toBe(200);
      expect(notifier.currentSeq()).toBe(beforeComplete + 1);
      expect((await new AuditLogRepository(t.db).listByTarget('agent_profile', agent.id)).filter((row) => row.action === 'agent.configuration_complete')).toHaveLength(1);

      const changesResponse = await app.inject({ method: 'GET', url: `/api/v1/sync/changes?since=${encodeURIComponent(before.wall)}`, headers: { cookie } });
      expect(changesResponse.statusCode).toBe(200);
      const changes = changesResponse.json().sync;
      expect(changes.agents.find((item: AgentLike) => item.id === agent.id).configuration_state).toBe('ready');
      expect(Date.parse(changes.next_since)).toBeGreaterThan(Date.parse(before.wall));
      const readyConversation = await app.inject({
        method: 'POST', url: '/api/v1/conversations', headers: { ...AUTH, 'idempotency-key': 'ready-conversation' },
        payload: { agent_id: agent.id, title: '可以创建' },
      });
      expect(readyConversation.statusCode).toBe(201);
      await app.close();
    });

    it('Gate 7.5 R1：数据库未知状态在列表、详情、sync 与会话入口均 fail-closed', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const profile = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      await new AgentProfileRepository(t.db).upsert({ ...profile!, userManaged: { configuration_state: 'future-state' }, updatedAt: new Date() });
      const list = (await app.inject({ method: 'GET', url: '/api/v1/agents', headers: AUTH })).json();
      expect(list.agents[0].configuration_state).toBe('pending');
      const detail = (await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH })).json();
      expect(detail.agent.configuration_state).toBe('pending');
      const cookie = await createDeviceSession(app);
      const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
      expect(bootstrap.statusCode).toBe(200);
      const sync = bootstrap.json().sync;
      expect(sync.agents[0].configuration_state).toBe('pending');
      const conversation = await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: AUTH, payload: { agent_id: agent.id } });
      expect(conversation.statusCode).toBe(409);
      await app.close();
    });

    it('Gate 7.5 R1：profile PATCH 先锁时 complete 等待同一行锁，最终 ready 且普通字段保留', async () => {
      let targetId = '';
      let releasePatch!: () => void;
      let reportPatchLocked!: () => void;
      let reportCompleteAttempted!: () => void;
      const patchMayCommit = new Promise<void>((resolve) => { releasePatch = resolve; });
      const patchLocked = new Promise<void>((resolve) => { reportPatchLocked = resolve; });
      const completeAttempted = new Promise<void>((resolve) => { reportCompleteAttempted = resolve; });
      let completeLockReached = false;
      const app = await makeApp({}, {
        beforeProfileLock: async (operation, agentId) => {
          if (agentId === targetId && operation === 'configuration_complete') reportCompleteAttempted();
        },
        afterProfileLock: async (operation, agentId) => {
          if (agentId !== targetId) return;
          if (operation === 'profile_update') { reportPatchLocked(); await patchMayCommit; }
          if (operation === 'configuration_complete') completeLockReached = true;
        },
      });
      const agent = await createAgent(app);
      targetId = agent.id;
      const connId = await seedProviderConnection('openrouter');
      expect((await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o-mini' },
      })).statusCode).toBe(200);
      const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
      const before = notifier.currentSeq();
      const patching = app.inject({ method: 'PATCH', url: `/api/v1/agents/${agent.id}/profile`, headers: AUTH, payload: { tagline: '锁后合并' } });
      await patchLocked;
      const completing = app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/configuration/complete`, headers: AUTH, payload: {} });
      await completeAttempted;
      expect(completeLockReached).toBe(false);
      expect(notifier.currentSeq()).toBe(before);
      releasePatch();
      const [patched, completed] = await Promise.all([patching, completing]);
      expect(patched.statusCode).toBe(200);
      expect(completed.statusCode).toBe(200);
      const stored = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(stored?.tagline).toBe('锁后合并');
      expect(stored?.userManaged).toMatchObject({ configuration_state: 'ready' });
      expect(notifier.currentSeq()).toBe(before + 2);
      await app.close();
    });

    it('Gate 7.5 R1：complete 先锁提交时 profile PATCH 等待并基于 ready 最新值合并', async () => {
      let targetId = '';
      let releaseComplete!: () => void;
      let reportCompleteLocked!: () => void;
      let reportPatchAttempted!: () => void;
      const completeMayCommit = new Promise<void>((resolve) => { releaseComplete = resolve; });
      const completeLocked = new Promise<void>((resolve) => { reportCompleteLocked = resolve; });
      const patchAttempted = new Promise<void>((resolve) => { reportPatchAttempted = resolve; });
      let patchLockReached = false;
      const app = await makeApp({}, {
        beforeProfileLock: async (operation, agentId) => {
          if (agentId === targetId && operation === 'profile_update') reportPatchAttempted();
        },
        afterProfileLock: async (operation, agentId) => {
          if (agentId !== targetId) return;
          if (operation === 'configuration_complete') { reportCompleteLocked(); await completeMayCommit; }
          if (operation === 'profile_update') patchLockReached = true;
        },
      });
      const agent = await createAgent(app);
      targetId = agent.id;
      const connId = await seedProviderConnection('openrouter');
      expect((await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o-mini' },
      })).statusCode).toBe(200);
      const completing = app.inject({ method: 'POST', url: `/api/v1/agents/${agent.id}/configuration/complete`, headers: AUTH, payload: {} });
      await completeLocked;
      const patching = app.inject({ method: 'PATCH', url: `/api/v1/agents/${agent.id}/profile`, headers: AUTH, payload: { about: 'ready 后更新' } });
      await patchAttempted;
      expect(patchLockReached).toBe(false);
      releaseComplete();
      const [completed, patched] = await Promise.all([completing, patching]);
      expect(completed.statusCode).toBe(200);
      expect(patched.statusCode).toBe(200);
      const stored = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(stored?.about).toBe('ready 后更新');
      expect(stored?.userManaged).toMatchObject({ configuration_state: 'ready' });
      await app.close();
    });

    it('Gate 7.5 R1：profile PATCH 审计失败时资料回滚且不发送 sync.updated', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
      const before = notifier.currentSeq();
      const auditFailure = vi.spyOn(AuditLogRepository.prototype, 'create').mockRejectedValueOnce(new Error('injected profile audit failure'));
      const failed = await app.inject({ method: 'PATCH', url: `/api/v1/agents/${agent.id}/profile`, headers: AUTH, payload: { tagline: '不得提交' } });
      auditFailure.mockRestore();
      expect(failed.statusCode).toBe(500);
      const stored = await new AgentProfileRepository(t.db).getByAgent(agent.id);
      expect(stored?.tagline).toBeNull();
      expect(stored?.userManaged).toEqual({ configuration_state: 'pending' });
      expect(notifier.currentSeq()).toBe(before);
      await app.close();
    });

    it('7.0 PATCH profile：每次更新 updated_at 为 ISO 8601 且前移；last_edited_by=user', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      const first = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { tagline: 'v1' },
      });
      const t1 = (first.json() as { profile: ProfileLike }).profile.updated_at;
      expect(typeof t1).toBe('string');
      expect(Number.isNaN(Date.parse(t1 as string))).toBe(false);

      // 间隔 >1ms 保证 TIMESTAMPTZ 微秒级差必 >0（避免同毫秒抖动）
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      const second = await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: { tagline: 'v2' },
      });
      const secondBody = second.json() as { profile: ProfileLike };
      const t2 = secondBody.profile.updated_at;
      expect(typeof t2).toBe('string');
      expect(Number.isNaN(Date.parse(t2 as string))).toBe(false);
      expect(new Date(t2 as string).getTime()).toBeGreaterThan(new Date(t1 as string).getTime());
      expect(secondBody.profile.last_edited_by).toBe('user');
      await app.close();
    });

    it('7.0 AuditLog agent.profile_update before/after 无 Secret（user_managed 敏感键脱敏）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);

      await app.inject({
        method: 'PATCH',
        url: `/api/v1/agents/${agent.id}/profile`,
        headers: AUTH,
        payload: {
          system_prompt: 'sys',
          user_managed: { nickname: '阿岚', api_key: 'sk-fake-7abc' },
        },
      });

      const audit = new AuditLogRepository(t.db);
      const rows = (await audit.listAll()).filter((r) => r.action === 'agent.profile_update');
      expect(rows.length).toBeGreaterThan(0);
      const latest = rows.at(-1)!;
      const after = latest.after as { system_prompt?: string; user_managed?: Record<string, unknown> };
      expect(after?.system_prompt).toBe('sys');
      expect(after?.user_managed?.['api_key']).toBe('***');
      const joined = JSON.stringify(rows);
      expect(joined).not.toContain('sk-fake-7abc');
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

    it('POST /agents：认证、空白名称、持久幂等重放与冲突均 fail-closed', async () => {
      const app = await makeApp();
      const payload = { slug: 'idem-agent', name: '幂等助手', tagline: '简介', system_prompt: '安全提示' };
      const unauth = await app.inject({ method: 'POST', url: '/api/v1/agents', payload });
      expect(unauth.statusCode).toBe(401);
      const blank = await app.inject({ method: 'POST', url: '/api/v1/agents', headers: AUTH, payload: { slug: 'blank', name: '   ' } });
      expect(blank.statusCode).toBe(400);
      const headers = { ...AUTH, 'idempotency-key': 'gate75-agent-create' };
      const [first, replay] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/v1/agents', headers, payload }),
        app.inject({ method: 'POST', url: '/api/v1/agents', headers, payload }),
      ]);
      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.json()).toEqual(first.json());
      expect((await new ActorRepository(t.db).list({ limit: 10 })).items).toHaveLength(1);
      const agentId = first.json().agent.id as string;
      expect(await new AuditLogRepository(t.db).listByTarget('agent', agentId)).toHaveLength(1);
      const conflict = await app.inject({ method: 'POST', url: '/api/v1/agents', headers, payload: { ...payload, name: '不同请求' } });
      expect(conflict.statusCode).toBe(409);
      await app.close();
    });

    it('Gate 7 tools-only PUT：GET 完整 DTO 后保留 adapter/memory_recall/其余字段', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const extId = await seedExternalRuntimeConfig();
      const initial = await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: {
          runtime_type: 'external', external_runtime_config_id: extId, model: 'sonnet',
          params: { adapter: 'claude-code', memory_recall: { mode: 'off' }, keep: 1 },
          capabilities: { tools: false, streaming: true },
        },
      });
      expect(initial.statusCode).toBe(200);
      const before = (await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH })).json().runtime_config;
      const payload = buildGate7ERuntimeToolsPut(before, true);
      const updated = await app.inject({ method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH, payload });
      expect(updated.statusCode).toBe(200);
      const after = updated.json().runtime_config;
      expect(after).toMatchObject({
        runtime_type: 'external', external_runtime_config_id: extId, model: 'sonnet',
        params: before.params, capabilities: { tools: true, streaming: true },
      });
      expect(after.params).toEqual(before.params);
      await app.close();
    });

    it('external adapter：省略保持 generic；仅显式 claude-code 合法，其他值 fail-closed', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const extId = await seedExternalRuntimeConfig();
      const generic = await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'generic', params: { vendor: true } },
      });
      expect(generic.statusCode).toBe(200);
      const cc = await app.inject({
        method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
        payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'sonnet', params: { adapter: 'claude-code' } },
      });
      expect(cc.statusCode).toBe(200);
      for (const adapter of ['claude-cdoe', 'other', 1, null]) {
        const bad = await app.inject({
          method: 'PUT', url: `/api/v1/agents/${agent.id}/runtime`, headers: AUTH,
          payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'sonnet', params: { adapter } },
        });
        expect(bad.statusCode).toBe(400);
        expect(bad.json().error.code).toBe('validation_error');
      }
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

    // ── Gate 1 §2.2：保存 runtime_config 时校验 model 在该 connection 下存在且 available ──

    it('Gate1 PUT runtime：model 在该 connection 下不存在 → 400 validation_error（不落库）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter', ['known-model']);

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'not-in-list' },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe('validation_error');
      // 未落库：runtime_config 仍为空
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}`, headers: AUTH })).json()
          .runtime_config,
      ).toBeNull();
      await app.close();
    });

    it('Gate1 PUT runtime：model 存在但 available=0（已停用）→ 400 validation_error', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter', ['deprecated-model']);
      // 模拟上游不再返回该模型：软标记不可用（available=0，不硬删行）
      await new ProviderModelRepository(t.db).markMissingUnavailable(connId, [], new Date());

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'deprecated-model' },
      });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe('validation_error');
      await app.close();
    });

    it('Gate1 PUT runtime：model 存在且 available → 200（正常绑定）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter', ['openai/gpt-4o']);

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'openai/gpt-4o' },
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { runtime_config: RuntimeConfigLike }).runtime_config.model).toBe('openai/gpt-4o');
      await app.close();
    });

    it('Gate1 PUT runtime：ALLOW_CUSTOM_MODELS=true → 未知自定义模型放行 200（管理员兼容开关）', async () => {
      const app = await makeApp({ allowCustomModels: true });
      const agent = await createAgent(app);
      const connId = await seedProviderConnection('openrouter', []); // 无任何发现模型

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'openrouter', provider_connection_id: connId, model: 'custom/vendor-model' },
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { runtime_config: RuntimeConfigLike }).runtime_config.model).toBe('custom/vendor-model');
      await app.close();
    });

    it('Gate1 PUT runtime：external 不受模型校验影响（无 provider_connection）', async () => {
      const app = await makeApp();
      const agent = await createAgent(app);
      const extId = await seedExternalRuntimeConfig();

      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/agents/${agent.id}/runtime`,
        headers: AUTH,
        payload: { runtime_type: 'external', external_runtime_config_id: extId, model: 'any-custom' },
      });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });
});
