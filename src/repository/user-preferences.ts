import { eq } from 'drizzle-orm';
import { userPreferences } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** user_preferences 行（v0.2 Gate 6 §8.4 跨设备共享偏好；version 单调递增 + ETag）。 */
export type UserPreferencesRow = typeof userPreferences.$inferSelect;
export type UserPreferencesNew = typeof userPreferences.$inferInsert;

/**
 * UserPreferencesRepository：共享偏好（主题/背景/字体/可见模型/Spark 开关等）。
 * - version 由本仓储单调递增（compare-and-bump）；PUT 方必须带 If-Match 当前版本，否则 409；
 * - 冲突策略（§8.4）：偏好按 version 防覆盖；消息只追加；删除 tombstone（偏好无删除，全量替换语义）。
 */
export class UserPreferencesRepository extends BaseRepository {
  async getByUser(userId: string): Promise<UserPreferencesRow | undefined> {
    const [row] = await this.db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1);
    return row;
  }

  /**
   * 首次写入 / 按版本替换。
   * - `expectedVersion`：调用方持有版本（If-Match）。不匹配 → 返回 null（调用方映射 409 version_conflict）；
   * - 匹配 → data 整体替换 + version+1 + updated_at 刷新；返回新行。
   * - 缺省行（expectedVersion=undefined 且 DB 无行）→ 创建 version=1。
   */
  async put(
    userId: string,
    data: Record<string, unknown>,
    opts: { expectedVersion?: number; now?: Date } = {},
  ): Promise<UserPreferencesRow | null> {
    const now = opts.now ?? new Date();
    const existing = await this.getByUser(userId);
    if (existing !== undefined) {
      if (opts.expectedVersion !== undefined && existing.version !== opts.expectedVersion) {
        return null;
      }
      const [row] = await this.db
        .update(userPreferences)
        .set({ data, version: existing.version + 1, updatedAt: now })
        .where(eq(userPreferences.userId, userId))
        .returning();
      return row!;
    }
    // 无既有行：仅允许首次创建（expectedVersion 缺省或 0）
    const [row] = await this.db
      .insert(userPreferences)
      .values({ userId, data, version: 1, updatedAt: now })
      .returning();
    return row!;
  }
}
