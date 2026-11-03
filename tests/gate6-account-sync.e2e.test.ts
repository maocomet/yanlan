/**
 * v0.2 Gate 6 · 账号 / 设备会话 / 同步 / 偏好 E2E（chat_backend_test，真实 DB）。
 *
 * 覆盖任务书 §8.3 / §8.4 / §8.5：
 * - setup → login（签发 device session，HttpOnly cookie）→ 设备列表 → 撤销 → 已撤销设备 401；
 * - 登录失败统一 invalid_credentials（不枚举账号）；登录限流 429；refresh 滚动续期；
 * - recover 一次性恢复码：重置密码 + 吊销全部设备 + 恢复码一次性；
 * - me/preferences：version + ETag + If-Match 防覆盖（409 version_conflict）+ merge 深合并；
 * - sync/bootstrap 快照（Agent / 会话+消息数 / 偏好 / Provider·MCP 脱敏 / 设备）；
 * - sync/changes 增量（watermark 游标）、幂等重放、since 过期 → reset=true；
 * - sync.updated SSE 失效通知（经 APP_SYNC_NOTIFIER 总线验证）；
 * - PWA Cache-Control：所有 /api/ 响应 no-store。
 *
 * 硬约束：本测试无 AUTH_TOKEN（device-session 是唯一身份来源）；Secret 不入响应 / SSE。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashRecoveryCode } from '../src/auth/password.js';
import { AuthService } from '../src/auth/auth-service.js';
import { setAgentConfigurationState } from '../src/agent/configuration-state.js';
import type { AppConfig } from '../src/config/types.js';
import { TransactionManager } from '../src/db/db.js';
import {
  AvatarAssetRepository,
  AgentProfileRepository,
  DeviceSessionRepository,
  MCPServerRepository,
  SyncTombstoneRepository,
  UserAccountRepository,
} from '../src/repository/index.js';
import { InMemorySecretStore } from '../src/secret/index.js';
import { BridgeGenerationRegistry } from '../src/mcp-bridge/index.js';
import { APP_SYNC_NOTIFIER, buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    // 无 authToken：Gate 6 设备会话是唯一身份来源（证明 cookie-only 认证链路）。
    sessionTtlSeconds: 3600,
    syncRetentionSeconds: 60,
    // 默认放宽限流（多用例同账号多次认证不互相干扰）；显式限流用例单独用小值。
    authRateLimitPerMinute: 100,
    // 首次 setup 的 bootstrap 凭证（复用 AUTH_TOKEN 或独立 BOOTSTRAP_SECRET）。
    bootstrapSecret: 'test-bootstrap-secret',
    ...partial,
  };
}

/** 从 inject 响应提取 `yanlan_session=<token>` 完整 Cookie 头。 */
function cookieFrom(res: { headers: Record<string, string | string[] | undefined> }): string {
  const sc = res.headers['set-cookie'];
  const raw = Array.isArray(sc) ? sc[0] : sc;
  if (raw === undefined) throw new Error('no set-cookie in response');
  return raw.split(';')[0]!;
}

runIfDb('v0.2 Gate 6 · 账号 / 设备会话 / 同步 / 偏好（chat_backend_test）', () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  afterAll(async () => {
    await t?.pool.end();
  }, 120_000);

  const fakeSlug = (p: string): string => `${p}-${ulid().toLowerCase()}`;
  const USER = { username: 'owner', password: 'correct-horse-battery-9' };

  function makeApp(partial: Partial<AppConfig> = {}) {
    return buildApp({
      config: testConfig(partial),
      db: t.db,
      logger: false,
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  /** 带 secretStore 的 app（启用 MCP / External Runtime 管理路由，P1-2/P1-3/R3-1/R3-2 用）。 */
  function makeSecretApp(partial: Partial<AppConfig> = {}, mcpTestHooks?: { beforeCommit?: () => Promise<void> }) {
    return buildApp({
      config: testConfig(partial),
      db: t.db,
      logger: false,
      secretStore: new InMemorySecretStore('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
      mcpRouteTestHooks: mcpTestHooks,
    });
  }

  /** 真实 buildApp + auth plugin + session-only routes；不使用简化 fixture 提前拦截。 */
  function makeSessionGuardApp(partial: Partial<AppConfig> = {}) {
    return buildApp({
      config: testConfig({ authToken: 'legacy-bearer-token', ...partial }),
      db: t.db,
      logger: false,
      bridgeRegistry: new BridgeGenerationRegistry(),
      ssePingIntervalMs: 5000,
      sseChannelIdleMs: 300,
    });
  }

  /** 从 app 取全局 sync 通知总线（测试断言 bump）。 */
  function notifierOf(app: Awaited<ReturnType<typeof makeApp>>): { currentSeq(): number } {
    return (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as { currentSeq(): number };
  }

  async function setup(app: Awaited<ReturnType<typeof makeApp>>, username = USER.username, password = USER.password) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: { authorization: 'Bearer test-bootstrap-secret' },
      payload: { username, password },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { recovery_code: string };
    return body.recovery_code;
  }

  async function login(app: Awaited<ReturnType<typeof makeApp>>, username = USER.username, password = USER.password) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username, password },
    });
    return res;
  }

  describe('§8.3 账号与设备会话', () => {
    it('session guard：Bearer-only 对 approval/sync/preferences 稳定 401，真实 device cookie 保持成功', { timeout: 60_000 }, async () => {
      const app = makeSessionGuardApp();
      try {
        await t.truncateAll();
        await setup(app);
        const loginRes = await login(app);
        expect(loginRes.statusCode).toBe(200);
        const cookie = cookieFrom(loginRes);
        const bearer = { authorization: 'Bearer legacy-bearer-token' };

        for (const url of [
          '/api/v1/tool-approvals',
          '/api/v1/sync/bootstrap',
          '/api/v1/sync/changes',
          '/api/v1/me/preferences',
        ]) {
          const res = await app.inject({ method: 'GET', url, headers: bearer });
          expect(res.statusCode, `${url} Bearer-only`).toBe(401);
          expect((res.json() as { error: { code: string } }).error.code).toBe('session_invalid');
        }

        const missing = await app.inject({ method: 'GET', url: '/api/v1/tool-approvals' });
        expect(missing.statusCode).toBe(401);
        expect((missing.json() as { error: { code: string } }).error.code).toBe('authentication_error');
        const invalid = await app.inject({ method: 'GET', url: '/api/v1/tool-approvals', headers: { cookie: 'yanlan_session=invalid' } });
        expect(invalid.statusCode).toBe(401);
        expect((invalid.json() as { error: { code: string } }).error.code).toBe('session_invalid');

        for (const url of [
          '/api/v1/tool-approvals',
          '/api/v1/sync/bootstrap',
          '/api/v1/sync/changes',
          '/api/v1/me/preferences',
        ]) {
          const res = await app.inject({ method: 'GET', url, headers: { cookie } });
          expect(res.statusCode, `${url} device cookie`).toBe(200);
        }
      } finally {
        await app.close();
      }
    });

    it('setup → login → devices → 撤销 → 已撤销设备立即 401', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const loginRes = await login(app);
        expect(loginRes.statusCode).toBe(200);
        const cookie = cookieFrom(loginRes);

        const sessionRes = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
        expect(sessionRes.statusCode).toBe(200);
        expect((sessionRes.json() as { authenticated: boolean }).authenticated).toBe(true);

        const devicesRes = await app.inject({ method: 'GET', url: '/api/v1/auth/devices', headers: { cookie } });
        expect(devicesRes.statusCode).toBe(200);
        const devices = (devicesRes.json() as { devices: Array<{ id: string; is_current: boolean }> }).devices;
        expect(devices).toHaveLength(1);
        expect(devices[0]!.is_current).toBe(true);

        // 撤销当前设备 → 同一 cookie 下一次 API 立即 401
        const revokeRes = await app.inject({ method: 'DELETE', url: `/api/v1/auth/devices/${devices[0]!.id}`, headers: { cookie } });
        expect(revokeRes.statusCode).toBe(200);
        const afterRevoke = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
        expect(afterRevoke.statusCode).toBe(401);
        expect((afterRevoke.json() as { error: { code: string } }).error.code).toBe('session_invalid');
      } finally {
        await app.close();
      }
    });

    it('登录失败统一 invalid_credentials（不枚举账号）；未知账号同码', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const wrongPw = await login(app, USER.username, 'wrong-password');
        expect(wrongPw.statusCode).toBe(401);
        expect((wrongPw.json() as { error: { code: string } }).error.code).toBe('invalid_credentials');
        const unknown = await login(app, 'ghost-user', USER.password);
        expect(unknown.statusCode).toBe(401);
        expect((unknown.json() as { error: { code: string } }).error.code).toBe('invalid_credentials');
      } finally {
        await app.close();
      }
    });

    it('登录限流 429（AUTH_RATE_LIMIT_PER_MINUTE）', { timeout: 60_000 }, async () => {
      const app = makeApp({ authRateLimitPerMinute: 3 });
      try {
        await t.truncateAll();
        await setup(app);
        for (let i = 0; i < 3; i += 1) {
          await login(app, USER.username, 'wrong-password');
        }
        const blocked = await login(app, USER.username, 'wrong-password');
        expect(blocked.statusCode).toBe(429);
        expect((blocked.json() as { error: { code: string } }).error.code).toBe('rate_limit');
      } finally {
        await app.close();
      }
    });

    it('refresh 滚动续期', { timeout: 60_000 }, async () => {
      const app = makeApp({ sessionTtlSeconds: 3600 });
      try {
        await t.truncateAll();
        await setup(app);
        const loginRes = await login(app);
        const cookie = cookieFrom(loginRes);
        const refreshRes = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie } });
        expect(refreshRes.statusCode).toBe(200);
        const expires = (refreshRes.json() as { expires_at: string }).expires_at;
        expect(Date.parse(expires)).toBeGreaterThan(Date.now());
        // refresh 后 cookie 仍有效
        const sessionRes = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
        expect(sessionRes.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it('recover：一次性恢复码 → 重置密码 + 吊销全部设备；恢复码不可复用', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        const code = await setup(app);
        const loginRes = await login(app);
        const cookie = cookieFrom(loginRes);

        const newPassword = 'new-secure-password-123';
        const recoverRes = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/recover',
          payload: { username: USER.username, recovery_code: code, new_password: newPassword },
        });
        expect(recoverRes.statusCode).toBe(200);
        const revoked = (recoverRes.json() as { revoked_sessions: number }).revoked_sessions;
        expect(revoked).toBeGreaterThanOrEqual(1);

        // 旧密码失效；旧设备已吊销；新密码可登录
        expect((await login(app, USER.username, USER.password)).statusCode).toBe(401);
        expect((await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } })).statusCode).toBe(401);
        expect((await login(app, USER.username, newPassword)).statusCode).toBe(200);

        // 恢复码一次性：第二次使用 → 401
        const again = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/recover',
          payload: { username: USER.username, recovery_code: code, new_password: 'another-new-pw-123' },
        });
        expect(again.statusCode).toBe(401);
        expect((again.json() as { error: { code: string } }).error.code).toBe('recovery_code_invalid');
      } finally {
        await app.close();
      }
    });

    it('P0-1 setup bootstrap 凭证：无凭证/错误凭证拒绝，正确凭证成功', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        // 无凭证 → 403
        const noCred = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: { username: USER.username, password: USER.password },
        });
        expect(noCred.statusCode).toBe(403);
        expect((noCred.json() as { error: { code: string } }).error.code).toBe('forbidden');
        // 错误凭证 → 403
        const badCred = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          headers: { authorization: 'Bearer wrong-bootstrap-secret' },
          payload: { username: USER.username, password: USER.password },
        });
        expect(badCred.statusCode).toBe(403);
        // 正确凭证 → 201
        const ok = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          headers: { authorization: 'Bearer test-bootstrap-secret' },
          payload: { username: USER.username, password: USER.password },
        });
        expect(ok.statusCode).toBe(201);
      } finally {
        await app.close();
      }
    });

    it('P0-1 并发正确 setup：DB singleton 只允许一个成功，另一个 409；初始化后再调统一 409', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        const [r1, r2] = await Promise.all([
          app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { authorization: 'Bearer test-bootstrap-secret' }, payload: { username: USER.username, password: USER.password } }),
          app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { authorization: 'Bearer test-bootstrap-secret' }, payload: { username: USER.username, password: USER.password } }),
        ]);
        const codes = [r1.statusCode, r2.statusCode].sort();
        expect(codes).toEqual([201, 409]);
        const ok = r1.statusCode === 201 ? r1 : r2;
        expect((ok.json() as { recovery_code: string }).recovery_code).toMatch(/^[0-9A-Z]+$/);

        // 初始化后再调用 → 统一 409（即使凭证正确）
        const afterInit = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          headers: { authorization: 'Bearer test-bootstrap-secret' },
          payload: { username: USER.username, password: USER.password },
        });
        expect(afterInit.statusCode).toBe(409);
        expect((afterInit.json() as { error: { code: string } }).error.code).toBe('account_already_exists');
      } finally {
        await app.close();
      }
    });

    it('Cookie 写请求 Origin/CSRF：Origin 不匹配或 Sec-Fetch-Site=cross-site → 403', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));

        // 同源 Origin → 放行
        const sameOrigin = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/logout',
          headers: { cookie, origin: 'http://127.0.0.1:4000', host: '127.0.0.1:4000' },
        });
        expect(sameOrigin.statusCode).toBe(200);

        // 跨站 Origin → 403 forbidden
        const cookie2 = cookieFrom(await login(app));
        const evil = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/logout',
          headers: { cookie: cookie2, origin: 'http://evil.example', host: '127.0.0.1:4000' },
        });
        expect(evil.statusCode).toBe(403);
        expect((evil.json() as { error: { code: string } }).error.code).toBe('forbidden');

        // Sec-Fetch-Site: cross-site → 403（即使无 Origin）
        const cookie3 = cookieFrom(await login(app));
        const fetchSite = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/logout',
          headers: { cookie: cookie3, 'sec-fetch-site': 'cross-site' },
        });
        expect(fetchSite.statusCode).toBe(403);
        expect((fetchSite.json() as { error: { code: string } }).error.code).toBe('forbidden');
      } finally {
        await app.close();
      }
    });

    it('recover 失败注入：事务中途抛错 → 恢复码不被消耗、旧密码仍有效', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        const code = await setup(app);
        await login(app);

        // 构造「revokeAllForUser 抛错」的 AuthService（事务内失败 → 整体回滚）。
        const failing = new AuthService({
          tx: new TransactionManager(t.db),
          accountRepo: new UserAccountRepository(t.db),
          sessionRepo: new DeviceSessionRepository(t.db),
          ttlMs: 3600_000,
          recoverRepoFactory: {
            session: () => ({
              revokeAllForUser: async () => {
                throw new Error('injected revoke failure');
              },
              create: async () => {
                throw new Error('unreachable');
              },
            }),
          },
        });

        await expect(failing.recoverAccount(USER.username, code, 'new-pw-12345', {})).rejects.toThrow(
          'injected revoke failure',
        );

        // 回滚后：恢复码仍存在（未消耗），旧密码仍可登录。
        const account = await new UserAccountRepository(t.db).findByUsername(USER.username);
        expect(account?.recoveryCodeHash).not.toBeNull();
        expect((await login(app, USER.username, USER.password)).statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it('recover 失败注入：DB singleton 下重复 recover 无效码不消耗', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const before = await new UserAccountRepository(t.db).findByUsername(USER.username);
        const bad = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/recover',
          payload: { username: USER.username, recovery_code: 'WRONG-CODE-WRONG', new_password: 'new-pw-12345' },
        });
        expect(bad.statusCode).toBe(401);
        const after = await new UserAccountRepository(t.db).findByUsername(USER.username);
        expect(after?.recoveryCodeHash).toBe(before?.recoveryCodeHash);
      } finally {
        await app.close();
      }
    });

    it('P1-1 恢复码原子条件消费：验证后轮换 → 旧码不能消费新码，新码仍可用', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        const codeA = await setup(app);
        const accountRepo = new UserAccountRepository(t.db);
        const account = await accountRepo.findByUsername(USER.username);

        // 模拟「验证后轮换恢复码」：直接写入新的恢复码哈希（等价 /scripts/account.js generate-recovery）。
        const codeB = 'ROTATED-CODE-B-12345';
        await accountRepo.setRecoveryCode(account!.id, hashRecoveryCode(codeB), new Date());

        // 旧码 A 的提交消费（expected=hashA）→ 0 行（当前已是 hashB）→ 旧码不能消费新码。
        expect(await accountRepo.consumeRecoveryCode(account!.id, hashRecoveryCode(codeA))).toBe(false);
        // 新码 B 正常消费。
        expect(await accountRepo.consumeRecoveryCode(account!.id, hashRecoveryCode(codeB))).toBe(true);
        // 消费后哈希清空。
        const after = await accountRepo.findByUsername(USER.username);
        expect(after?.recoveryCodeHash).toBeNull();

        // 端到端：轮换后旧码 recover → 401；新码 recover → 200。
        const oldRecover = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/recover',
          payload: { username: USER.username, recovery_code: codeA, new_password: 'another-new-pw-123' },
        });
        expect(oldRecover.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });
  });

  describe('§8.4 偏好 / 同步', () => {
    async function seedContent(app: Awaited<ReturnType<typeof makeApp>>, cookie: string) {
      const agentRes = await app.inject({
        method: 'POST',
        url: '/api/v1/agents',
        headers: { cookie },
        payload: { slug: fakeSlug('ag'), name: '同步测试 Agent' },
      });
      expect(agentRes.statusCode).toBe(201);
      const agent = (agentRes.json() as { agent: { id: string } }).agent;
      // 本 describe 验证 sync 内容，不验证配置向导；fixture 必须显式准备 ready 助手，
      // 不能绕过 Gate 7.5 的 pending 会话创建门禁。
      await new AgentProfileRepository(t.db).upsert({
        agentId: agent.id,
        userManaged: setAgentConfigurationState({}, 'ready'),
        updatedAt: new Date(),
      });
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: { cookie },
        payload: { agent_id: agent.id, title: '会话A' },
      });
      expect(convRes.statusCode).toBe(201);
      const conv = (convRes.json() as { conversation: { id: string } }).conversation;
      const message = await app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conv.id}/messages`,
        headers: { cookie },
        payload: { content: '第一条消息' },
      });
      expect(message.statusCode).toBe(201);
      return { agentId: agent.id, conversationId: conv.id };
    }

    it('preferences：GET null → PUT 创建 v1 → 强制版本 → merge → 原子 CAS 409', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));

        const empty = await app.inject({ method: 'GET', url: '/api/v1/me/preferences', headers: { cookie } });
        expect(empty.statusCode).toBe(200);
        expect((empty.json() as { preferences: unknown }).preferences).toBeNull();

        // 首次（无既有行）→ 创建 v1
        const put1 = await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie },
          payload: { data: { theme: 'dark', font: 'lxd' } },
        });
        expect(put1.statusCode).toBe(200);
        const prefs1 = (put1.json() as { preferences: { version: number; etag: string; data: Record<string, unknown> } }).preferences;
        expect(prefs1.version).toBe(1);
        expect(prefs1.etag).toBe('v1');
        expect(prefs1.data).toEqual({ theme: 'dark', font: 'lxd' });

        // 强制版本：既有行更新不带 If-Match/version → 409（防覆盖）
        const noVersion = await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie },
          payload: { data: { theme: 'light' } },
        });
        expect(noVersion.statusCode).toBe(409);
        expect((noVersion.json() as { error: { code: string } }).error.code).toBe('version_conflict');

        // merge=true + If-Match v1：保留既有字段（font）+ 覆盖/新增 → v2
        const merged = await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie, 'if-match': '"v1"' },
          payload: { data: { theme: 'light', extra: true }, merge: true },
        });
        expect(merged.statusCode).toBe(200);
        const mergedPrefs = (merged.json() as { preferences: { data: Record<string, unknown>; version: number } }).preferences;
        expect(mergedPrefs.data).toEqual({ theme: 'light', font: 'lxd', extra: true });
        expect(mergedPrefs.version).toBe(2);

        // If-Match 冲突（另一设备已改到 v2，携带 v1 修改 → 409 version_conflict）
        const stale = await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie, 'if-match': '"v1"' },
          payload: { data: { theme: 'solarized' } },
        });
        expect(stale.statusCode).toBe(409);
        expect((stale.json() as { error: { code: string } }).error.code).toBe('version_conflict');

        // 正确版本（v2）正常保存 → v3
        const ok = await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie, 'if-match': '"v2"' },
          payload: { data: { theme: 'solarized' } },
        });
        expect(ok.statusCode).toBe(200);
        const okPrefs = (ok.json() as { preferences: { version: number } }).preferences;
        expect(okPrefs.version).toBe(3);

        // ETag 响应头（当前版本 v3）
        const etagHeader = (await app.inject({ method: 'GET', url: '/api/v1/me/preferences', headers: { cookie } }))
          .headers['etag'] as string;
        expect(etagHeader).toBe('v3');
      } finally {
        await app.close();
      }
    });

    it('并发 preferences 原子 CAS：同版本两个 PUT 只有一个成功', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        await app.inject({
          method: 'PUT',
          url: '/api/v1/me/preferences',
          headers: { cookie },
          payload: { data: { a: 1 } },
        });
        // 两个并发 PUT 都携带 If-Match "v1" → 原子 CAS 只允许一个成功，另一个 409。
        const [r1, r2] = await Promise.all([
          app.inject({ method: 'PUT', url: '/api/v1/me/preferences', headers: { cookie, 'if-match': '"v1"' }, payload: { data: { b: 2 } } }),
          app.inject({ method: 'PUT', url: '/api/v1/me/preferences', headers: { cookie, 'if-match': '"v1"' }, payload: { data: { c: 3 } } }),
        ]);
        const codes = [r1.statusCode, r2.statusCode].sort();
        expect(codes).toEqual([200, 409]);
        // 最终版本推进 1（不是 2 次都成功）
        const final = await app.inject({ method: 'GET', url: '/api/v1/me/preferences', headers: { cookie } });
        const prefs = (final.json() as { preferences: { version: number; data: Record<string, unknown> } }).preferences;
        expect(prefs.version).toBe(2);
      } finally {
        await app.close();
      }
    });

    it('sync/bootstrap 快照：Agent / 会话+消息数 / Provider·MCP 脱敏 / 设备', { timeout: 120_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const { agentId, conversationId } = await seedContent(app, cookie);

        // SSH stdio 模式每个 PG connection 都要单独握手；先建立测试池的 5 条连接，
        // 避免 bootstrap 并发查询把 10s 建连上限误判成业务 500。
        const clients = [];
        for (let index = 0; index < 5; index += 1) clients.push(await t.pool.connect());
        for (const client of clients) client.release();

        const res = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
        expect(res.statusCode).toBe(200);
        const sync = (res.json() as { sync: { wall: string; agents: unknown[]; conversations: unknown[]; preferences: unknown; providers: unknown[]; mcps: unknown[]; devices: unknown[] } }).sync;
        expect(typeof sync.wall).toBe('string');
        expect(sync.agents.map((a) => (a as { id: string }).id)).toContain(agentId);
        const conv = sync.conversations.find((c) => (c as { id: string }).id === conversationId) as {
          message_count: number;
        };
        expect(conv.message_count).toBe(1);
        expect(Array.isArray(sync.providers)).toBe(true);
        expect(Array.isArray(sync.mcps)).toBe(true);
        expect(sync.devices).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it('Gate 7.5 本人头像：bootstrap/changes 跨设备收敛、清空与幂等重放', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll(); await setup(app); const cookie = cookieFrom(await login(app));
        const first = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
        const base = (first.json() as { sync: { wall: string; user_avatar: { avatar_asset_id: string | null } } }).sync;
        expect(base.user_avatar.avatar_asset_id).toBeNull();
        const asset = await new AvatarAssetRepository(t.db).create({ storageKey: 'gate75.png', originalName: 'gate75.png', mimeType: 'image/png', sizeBytes: 1, width: 1, height: 1, checksumSha256: 'a'.repeat(64), status: 'active' });
        const put = await app.inject({ method: 'PUT', url: '/api/v1/me/avatar', headers: { cookie }, payload: { avatar_asset_id: asset.id } });
        expect(put.statusCode).toBe(200);
        const delta = await app.inject({ method: 'GET', url: `/api/v1/sync/changes?since=${encodeURIComponent(base.wall)}`, headers: { cookie } });
        const changed = (delta.json() as { sync: { user_avatar: { avatar_asset_id: string | null; updated_at: string } | null } }).sync.user_avatar;
        expect(changed?.avatar_asset_id).toBe(asset.id); expect(changed?.updated_at).toBeTruthy();
        const replay = await app.inject({ method: 'GET', url: `/api/v1/sync/changes?since=${encodeURIComponent(base.wall)}`, headers: { cookie } });
        expect((replay.json() as { sync: { user_avatar: { avatar_asset_id: string | null } } }).sync.user_avatar.avatar_asset_id).toBe(asset.id);
        const wall = (delta.json() as { sync: { next_since: string } }).sync.next_since;
        const removed = await app.inject({ method: 'DELETE', url: '/api/v1/me/avatar', headers: { cookie } }); expect(removed.statusCode).toBe(204);
        const clear = await app.inject({ method: 'GET', url: `/api/v1/sync/changes?since=${encodeURIComponent(wall)}`, headers: { cookie } });
        expect((clear.json() as { sync: { user_avatar: { avatar_asset_id: string | null } | null } }).sync.user_avatar?.avatar_asset_id).toBeNull();
      } finally { await app.close(); }
    });

    it('MCP needs_authorization 语义：仅「需认证且未配置 token」为 true', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        // 直接种三行 mcp_server（绕过需要 secretStore 的管理路由）：none / bearer 无 token / bearer 有 token。
        const mcpRepo = new MCPServerRepository(t.db);
        await mcpRepo.create({ id: ulid(), name: 'none-auth', url: 'https://m1.example', authType: 'none', enabled: 1 });
        await mcpRepo.create({ id: ulid(), name: 'bearer-no-token', url: 'https://m2.example', authType: 'bearer', enabled: 1 });
        await mcpRepo.create({
          id: ulid(),
          name: 'bearer-with-token',
          url: 'https://m3.example',
          authType: 'bearer',
          authTokenRef: 'external:sk_mcp_token_ref',
          authTokenCiphertext: Buffer.from('x'),
          enabled: 1,
        });

        const res = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
        const mcps = (res.json() as { sync: { mcps: Array<{ name: string; needs_authorization: boolean; configured: boolean }> } }).sync.mcps;
        const byName = new Map(mcps.map((m) => [m.name, m]));
        expect(byName.get('none-auth')!.needs_authorization).toBe(false);
        expect(byName.get('bearer-no-token')!.needs_authorization).toBe(true);
        expect(byName.get('bearer-with-token')!.needs_authorization).toBe(false);
        // 不返回任何 Secret（auth_token_ref 不出现）
        expect(res.body).not.toContain('external:sk_mcp_token_ref');
      } finally {
        await app.close();
      }
    });

    it('P1-2 MCP 硬删除 tombstone：bootstrap → DELETE → changes 返回 deleted ID 供收敛', { timeout: 60_000 }, async () => {
      const app = makeSecretApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));

        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/mcp-servers',
          headers: { cookie },
          payload: { name: fakeSlug('mcp'), url: 'https://mcp.example', transport: 'streamable-http', auth_type: 'none', enabled: true },
        });
        expect(createRes.statusCode).toBe(201);
        const mcp = (createRes.json() as { mcp_server: { id: string } }).mcp_server;

        // bootstrap 快照包含该 MCP
        const boot = await app.inject({ method: 'GET', url: '/api/v1/sync/bootstrap', headers: { cookie } });
        const bootWall = (boot.json() as { sync: { wall: string; mcps: Array<{ id: string }> } }).sync;
        expect(bootWall.mcps.map((m) => m.id)).toContain(mcp.id);

        // 硬删除 → 204 + tombstone（同一事务；R3-1）
        const beforeDel = notifierOf(app).currentSeq();
        const del = await app.inject({ method: 'DELETE', url: `/api/v1/mcp-servers/${mcp.id}`, headers: { cookie } });
        expect(del.statusCode).toBe(204);

        // MCP 行消失 + tombstone 存在 + 通知一次
        expect(await new MCPServerRepository(t.db).findById(mcp.id)).toBeUndefined();
        const tombstone = await new SyncTombstoneRepository(t.db).listSince(new Date(bootWall.wall));
        expect(tombstone.some((tb) => tb.entityType === 'mcp_server' && tb.entityId === mcp.id)).toBe(true);
        expect(notifierOf(app).currentSeq()).toBe(beforeDel + 1);

        // changes?since=bootstrap wall → deleted 含 mcp_server id（另一设备据此删除本地）
        const changes = await app.inject({
          method: 'GET',
          url: `/api/v1/sync/changes?since=${encodeURIComponent(bootWall.wall)}`,
          headers: { cookie },
        });
        const ch = (changes.json() as { sync: { deleted: Array<{ entity_type: string; entity_id: string }> } }).sync;
        expect(ch.deleted).toContainEqual({ entity_type: 'mcp_server', entity_id: mcp.id });
      } finally {
        await app.close();
      }
    });

    it('R3-1 MCP 删除失败注入：事务内 tombstone 写失败 → delete 回滚、无 tombstone、无通知', { timeout: 60_000 }, async () => {
      // 注入「commit 前抛错」→ 事务整体回滚（delete+tombstone+audit 都不落库）。
      const app = makeSecretApp({}, {
        beforeCommit: async () => {
          throw new Error('injected tombstone failure');
        },
      });
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/v1/mcp-servers',
          headers: { cookie },
          payload: { name: fakeSlug('mcp'), url: 'https://mcp.example', transport: 'streamable-http', auth_type: 'none', enabled: true },
        });
        expect(createRes.statusCode).toBe(201);
        const mcp = (createRes.json() as { mcp_server: { id: string } }).mcp_server;

        const beforeDel = notifierOf(app).currentSeq();
        const del = await app.inject({ method: 'DELETE', url: `/api/v1/mcp-servers/${mcp.id}`, headers: { cookie } });
        expect(del.statusCode).toBe(500); // 事务回滚 → 错误响应

        // 回滚：MCP 仍存在、无 tombstone、无通知。
        expect(await new MCPServerRepository(t.db).findById(mcp.id)).not.toBeUndefined();
        expect(await new SyncTombstoneRepository(t.db).listSince(new Date(0))).toHaveLength(0);
        expect(notifierOf(app).currentSeq()).toBe(beforeDel);
      } finally {
        await app.close();
      }
    });

    it('P1-3 External Runtime 成功写触发通知；失败/校验错误不通知', { timeout: 60_000 }, async () => {
      const app = makeSecretApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const notifier = notifierOf(app);

        // 失败：缺 name → 400，不通知
        const beforeFail = notifier.currentSeq();
        const bad = await app.inject({
          method: 'POST',
          url: '/api/v1/external-runtimes',
          headers: { cookie },
          payload: { base_url: 'https://ext.example', auth_token: 'sk-token' },
        });
        expect(bad.statusCode).toBe(400);
        expect(notifier.currentSeq()).toBe(beforeFail);

        // 成功：创建 → 通知 seq+1
        const beforeOk = notifier.currentSeq();
        const ok = await app.inject({
          method: 'POST',
          url: '/api/v1/external-runtimes',
          headers: { cookie },
          payload: { name: fakeSlug('ext'), base_url: 'https://ext.example', auth_token: 'sk-token' },
        });
        expect(ok.statusCode).toBe(201);
        expect(notifier.currentSeq()).toBe(beforeOk + 1);
      } finally {
        await app.close();
      }
    });

    it('R3-2 External Runtime testConnection 写回 status → 触发通知（成功写路径）', { timeout: 60_000 }, async () => {
      const app = makeSecretApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const notifier = notifierOf(app);

        const created = await app.inject({
          method: 'POST',
          url: '/api/v1/external-runtimes',
          headers: { cookie },
          payload: { name: fakeSlug('ext'), base_url: 'https://ext.example', auth_token: 'sk-token' },
        });
        expect(created.statusCode).toBe(201);
        const ext = (created.json() as { external_runtime: { id: string } }).external_runtime;

        // testConnection 写回 status（ok/error 均属成功写路径）→ 通知 seq+1。
        const beforeTest = notifier.currentSeq();
        const testRes = await app.inject({ method: 'POST', url: `/api/v1/external-runtimes/${ext.id}/test`, headers: { cookie } });
        expect(testRes.statusCode).toBe(200);
        expect(notifier.currentSeq()).toBe(beforeTest + 1);

        // status 已持久化（ok 或 error 之一）
        const status = (testRes.json() as { test: { status: string } }).test.status;
        expect(['ok', 'error']).toContain(status);
      } finally {
        await app.close();
      }
    });

    it('P1-3 Agent–MCP Link 成功写触发通知；失败不通知', { timeout: 60_000 }, async () => {
      const app = makeSecretApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const notifier = notifierOf(app);

        // 需要一个 agent + mcp server
        const agentRes = await app.inject({
          method: 'POST',
          url: '/api/v1/agents',
          headers: { cookie },
          payload: { slug: fakeSlug('ag'), name: 'Link 测试' },
        });
        const agent = (agentRes.json() as { agent: { id: string } }).agent;
        const mcpRes = await app.inject({
          method: 'POST',
          url: '/api/v1/mcp-servers',
          headers: { cookie },
          payload: { name: fakeSlug('mcp'), url: 'https://mcp.example', transport: 'streamable-http', auth_type: 'none', enabled: true },
        });
        const mcp = (mcpRes.json() as { mcp_server: { id: string } }).mcp_server;

        // 失败：不存在的 agent → 404，不通知
        const beforeFail = notifier.currentSeq();
        const bad = await app.inject({
          method: 'PUT',
          url: `/api/v1/agents/ghost-agent/mcp-links/${mcp.id}`,
          headers: { cookie },
          payload: { enabled: true },
        });
        expect(bad.statusCode).toBe(404);
        expect(notifier.currentSeq()).toBe(beforeFail);

        // 成功：绑定 → 通知 seq+1
        const beforeOk = notifier.currentSeq();
        const ok = await app.inject({
          method: 'PUT',
          url: `/api/v1/agents/${agent.id}/mcp-links/${mcp.id}`,
          headers: { cookie },
          payload: { enabled: true },
        });
        expect(ok.statusCode).toBe(200);
        expect(notifier.currentSeq()).toBe(beforeOk + 1);
      } finally {
        await app.close();
      }
    });

    it('P2 并发首次创建偏好：一个成功一个 409 version_conflict（非 500）', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const [r1, r2] = await Promise.all([
          app.inject({ method: 'PUT', url: '/api/v1/me/preferences', headers: { cookie }, payload: { data: { a: 1 } } }),
          app.inject({ method: 'PUT', url: '/api/v1/me/preferences', headers: { cookie }, payload: { data: { b: 2 } } }),
        ]);
        const codes = [r1.statusCode, r2.statusCode].sort();
        expect(codes).toEqual([200, 409]);
        const err = r1.statusCode === 409 ? r1 : r2;
        expect((err.json() as { error: { code: string } }).error.code).toBe('version_conflict');
        // 只有一行（version 1），不是两行
        const final = await app.inject({ method: 'GET', url: '/api/v1/me/preferences', headers: { cookie } });
        const p = (final.json() as { preferences: { version: number } }).preferences;
        expect(p.version).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('sync/changes：增量 → 幂等重放 → since 过期 reset', { timeout: 120_000 }, async () => {
      const app = makeApp({ syncRetentionSeconds: 30 });
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));

        // 首次（无 since）→ 全量（reset=true 语义用于首次/过期）
        const first = await app.inject({ method: 'GET', url: '/api/v1/sync/changes', headers: { cookie } });
        const firstSync = (first.json() as { sync: { reset: boolean; next_since: string; conversations: unknown[] } }).sync;
        expect(firstSync.reset).toBe(true);
        const since = firstSync.next_since;

        // 创建内容 → 增量应返回新会话
        const { conversationId } = await seedContent(app, cookie);
        const delta = await app.inject({
          method: 'GET',
          url: `/api/v1/sync/changes?since=${encodeURIComponent(since)}`,
          headers: { cookie },
        });
        const deltaSync = (delta.json() as { sync: { reset: boolean; conversations: Array<{ id: string }>; next_since: string } }).sync;
        expect(deltaSync.reset).toBe(false);
        expect(deltaSync.conversations.map((c) => c.id)).toContain(conversationId);

        // 幂等重放：同一 since 再次请求 → 相同结果（replace-by-id）
        const replay = await app.inject({
          method: 'GET',
          url: `/api/v1/sync/changes?since=${encodeURIComponent(since)}`,
          headers: { cookie },
        });
        const replaySync = (replay.json() as { sync: { conversations: Array<{ id: string }> } }).sync;
        expect(replaySync.conversations.map((c) => c.id)).toContain(conversationId);

        // since 远旧于保留窗口 → reset=true
        const stale = await app.inject({
          method: 'GET',
          url: `/api/v1/sync/changes?since=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}`,
          headers: { cookie },
        });
        expect((stale.json() as { sync: { reset: boolean } }).sync.reset).toBe(true);
      } finally {
        await app.close();
      }
    });

    it('消息写入触发 sync.updated 失效通知（经全局总线）', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const notifier = (app as unknown as Record<symbol, unknown>)[APP_SYNC_NOTIFIER] as {
          subscribe(): { next(): Promise<{ event: string; data: unknown } | null>; close(): void };
        };
        const channel = notifier.subscribe();

        await seedContent(app, cookie);
        const frame = await channel.next();
        expect(frame).not.toBeNull();
        expect(frame!.event).toBe('sync.updated');
        expect(frame!.data).toMatchObject({ wall: expect.any(String) });
        channel.close();
      } finally {
        await app.close();
      }
    });
  });

  describe('§8.5 PWA Cache-Control', () => {
    it('所有 /api/ 响应 Cache-Control: no-store', { timeout: 60_000 }, async () => {
      const app = makeApp();
      try {
        await t.truncateAll();
        await setup(app);
        const cookie = cookieFrom(await login(app));
        const res = await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers: { cookie } });
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      } finally {
        await app.close();
      }
    });
  });
});
