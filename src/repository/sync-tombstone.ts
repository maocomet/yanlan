import { sql } from 'drizzle-orm';
import { syncTombstone } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** sync_tombstone 行（v0.2 Gate 6 §8.4 增量删除 tombstone；硬删除实体 → 删除时写一行）。 */
export type SyncTombstoneRow = typeof syncTombstone.$inferSelect;
export type SyncTombstoneNew = typeof syncTombstone.$inferInsert;

/**
 * SyncTombstoneRepository：硬删除实体的删除记录（MCP / Provider / External Runtime / Search 等）。
 * sync/changes 据此返回 deleted IDs（`{ entity_type, entity_id }`），另一设备可确定本地删除对应项。
 */
export class SyncTombstoneRepository extends BaseRepository {
  /** 记录一次硬删除（幂等：同 entity_type+entity_id 已存在则更新 deleted_at）。 */
  async record(entityType: string, entityId: string, deletedAt: Date = new Date()): Promise<SyncTombstoneRow> {
    const [row] = await this.db
      .insert(syncTombstone)
      .values({ id: ulid(), entityType, entityId, deletedAt })
      .onConflictDoUpdate({
        target: [syncTombstone.entityType, syncTombstone.entityId],
        set: { deletedAt },
      })
      .returning();
    return row!;
  }

  /** `deleted_at > since` 的删除记录（增量；order by deleted_at asc 保证稳定）。 */
  async listSince(since: Date): Promise<SyncTombstoneRow[]> {
    return this.db
      .select()
      .from(syncTombstone)
      .where(sql`${syncTombstone.deletedAt} > ${since}`)
      .orderBy(sql`${syncTombstone.deletedAt} asc`);
  }

  /** 最近一条删除时间（sync wall 纳入）。 */
  async maxDeletedAt(): Promise<Date | undefined> {
    const [row] = await this.db.select({ m: sql<Date>`max(${syncTombstone.deletedAt})` }).from(syncTombstone);
    return row?.m ?? undefined;
  }

  /** 删除过期 tombstone（运维；`before` 之前的删除记录可清理）。 */
  async deleteBefore(before: Date): Promise<number> {
    const deleted = await this.db
      .delete(syncTombstone)
      .where(sql`${syncTombstone.deletedAt} < ${before} AND ${syncTombstone.entityType} <> 'agent'`)
      .returning({ id: syncTombstone.id });
    return deleted.length;
  }
}
