import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthService } from '../auth/auth-service.js';
import { constantTimeEqual, extractBearerToken } from '../auth/authenticator.js';
import { DeviceSessionService } from '../auth/device-session.js';
import { APP_SESSION_COOKIE, cookieValue, sessionCookieValue } from '../auth/session-cookie.js';
import type { AppConfig } from '../config/types.js';
import { AppError } from '../errors/AppError.js';
import { SlidingWindowRateLimiter } from '../rate-limit/index.js';
import type { AuditLogRepository } from '../repository/index.js';

/**
 * v0.2 Gate 6 §8.3：账号 / 设备会话 API（单用户）。
 *
 * Codex 审查修复：
 * - setup / login / recover 委托 `AuthService`（DB singleton 冲突映射 409、防枚举 dummy scrypt、
 *   recover 事务化）；
 * - **独立 IP + 账号限流**：同一来源 IP 与同一账号各自滑动窗口——轮换账号打 IP 或被多 IP 打同一
 *   账号都会被独立桶拦截。
 */

export interface AuthRouteDeps {
  authService: AuthService;
  sessionService: DeviceSessionService;
  auditRepo: AuditLogRepository;
  config: AppConfig;
}

/** 公开、只读且最小化的首次初始化状态；不返回任何账号或 bootstrap 元数据。 */
export function registerAuthStatusRoute(
  app: FastifyInstance,
  authService: Pick<AuthService, 'hasAccount'>,
): void {
  app.get('/api/v1/auth/status', async () => ({
    setup_required: !(await authService.hasAccount()),
  }));
}

/** 登录/恢复等敏感操作的限流：独立 IP 桶 + 独立账号桶（AUTH_RATE_LIMIT_PER_MINUTE）。 */
class AuthRateLimiter {
  private readonly limiter: SlidingWindowRateLimiter;
  constructor(private readonly perMinute: number) {
    this.limiter = new SlidingWindowRateLimiter(1000);
  }
  /** 两桶都放行才通过。 */
  check(ip: string, account: string): boolean {
    const ipOk = this.limiter.check(`auth:ip:${ip}`, 60_000, this.perMinute).allowed;
    const accountOk = this.limiter.check(`auth:acct:${account.toLowerCase()}`, 60_000, this.perMinute).allowed;
    return ipOk && accountOk;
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
  registerAuthStatusRoute(app, deps.authService);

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

  // ── POST /api/v1/auth/setup（首次初始化账号；DB singleton 保证并发安全） ──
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
      // ① 初始化后统一 409（不泄漏凭证校验结果，Codex 复审 P0-1）。
      if (await deps.authService.hasAccount()) {
        throw new AppError('account_already_exists', { message: 'account already exists', userMessage: '账号已存在，请直接登录' });
      }
      if (!rate.check(req.ip, 'setup')) {
        throw new AppError('rate_limit', { message: 'setup 尝试过频', userMessage: '操作过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      // ② 首次初始化必须携带 bootstrap 凭证（复用 AUTH_TOKEN 或独立 BOOTSTRAP_SECRET），
      //    防止浏览器普通匿名请求抢先 setup（DB singleton 仅作并发第二道防线）。
      const bearer = extractBearerToken(req.headers.authorization);
      const bootstrapOk =
        (config.authToken !== undefined && bearer !== undefined && constantTimeEqual(bearer, config.authToken)) ||
        (config.bootstrapSecret !== undefined && bearer !== undefined && constantTimeEqual(bearer, config.bootstrapSecret));
      if (!bootstrapOk) {
        throw new AppError('forbidden', { message: 'setup requires bootstrap credential', userMessage: '首次初始化需要管理员凭证' });
      }
      const { username, password } = req.body as { username: string; password: string };
      const result = await deps.authService.setupAccount(username, password);
      await audit({ action: 'auth.setup', targetType: 'user_account', targetId: result.account.id, req, after: { username } });
      reply.code(201);
      // 恢复码仅此一次明文返回（不落库/日志/SSE）；用户需抄写保存。
      return { account: result.account, recovery_code: result.recoveryCode };
    },
  );

  // ── POST /api/v1/auth/login（防枚举 + 独立 IP/账号限流） ──────────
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
      if (!rate.check(req.ip, username)) {
        throw new AppError('rate_limit', { message: '登录尝试过频', userMessage: '登录尝试过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      const result = await deps.authService.login(username, password, {
        label: '当前设备',
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip,
      });
      await audit({ action: 'auth.login', targetType: 'user_account', targetId: result.account.id, req, after: { device: result.session.id } });
      setSessionCookie(reply, result.token, config.sessionTtlSeconds ?? 30 * 24 * 60 * 60);
      reply.code(200);
      return { authenticated: true, user: result.account, device: { id: result.session.id } };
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

  // ── POST /api/v1/auth/recover（一次性恢复码；事务化） ──────────────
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
      if (!rate.check(req.ip, username)) {
        throw new AppError('rate_limit', { message: '恢复尝试过频', userMessage: '操作过于频繁，请稍后再试', retryAfterSeconds: 60 });
      }
      const result = await deps.authService.recoverAccount(username, recovery_code, new_password, {
        label: '恢复后新设备',
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip,
      });
      await audit({
        action: 'auth.recover',
        targetType: 'user_account',
        targetId: result.account.id,
        req,
        after: { revoked_sessions: result.revokedSessions, new_device: result.session.id },
      });
      setSessionCookie(reply, result.token, config.sessionTtlSeconds ?? 30 * 24 * 60 * 60);
      return { recovered: true, user: result.account, revoked_sessions: result.revokedSessions };
    },
  );
}
