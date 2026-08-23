import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DeviceSessionService } from '../auth/device-session.js';
import { generateRecoveryCode, hashPassword, hashRecoveryCode, verifyPassword } from '../auth/password.js';
import { APP_SESSION_COOKIE, cookieValue, sessionCookieValue } from '../auth/session-cookie.js';
import type { AppConfig } from '../config/types.js';
import { AppError } from '../errors/AppError.js';
import { SlidingWindowRateLimiter } from '../rate-limit/index.js';
import type { AuditLogRepository, UserAccountRepository } from '../repository/index.js';

/**
 * v0.2 Gate 6 §8.3：账号 / 设备会话 API（单用户，不开放注册/邀请/团队）。
 *
 * 公开端点（免 Bearer / cookie，经 auth 插件 PUBLIC_AUTH_PATHS 放行）：setup / login / refresh / logout / recover。
 * 需会话端点（经全局 auth 门禁 + device session）：devices 列表 / 撤销 / 当前 session。
 *
 * 安全边界：
 * - 密码 scrypt 哈希 + 恒定时间比较；登录失败统一 `invalid_credentials`（**不枚举账号**）；
 * - 登录/恢复按「来源 IP + 账号」滑动窗口限流（`AUTH_RATE_LIMIT_PER_MINUTE`），全局 rate-limit 之外独立桶；
 * - 会话 token 只写 HttpOnly cookie（`yanlan_session`，Secure + SameSite=Strict）；token 不进 localStorage；
 * - 设备撤销 = tombstone（revoked_at）；已撤销设备下一次 API/refresh 立即 401（auth 门禁校验）；
 * - 恢复码只存哈希、一次性（消费后清空）；恢复成功后吊销全部旧设备。
 */

export interface AuthRouteDeps {
  accountRepo: UserAccountRepository;
  sessionService: DeviceSessionService;
  auditRepo: AuditLogRepository;
  config: AppConfig;
}

/** 登录 / 恢复等敏感操作的独立限流桶（每来源 IP + 每账号；与全局 RATE_LIMIT_* 独立）。 */
class AuthRateLimiter {
  private readonly limiter: SlidingWindowRateLimiter;
  constructor(private readonly perMinute: number) {
    this.limiter = new SlidingWindowRateLimiter(1000);
  }
  check(key: string): boolean {
    return this.limiter.check(key, 60_000, this.perMinute).allowed;
  }
  reset(): void {
    this.limiter.reset();
  }
}

function currentSession(req: FastifyRequest): { sessionId: string } | undefined {
  const s = (req as unknown as { deviceSession?: { id: string } }).deviceSession;
  return s === undefined ? undefined : { sessionId: s.id };
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { config } = deps;
  const secure = config.cookieSecure ?? false;
  const rate = new AuthRateLimiter(config.authRateLimitPerMinute ?? 10);

  const setSessionCookie = (reply: { header(name: string, value: string): void }, token: string, maxAgeSeconds: number): void => {
    reply.header('Set-Cookie', sessionCookieValue(token, { maxAgeSeconds, secure }));
  };
  const clearSessionCookie = (reply: { header(name: string, value: string): void }): void => {
    reply.header('Set-Cookie', sessionCookieValue('', { maxAgeSeconds: 0, secure }));
  };

  /** 从 cookie 取会话 token（所有端点共用）。 */
  const readSessionToken = (req: FastifyRequest): string | undefined => cookieValue(req.headers.cookie, APP_SESSION_COOKIE);

  const audit = (input: {
    action: string;
    targetType: string;
    targetId: string;
    req: FastifyRequest;
    before?: unknown;
    after?: unknown;
  }): Promise<unknown> =>
    deps.auditRepo.create({
      actor: 'user',
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      before: input.before,
      after: input.after,
      requestId: input.req.id,
      ip: input.req.ip,
    });

  // ── POST /api/v1/auth/setup（首次初始化账号；无账号才允许） ──────────
  app.post(
    '/api/v1/auth/setup',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'password'],
          additionalProperties: false,
          properties: {
            username: { type: 'string', minLength: 2, maxLength: 64 },
            password: { type: 'string', minLength: 10, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!rate.check(`setup:${req.ip}`)) {
        throw new AppError('rate_limit', { message: 'setup 尝试过频', userMessage: '操作过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      const { username, password } = req.body as { username: string; password: string };
      if ((await deps.accountRepo.count()) > 0) {
        throw new AppError('account_already_exists', { message: 'account already exists', userMessage: '账号已存在，请直接登录' });
      }
      const passwordHash = await hashPassword(password);
      const recoveryCode = generateRecoveryCode();
      const now = new Date();
      const account = await deps.accountRepo.create({
        username,
        passwordHash,
        recoveryCodeHash: hashRecoveryCode(recoveryCode),
        recoveryCreatedAt: now,
        createdAt: now,
        updatedAt: now,
      });
      await audit({ action: 'auth.setup', targetType: 'user_account', targetId: account.id, req, after: { username } });
      reply.code(201);
      // 恢复码仅此一次明文返回（不落库/日志/SSE）；用户需抄写保存。
      return { account: { id: account.id, username: account.username }, recovery_code: recoveryCode };
    },
  );

  // ── POST /api/v1/auth/login ───────────────────────────────────────
  app.post(
    '/api/v1/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'password'],
          additionalProperties: false,
          properties: {
            username: { type: 'string', minLength: 2, maxLength: 64 },
            password: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply) => {
      const { username, password } = req.body as { username: string; password: string };
      const account = await deps.accountRepo.findByUsername(username);
      // 限流键：IP + 规范化 username（防单账号爆破）；账号不存在也计入（防枚举探测）。
      const bucket = `login:${req.ip}:${username.toLowerCase()}`;
      if (!rate.check(bucket)) {
        throw new AppError('rate_limit', { message: '登录尝试过频', userMessage: '登录尝试过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      // 统一失败语义：无账号也走 verify（对空哈希恒定时间返回 false），不泄漏「账号是否存在」。
      const ok = account !== undefined && (await verifyPassword(password, account.passwordHash));
      if (!ok) {
        await audit({ action: 'auth.login_failed', targetType: 'user_account', targetId: account?.id ?? 'unknown', req, before: { username } });
        throw new AppError('invalid_credentials', { message: 'invalid username or password', userMessage: '用户名或密码不正确' });
      }
      const { session, token } = await deps.sessionService.issue(account.id, {
        label: '当前设备',
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip,
      });
      await audit({ action: 'auth.login', targetType: 'user_account', targetId: account.id, req, after: { device: session.id } });
      setSessionCookie(reply, token, config.sessionTtlSeconds ?? 30 * 24 * 60 * 60);
      reply.code(200);
      return { authenticated: true, user: { id: account.id, username: account.username }, device: { id: session.id } };
    },
  );

  // ── POST /api/v1/auth/refresh（滚动续期 30 天；撤销/过期 → 401 session_invalid/session_revoked） ──
  app.post('/api/v1/auth/refresh', async (req, reply) => {
    const token = readSessionToken(req);
    if (token === undefined) {
      throw new AppError('session_invalid', { message: 'no session cookie', userMessage: '请先登录' });
    }
    const session = await deps.sessionService.validateToken(token);
    if (session === undefined) {
      throw new AppError('session_revoked', { message: 'session revoked or expired', userMessage: '登录已失效，请重新登录' });
    }
    const rotated = await deps.sessionService.rotate(session.id);
    if (rotated === undefined) {
      throw new AppError('session_revoked', { message: 'session revoked', userMessage: '登录已失效，请重新登录' });
    }
    await audit({ action: 'auth.refresh', targetType: 'device_session', targetId: rotated.id, req });
    setSessionCookie(reply, token, config.sessionTtlSeconds ?? 30 * 24 * 60 * 60);
    return { authenticated: true, expires_at: rotated.expiresAt.toISOString() };
  });

  // ── POST /api/v1/auth/logout（撤销当前设备并清 cookie；幂等） ───────
  app.post('/api/v1/auth/logout', async (req, reply) => {
    const token = readSessionToken(req);
    if (token !== undefined) {
      const session = await deps.sessionService.validateToken(token).catch(() => undefined);
      if (session !== undefined) {
        await deps.sessionService.revoke(session.id);
        await audit({ action: 'auth.logout', targetType: 'device_session', targetId: session.id, req });
      }
    }
    clearSessionCookie(reply);
    return { authenticated: false };
  });

  // ── GET /api/v1/auth/session（当前会话状态；需会话） ────────────────
  app.get('/api/v1/auth/session', async (req) => {
    const current = currentSession(req);
    if (current === undefined) {
      throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
    }
    return { authenticated: true, device_id: current.sessionId };
  });

  // ── GET /api/v1/auth/devices（设备列表；需会话） ─────────────────────
  app.get('/api/v1/auth/devices', async (req) => {
    const current = currentSession(req);
    if (current === undefined) throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
    const session = await deps.sessionService.findById(current.sessionId);
    if (session === undefined) throw new AppError('session_invalid', { message: 'session not found', userMessage: '请先登录' });
    const rows = await deps.sessionService.listByUser(session.userId);
    return {
      devices: rows.map((d) => ({
        id: d.id,
        label: d.label,
        user_agent: d.userAgent,
        ip_address: d.ipAddress,
        created_at: d.createdAt.toISOString(),
        last_seen_at: d.lastSeenAt.toISOString(),
        expires_at: d.expiresAt.toISOString(),
        revoked_at: d.revokedAt?.toISOString() ?? null,
        is_current: d.id === session.id,
      })),
    };
  });

  // ── DELETE /api/v1/auth/devices/:id（撤销指定设备；需会话） ─────────
  app.delete('/api/v1/auth/devices/:id', async (req) => {
    const current = currentSession(req);
    if (current === undefined) throw new AppError('session_invalid', { message: 'no active session', userMessage: '请先登录' });
    const { id } = req.params as { id: string };
    const session = await deps.sessionService.findById(current.sessionId);
    if (session === undefined) throw new AppError('session_invalid', { message: 'session not found', userMessage: '请先登录' });
    const target = await deps.sessionService.findById(id);
    if (target === undefined || target.userId !== session.userId) {
      throw new AppError('device_not_found', { message: `device not found: ${id}` });
    }
    await deps.sessionService.revoke(id);
    await audit({ action: 'auth.device_revoke', targetType: 'device_session', targetId: id, req });
    return { device: { id, revoked: true } };
  });

  // ── POST /api/v1/auth/recover（一次性恢复码 → 重置密码 + 吊销全部旧设备） ──
  app.post(
    '/api/v1/auth/recover',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'recovery_code', 'new_password'],
          additionalProperties: false,
          properties: {
            username: { type: 'string', minLength: 2, maxLength: 64 },
            recovery_code: { type: 'string', minLength: 10, maxLength: 64 },
            new_password: { type: 'string', minLength: 10, maxLength: 128 },
          },
        },
      },
    },
    async (req, reply) => {
      const { username, recovery_code, new_password } = req.body as { username: string; recovery_code: string; new_password: string };
      if (!rate.check(`recover:${req.ip}:${username.toLowerCase()}`)) {
        throw new AppError('rate_limit', { message: '恢复尝试过频', userMessage: '操作过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      const account = await deps.accountRepo.findByUsername(username);
      if (account === undefined || account.recoveryCodeHash === null) {
        throw new AppError('recovery_code_invalid', { message: 'invalid recovery code', userMessage: '恢复码不正确或已使用' });
      }
      const submittedHash = hashRecoveryCode(recovery_code.trim().toUpperCase());
      if (submittedHash !== account.recoveryCodeHash) {
        await audit({ action: 'auth.recover_failed', targetType: 'user_account', targetId: account.id, req, before: { username } });
        throw new AppError('recovery_code_invalid', { message: 'invalid recovery code', userMessage: '恢复码不正确或已使用' });
      }
      // 一次性：消费恢复码 + 重置密码 + 吊销全部设备（同批失败则恢复码不被消耗，可重试）。
      const consumed = await deps.accountRepo.consumeRecoveryCode(account.id);
      if (!consumed) {
        throw new AppError('recovery_code_invalid', { message: 'recovery code already used', userMessage: '恢复码已使用' });
      }
      const newHash = await hashPassword(new_password);
      await deps.accountRepo.updatePassword(account.id, newHash);
      const revokedCount = await deps.sessionService.revokeAllForUser(account.id);
      const { session, token } = await deps.sessionService.issue(account.id, {
        label: '恢复后新设备',
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip,
      });
      await audit({
        action: 'auth.recover',
        targetType: 'user_account',
        targetId: account.id,
        req,
        after: { revoked_sessions: revokedCount, new_device: session.id },
      });
      setSessionCookie(reply, token, config.sessionTtlSeconds ?? 30 * 24 * 60 * 60);
      return { recovered: true, user: { id: account.id, username: account.username }, revoked_sessions: revokedCount };
    },
  );
}
