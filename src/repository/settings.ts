import { desc, eq, inArray } from 'drizzle-orm';
import { settings } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** settings 行（第二关 §5.21）。value 为 JSONB。 */
export type SettingsRow = typeof settings.$inferSelect;

function now(): Date {
  return new Date();
}

/**
 * SettingsRepository：键值设置（JSONB value）。
 * 预置键（第二关 §5.21）：message_edit_window_seconds / on_client_disconnect /
 * sse_replay_retention_hours / audit_retention_days / idempotency_retention_hours 等。
 */
export class SettingsRepository extends BaseRepository {
  async get(key: string): Promise<unknown | undefined> {
    const [row] = await this.db.select().from(settings).where(eq(settings.key, key)).limit(1);
    return row?.value;
  }

  async getRow(key: string): Promise<SettingsRow | undefined> {
    const [row] = await this.db.select().from(settings).where(eq(settings.key, key)).limit(1);
    return row;
  }

  /** UPSERT：设置值（保留 description；重复 set 更新 updated_at）。 */
  async set(key: string, value: unknown, description?: string): Promise<SettingsRow> {
    const [row] = await this.db
      .insert(settings)
      .values({ key, value: value as Record<string, unknown>, description, updatedAt: now() })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: value as Record<string, unknown>, description, updatedAt: now() },
      })
      .returning();
    return row!;
  }

  /** 批量读取（保留窗口等启动装配用）。 */
  async getMany(keys: string[]): Promise<Map<string, unknown>> {
    if (keys.length === 0) return new Map();
    const rows = await this.db.select().from(settings).where(inArray(settings.key, keys));
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  async list(): Promise<SettingsRow[]> {
    return this.db.select().from(settings).orderBy(desc(settings.updatedAt));
  }

  async delete(key: string): Promise<boolean> {
    const [row] = await this.db.delete(settings).where(eq(settings.key, key)).returning({ key: settings.key });
    return row !== undefined;
  }
}
