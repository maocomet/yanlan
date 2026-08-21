import { and, eq, inArray, sql } from 'drizzle-orm';
import { attachmentAsset } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** attachment_asset 行（v0.2 Gate 3 §4.1）。 */
export type AttachmentAssetRow = typeof attachmentAsset.$inferSelect;
export type AttachmentAssetNew = typeof attachmentAsset.$inferInsert;
/** create 入参：id / createdAt 由仓储生成（`?? ulid()` / `?? ts`），调用方可省略。 */
export type AttachmentAssetCreate = Omit<AttachmentAssetNew, 'id' | 'createdAt'> & {
  id?: string;
  createdAt?: Date;
};

function now(): Date {
  return new Date();
}

/**
 * AttachmentAssetRepository：附件二进制资源元数据（`UNIQUE(storage_key)`）。
 * DB 只存元数据，**不存文件字节**；磁盘读写归 `src/attachment/storage.ts`。
 * sha256 非唯一（应用层去重只在业务判定，不同权限域不得因去重泄漏「文件已存在」）。
 */
export class AttachmentAssetRepository extends BaseRepository {
  async create(input: AttachmentAssetCreate): Promise<AttachmentAssetRow> {
    const ts = now();
    const [row] = await this.db
      .insert(attachmentAsset)
      .values({
        id: input.id ?? ulid(),
        storageKey: input.storageKey,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        kind: input.kind,
        status: input.status ?? 'uploaded',
        metadata: input.metadata ?? {},
        createdAt: input.createdAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<AttachmentAssetRow | undefined> {
    const [row] = await this.db.select().from(attachmentAsset).where(eq(attachmentAsset.id, id)).limit(1);
    return row;
  }

  async findByStorageKey(storageKey: string): Promise<AttachmentAssetRow | undefined> {
    const [row] = await this.db
      .select()
      .from(attachmentAsset)
      .where(eq(attachmentAsset.storageKey, storageKey))
      .limit(1);
    return row;
  }

  /** 按 id 批量取（Gate 3b：消息 DTO attachments / 事务内 attachment_ids 校验用）。 */
  async listByIds(ids: string[]): Promise<AttachmentAssetRow[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(attachmentAsset).where(inArray(attachmentAsset.id, ids));
  }

  /** 软删：`status='active'→'deleted'`（历史保留，文件保留）。并发已删 → undefined。 */
  async softDelete(id: string): Promise<AttachmentAssetRow | undefined> {
    const [row] = await this.db
      .update(attachmentAsset)
      .set({ status: 'deleted' })
      .where(and(eq(attachmentAsset.id, id), sql`${attachmentAsset.status} <> 'deleted'`))
      .returning();
    return row;
  }

  /** 硬删（仅未引用附件回收 / 测试运维）：FK restrict 会挡被 message/generation 引用的行。 */
  async hardDelete(id: string): Promise<boolean> {
    const [row] = await this.db
      .delete(attachmentAsset)
      .where(eq(attachmentAsset.id, id))
      .returning({ id: attachmentAsset.id });
    return row !== undefined;
  }

  /** 未软删（status <> 'deleted'）的 size_bytes 总和（总存储量限额用，Gate 0 D6）。 */
  async sumActiveSizeBytes(): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`coalesce(sum(${attachmentAsset.sizeBytes}), 0)` })
      .from(attachmentAsset)
      .where(sql`${attachmentAsset.status} <> 'deleted'`);
    return row?.total ?? 0;
  }

  /** 测试辅助：按 id 升序列出。 */
  async listAll(): Promise<AttachmentAssetRow[]> {
    return this.db.select().from(attachmentAsset).orderBy(attachmentAsset.id);
  }
}
