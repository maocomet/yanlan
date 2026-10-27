import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { avatarAsset } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** avatar_asset 行（第二关 §5.3）。 */
export type AvatarAssetRow = typeof avatarAsset.$inferSelect;
export type AvatarAssetNew = typeof avatarAsset.$inferInsert;
/** 7.1 create 入参：id / createdAt 由仓储生成（`?? ulid()` / `?? ts`），调用方可省略。 */
export type AvatarAssetCreate = Omit<AvatarAssetNew, 'id' | 'createdAt'> & { id?: string; createdAt?: Date };

function now(): Date {
  return new Date();
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200);
}

/** 头像图库游标：`(created_at, id)` 复合游标（第三关 §2.4 同款，ISO|id 编码）。 */
export type AvatarAssetCursor = { createdAt: Date; id: string };

export function encodeAvatarAssetCursor(c: AvatarAssetCursor): string {
  return `${c.createdAt.toISOString()}|${c.id}`;
}

export function decodeAvatarAssetCursor(raw: string): AvatarAssetCursor {
  const idx = raw.indexOf('|');
  if (idx <= 0) throw new Error('非法 avatar cursor');
  return { createdAt: new Date(raw.slice(0, idx)), id: raw.slice(idx + 1) };
}

/** 复合游标条件：排序键 < 游标键，或相等时 id < 游标 id（DESC 方向，与 conversation 一致）。 */
function cursorCond(cursor: AvatarAssetCursor): SQL {
  return sql`(${avatarAsset.createdAt} < ${cursor.createdAt}) or (${avatarAsset.createdAt} = ${cursor.createdAt} and ${avatarAsset.id} < ${cursor.id})`;
}

/**
 * AvatarAssetRepository：头像图库资源（`UNIQUE(storage_key)` / `UNIQUE(checksum_sha256)`）。
 * DB 只存元数据（storage_key / original_name / mime_type / size_bytes / width / height /
 * checksum_sha256），**不存文件字节**；磁盘读写归 `src/avatar/storage.ts`（7.1）。
 */
export class AvatarAssetRepository extends BaseRepository {
  async create(input: AvatarAssetCreate): Promise<AvatarAssetRow> {
    const ts = now();
    const [row] = await this.db
      .insert(avatarAsset)
      .values({
        id: input.id ?? ulid(),
        storageKey: input.storageKey,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        // 8.0（8-1）：width / height 由 upload 校验链解析后填充；未提供 → null（兼容旧调用）。
        width: input.width ?? null,
        height: input.height ?? null,
        checksumSha256: input.checksumSha256,
        status: input.status ?? 'active',
        createdAt: input.createdAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<AvatarAssetRow | undefined> {
    const [row] = await this.db.select().from(avatarAsset).where(eq(avatarAsset.id, id)).limit(1);
    return row;
  }

  /**
   * 头像引用写入与软删除的唯一串行点。锁顺序固定为 avatar_asset → 引用方行；
   * 必须仅在事务内调用，避免资源状态检查与引用写入之间出现竞态。
   */
  async lockById(id: string): Promise<AvatarAssetRow | undefined> {
    const [row] = await this.db
      .select()
      .from(avatarAsset)
      .where(eq(avatarAsset.id, id))
      .limit(1)
      .for('update');
    return row;
  }

  async findByStorageKey(storageKey: string): Promise<AvatarAssetRow | undefined> {
    const [row] = await this.db.select().from(avatarAsset).where(eq(avatarAsset.storageKey, storageKey)).limit(1);
    return row;
  }

  /** 7.1 checksum 去重（§16 确认 §12 ④）：同 checksum 已有 **active** 资源 → 返回既有，不重复写盘。 */
  async findByChecksumActive(checksumSha256: string): Promise<AvatarAssetRow | undefined> {
    const [row] = await this.db
      .select()
      .from(avatarAsset)
      .where(and(eq(avatarAsset.checksumSha256, checksumSha256), eq(avatarAsset.status, 'active')))
      .limit(1);
    return row;
  }

  /** active 资源游标分页（第三关 §2.4；newest-first；元数据，不含文件字节）。 */
  async listActive(opts: PageOptions = {}): Promise<Page<AvatarAssetRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor =
      opts.cursor !== undefined && opts.cursor !== '' ? decodeAvatarAssetCursor(opts.cursor) : undefined;

    const rows = await this.db
      .select()
      .from(avatarAsset)
      .where(and(eq(avatarAsset.status, 'active'), cursor !== undefined ? cursorCond(cursor) : undefined))
      .orderBy(desc(avatarAsset.createdAt), desc(avatarAsset.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      next_cursor:
        hasMore && last !== undefined
          ? encodeAvatarAssetCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }

  /**
   * 7.1 软删：仅 `status='active'` 且未被 `agent_avatar_state` 引用（引用检查在 service，
   * 7-5 FK restrict 仅挡硬删）。→ `status='deleted'`（历史保留）。返回 undefined 表示不存在。
   */
  async softDelete(id: string): Promise<AvatarAssetRow | undefined> {
    const [row] = await this.db
      .update(avatarAsset)
      .set({ status: 'deleted' })
      .where(and(eq(avatarAsset.id, id), eq(avatarAsset.status, 'active')))
      .returning();
    return row;
  }

  /** 测试辅助：按 id 升序列出（无游标，全量）。 */
  async listAll(): Promise<AvatarAssetRow[]> {
    return this.db.select().from(avatarAsset).orderBy(asc(avatarAsset.id));
  }
}
