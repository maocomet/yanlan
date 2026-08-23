import { and, eq, sql } from 'drizzle-orm';
import { userPreferences } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** user_preferences 行（v0.2 Gate 6 §8.4 跨设备共享偏好；version 单调递增 + ETag）。 */
export type UserPreferencesRow = typeof userPreferences.$inferSelect;
export type UserPreferencesNew = typeof userPreferences.$inferInsert;

/**
 * UserPreferencesRepository：共享偏好（主题/背景/字体/可见模型/Spark 开关等）。
 * - **原子 CAS**：更新为 `UPDATE ... WHERE version = expectedVersion SET version = version + 1 RETURNING`——
 *   并发两个同版本写入只有一个成功（另一个返回 undefined），杜绝 check-then-act 竞态；
 * - **强制版本**：既有行更新必须带 `expectedVersion`（If-Match）；缺省 → 调用方映射 409；
 * - 冲突策略（§8.4）：偏好按 version 防覆盖；消息只追加；删除 tombstone（偏好无删除，全量替换语义）。
 */
export class UserPreferencesRepository extends BaseRepository {
  async getByUser(userId: string): Promise<UserPreferencesRow | undefined> {
    const [row] = await this.db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1);
    return row;
  }

  /**
   * 原子版本化更新：`WHERE user_id AND version = expectedVersion` → data 替换 + version+1。
   * 成功返回新行；版本不匹配（已被并发更新）→ undefined（调用方映射 409 version_conflict）。
   */
  async putAtomic(
    userId: string,
    data: Record<string, unknown>,
    expectedVersion: number,
    now: Date = new Date(),
  ): Promise<UserPreferencesRow | undefined> {
    const [row] = await this.db
      .update(userPreferences)
      .set({ data, version: sql`${userPreferences.version} + 1`, updatedAt: now })
      .where(and(eq(userPreferences.userId, userId), eq(userPreferences.version, expectedVersion)))
      .returning();
    return row;
  }

  /**
   * 首次创建（无既有行时）；version=1。
   * Codex 复审 P2：并发两个「无既有行」请求可能同时 INSERT → 用 `ON CONFLICT DO NOTHING` 原子化——
   * 一个成功，另一个 0 行 → 返回 'conflict'（调用方映射 409 version_conflict + 当前版本）。
   */
  async createFirst(
    userId: string,
    data: Record<string, unknown>,
    now: Date = new Date(),
  ): Promise<UserPreferencesRow | 'conflict'> {
    const [row] = await this.db
      .insert(userPreferences)
      .values({ userId, data, version: 1, updatedAt: now })
      .onConflictDoNothing()
      .returning();
    return row ?? 'conflict';
  }
}
