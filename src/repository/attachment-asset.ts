import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { attachmentAsset } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { AppError } from '../errors/AppError.js';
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
        ownerUserId: input.ownerUserId,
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

  /** 所有附件写路径的共同串行点；多资源调用方必须按 id 升序取得锁。 */
  async lockById(id: string): Promise<AttachmentAssetRow | undefined> {
    const [row] = await this.db.select().from(attachmentAsset).where(eq(attachmentAsset.id, id)).for('update');
    return row;
  }

  async listByIdsForUpdate(ids: string[]): Promise<AttachmentAssetRow[]> {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(attachmentAsset)
      .where(inArray(attachmentAsset.id, [...ids].sort()))
      .orderBy(asc(attachmentAsset.id))
      .for('update');
  }

  async findReadyByIdAndOwner(id: string, ownerUserId: string): Promise<AttachmentAssetRow | undefined> {
    const [row] = await this.db
      .select()
      .from(attachmentAsset)
      .where(and(eq(attachmentAsset.id, id), eq(attachmentAsset.ownerUserId, ownerUserId), eq(attachmentAsset.status, 'ready')))
      .limit(1);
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

  /** 计费状态的用户级权威总量；调用方必须先锁 user_account 行。 */
  async listStorage(ownerUserId: string, cursor?: string) {
    return this.db.select({asset: attachmentAsset, referenced: sql<boolean>`exists(select 1 from message_attachment ma where ma.attachment_id = ${attachmentAsset.id}) or exists(select 1 from generation_attachment_link ga where ga.attachment_id = ${attachmentAsset.id})`})
      .from(attachmentAsset).where(and(eq(attachmentAsset.ownerUserId, ownerUserId),sql`${attachmentAsset.status} <> 'deleted'`,cursor ? lt(attachmentAsset.id,cursor) : undefined)).orderBy(desc(attachmentAsset.id)).limit(51);
  }

  async sumQuotaSizeBytes(ownerUserId: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`coalesce(sum(${attachmentAsset.sizeBytes}), 0)` })
      .from(attachmentAsset)
      .where(and(
        eq(attachmentAsset.ownerUserId, ownerUserId),
        sql`${attachmentAsset.status} in ('uploaded','processing','pending_publish','ready')`,
      ));
    const total = Number(row?.total ?? 0);
    if (!Number.isSafeInteger(total) || total < 0) throw new AppError('internal_error', { message: '附件存储计数非法' });
    return total;
  }

  /** 兼容既有测试/运维统计；正式配额写路径使用 sumQuotaSizeBytes。 */
  async sumActiveSizeBytes(): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<number>`coalesce(sum(${attachmentAsset.sizeBytes}), 0)` })
      .from(attachmentAsset)
      .where(sql`${attachmentAsset.status} in ('uploaded','processing','pending_publish','ready')`);
    const total = Number(row?.total ?? 0);
    if (!Number.isSafeInteger(total) || total < 0) throw new AppError('internal_error', { message: '附件存储计数非法' });
    return total;
  }

  async updateStatus(id: string, from: string | string[], status: string): Promise<AttachmentAssetRow | undefined> {
    const allowed = Array.isArray(from) ? from : [from];
    const [row] = await this.db
      .update(attachmentAsset)
      .set({ status })
      .where(and(eq(attachmentAsset.id, id), inArray(attachmentAsset.status, allowed)))
      .returning();
    return row;
  }

  async listByStatus(status: string): Promise<AttachmentAssetRow[]> {
    return this.db.select().from(attachmentAsset).where(eq(attachmentAsset.status, status)).orderBy(asc(attachmentAsset.id));
  }

  /** 测试辅助：按 id 升序列出。 */
  async listAll(): Promise<AttachmentAssetRow[]> {
    return this.db.select().from(attachmentAsset).orderBy(attachmentAsset.id);
  }
}
