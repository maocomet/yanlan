import { createHash, randomBytes } from 'node:crypto';
import { DeviceSessionRepository, type DeviceSessionRow } from '../repository/index.js';
import { ulid } from '../types/ulid.js';

/**
 * v0.2 Gate 6 §8.3：DeviceSessionService——长期设备会话签发 / 校验 / 轮换 / 撤销。
 *
 * - 登录签发随机 token（32B base64url，仅下发一次），服务端只存 SHA-256 哈希
 *   （`token_hash`；高熵 token 无需慢哈希，但绝不存明文）；
 * - 30 天滚动续期（refresh 顺延 expires_at）；撤销 = tombstone（revoked_at），
 *   已撤销设备下一次 API / refresh 立即 401；
 * - 同一会话多窗口共享同一 DeviceSession（不做每窗口独立会话，见 §9.3 同会话锁）。
 */

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

/** 签发结果：token 仅此一次可见（调用方写入 HttpOnly cookie；绝不落库 / 日志 / SSE）。 */
export interface IssuedSession {
  session: DeviceSessionRow;
  token: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class DeviceSessionService {
  constructor(
    private readonly repo: DeviceSessionRepository,
    private readonly opts: { ttlMs?: number } = {},
  ) {}

  /** 签发新设备会话（token 只返回一次）。 */
  async issue(
    userId: string,
    meta: { label?: string; userAgent?: string; ipAddress?: string },
  ): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + (this.opts.ttlMs ?? DEFAULT_SESSION_TTL_MS));
    const session = await this.repo.create({
      id: ulid(),
      userId,
      tokenHash: hashToken(token),
      label: meta.label,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
      expiresAt,
    });
    return { session, token };
  }

  /** 校验 cookie token → 有效 DeviceSession（未撤销 + 未过期）；无效 → undefined。 */
  async validateToken(token: string): Promise<DeviceSessionRow | undefined> {
    if (token === '' || token.length < 16) return undefined;
    return this.repo.findValidByTokenHash(hashToken(token));
  }

  /** 当前设备滚动续期（refresh）；已撤销 / 过期 → undefined。 */
  async rotate(sessionId: string): Promise<DeviceSessionRow | undefined> {
    const expiresAt = new Date(Date.now() + (this.opts.ttlMs ?? DEFAULT_SESSION_TTL_MS));
    return this.repo.extendSession(sessionId, expiresAt);
  }

  /** 按 id 取会话（设备列表 / 撤销目标校验用；含已撤销）。 */
  async findById(sessionId: string): Promise<DeviceSessionRow | undefined> {
    return this.repo.findById(sessionId);
  }

  async revoke(sessionId: string): Promise<boolean> {
    return this.repo.revoke(sessionId);
  }

  async revokeAllForUser(userId: string): Promise<number> {
    return this.repo.revokeAllForUser(userId);
  }

  async listByUser(userId: string): Promise<DeviceSessionRow[]> {
    return this.repo.listByUser(userId);
  }

  /** 清理已过期且已撤销会话（启动 / 周期运维）。 */
  async cleanupExpired(): Promise<number> {
    return this.repo.deleteExpired();
  }
}
