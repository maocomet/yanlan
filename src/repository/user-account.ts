import { and, eq, sql } from 'drizzle-orm';
import { userAccount } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** user_account 行（v0.2 Gate 6 §8.3 单用户账号）。 */
export type UserAccountRow = typeof userAccount.$inferSelect;
export type UserAccountNew = typeof userAccount.$inferInsert;

/**
 * UserAccountRepository：单用户账号（密码哈希 / 恢复码哈希）。
 * 单用户语义：`count()` / `getPrimary()` 用于「首建账号」门禁；登录 / 恢复 / CLI 均读写同一账号。
 */
export class UserAccountRepository extends BaseRepository {
  async count(): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(userAccount);
    return row?.n ?? 0;
  }

  /** 当前唯一账号（单用户：最多一行；取最先创建者）。 */
  async getPrimary(): Promise<UserAccountRow | undefined> {
    const [row] = await this.db.select().from(userAccount).orderBy(userAccount.createdAt).limit(1);
    return row;
  }

  /** 头像变更的引用方行锁；调用方必须先锁目标 avatar_asset。 */
  async getPrimaryForUpdate(): Promise<UserAccountRow | undefined> {
    const [row] = await this.db
      .select()
      .from(userAccount)
      .orderBy(userAccount.createdAt)
      .limit(1)
      .for('update');
    return row;
  }

  async findById(id: string): Promise<UserAccountRow | undefined> {
    const [row] = await this.db.select().from(userAccount).where(eq(userAccount.id, id)).limit(1);
    return row;
  }

  async lockById(id: string): Promise<UserAccountRow | undefined> {
    const [row] = await this.db.select().from(userAccount).where(eq(userAccount.id, id)).for('update');
    return row;
  }

  async findByUsername(username: string): Promise<UserAccountRow | undefined> {
    const [row] = await this.db
      .select()
      .from(userAccount)
      .where(sql`lower(${userAccount.username}) = lower(${username})`)
      .limit(1);
    return row;
  }

  async countByAvatarAsset(avatarAssetId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(userAccount)
      .where(eq(userAccount.avatarAssetId, avatarAssetId));
    return row?.n ?? 0;
  }

  async setAvatar(id: string, avatarAssetId: string | null, updatedAt = new Date()): Promise<UserAccountRow | undefined> {
    const [row] = await this.db
      .update(userAccount)
      .set({ avatarAssetId, avatarUpdatedAt: updatedAt, updatedAt })
      .where(eq(userAccount.id, id))
      .returning();
    return row;
  }

  async create(input: {
    id?: string;
    username: string;
    passwordHash: string;
    passwordAlgorithm?: string;
    recoveryCodeHash?: string;
    recoveryCreatedAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
  }): Promise<UserAccountRow> {
    const now = new Date();
    const values = {
      id: input.id ?? ulid(),
      username: input.username,
      passwordHash: input.passwordHash,
      passwordAlgorithm: input.passwordAlgorithm ?? 'scrypt',
      recoveryCodeHash: input.recoveryCodeHash,
      recoveryCreatedAt: input.recoveryCreatedAt,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };
    const [row] = await this.db.insert(userAccount).values(values).returning();
    return row!;
  }

  /** 更新密码（恢复 / CLI 重置后旧密码立即失效）。 */
  async updatePassword(
    id: string,
    passwordHash: string,
    opts: { passwordAlgorithm?: string; updatedAt?: Date } = {},
  ): Promise<UserAccountRow | undefined> {
    const [row] = await this.db
      .update(userAccount)
      .set({
        passwordHash,
        passwordAlgorithm: opts.passwordAlgorithm ?? 'scrypt',
        updatedAt: opts.updatedAt ?? new Date(),
      })
      .where(eq(userAccount.id, id))
      .returning();
    return row;
  }

  /** 保存恢复码哈希（仅存哈希；一次性使用后清空）。 */
  async setRecoveryCode(id: string, recoveryCodeHash: string, recoveryCreatedAt: Date): Promise<void> {
    await this.db
      .update(userAccount)
      .set({ recoveryCodeHash, recoveryCreatedAt, updatedAt: new Date() })
      .where(eq(userAccount.id, id));
  }

  /**
   * 原子条件消费恢复码（一次性）：`WHERE id = ? AND recovery_code_hash = expectedHash`。
   * Codex 复审 P1-1：必须在**事务内**比较本次提交并验证的 hash——否则验证与消费之间被轮换
   * 的恢复码会被旧码误消费（旧码消费新码并重置密码）。expectedHash 不匹配 → 0 行 → false。
   */
  async consumeRecoveryCode(id: string, expectedHash: string): Promise<boolean> {
    const [row] = await this.db
      .update(userAccount)
      .set({ recoveryCodeHash: null, recoveryCreatedAt: null, updatedAt: new Date() })
      .where(and(eq(userAccount.id, id), eq(userAccount.recoveryCodeHash, expectedHash)))
      .returning({ id: userAccount.id });
    return row !== undefined;
  }

  /** 是否有未消费的恢复码哈希（供「是否已生成过恢复码」判断）。 */
  async hasRecoveryCode(id: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: userAccount.id })
      .from(userAccount)
      .where(and(eq(userAccount.id, id), sql`${userAccount.recoveryCodeHash} is not null`))
      .limit(1);
    return row !== undefined;
  }
}
