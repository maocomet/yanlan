import { and, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import { deviceSession } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** device_session 行（v0.2 Gate 6 §8.3 长期设备会话；token_hash = SHA-256(token)）。 */
export type DeviceSessionRow = typeof deviceSession.$inferSelect;
export type DeviceSessionNew = typeof deviceSession.$inferInsert;

/**
 * DeviceSessionRepository：设备会话（登录签发随机 token，服务端只存哈希；撤销 = revoked_at tombstone）。
 * - 校验：`findValidByTokenHash` 只返回未撤销且未过期会话；
 * - 撤销：`revoke`（单会话）/ `revokeAllForUser`（恢复密码后吊销全部，配合 recovery 使用）；
 * - 过期清理：`deleteExpired`（运维/启动清扫）。
 */
export class DeviceSessionRepository extends BaseRepository {
  async create(input: {
    id?: string;
    userId: string;
    tokenHash: string;
    label?: string;
    userAgent?: string;
    ipAddress?: string;
    expiresAt: Date;
    createdAt?: Date;
    lastSeenAt?: Date;
  }): Promise<DeviceSessionRow> {
    const now = new Date();
    const values = {
      id: input.id ?? ulid(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      label: input.label ?? '',
      userAgent: input.userAgent,
      ipAddress: input.ipAddress,
      expiresAt: input.expiresAt,
      createdAt: input.createdAt ?? now,
      lastSeenAt: input.lastSeenAt ?? now,
    };
    const [row] = await this.db.insert(deviceSession).values(values).returning();
    return row!;
  }

  async findById(id: string): Promise<DeviceSessionRow | undefined> {
    const [row] = await this.db.select().from(deviceSession).where(eq(deviceSession.id, id)).limit(1);
    return row;
  }

  /** 有效会话：未撤销 + 未过期。token 已哈希。 */
  async findValidByTokenHash(tokenHash: string): Promise<DeviceSessionRow | undefined> {
    const [row] = await this.db
      .select()
      .from(deviceSession)
      .where(and(eq(deviceSession.tokenHash, tokenHash), isNull(deviceSession.revokedAt), gt(deviceSession.expiresAt, new Date())))
      .limit(1);
    return row;
  }

  /** 某用户全部设备（含已撤销，供设备列表展示状态）。 */
  async listByUser(userId: string): Promise<DeviceSessionRow[]> {
    return this.db
      .select()
      .from(deviceSession)
      .where(eq(deviceSession.userId, userId))
      .orderBy(sql`${deviceSession.createdAt} desc`);
  }

  /** 当前设备滚动续期（refresh：last_seen_at + expires_at 顺延）。 */
  async extendSession(id: string, expiresAt: Date): Promise<DeviceSessionRow | undefined> {
    const [row] = await this.db
      .update(deviceSession)
      .set({ lastSeenAt: new Date(), expiresAt })
      .where(and(eq(deviceSession.id, id), isNull(deviceSession.revokedAt)))
      .returning();
    return row;
  }

  /** 撤销单个设备（tombstone；重复撤销幂等）。 */
  async revoke(id: string, revokedAt: Date = new Date()): Promise<boolean> {
    const [row] = await this.db
      .update(deviceSession)
      .set({ revokedAt })
      .where(and(eq(deviceSession.id, id), isNull(deviceSession.revokedAt)))
      .returning({ id: deviceSession.id });
    return row !== undefined;
  }

  /** 撤销某用户全部设备（恢复密码 / 管理员重置后使用；返回撤销数）。 */
  async revokeAllForUser(userId: string, revokedAt: Date = new Date()): Promise<number> {
    const revoked = await this.db
      .update(deviceSession)
      .set({ revokedAt })
      .where(and(eq(deviceSession.userId, userId), isNull(deviceSession.revokedAt)))
      .returning({ id: deviceSession.id });
    return revoked.length;
  }

  /** 删除已过期 / 已撤销会话（运维清理；`revokedBefore` 可选——撤销超期才物理删）。 */
  async deleteExpired(now: Date = new Date()): Promise<number> {
    const expired = await this.db
      .delete(deviceSession)
      .where(and(lte(deviceSession.expiresAt, now), sql`${deviceSession.revokedAt} is not null`))
      .returning({ id: deviceSession.id });
    return expired.length;
  }
}
