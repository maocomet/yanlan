import { and, eq, lt, sql } from 'drizzle-orm';
import { idempotencyRecord } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** idempotency_record 行（第二关 §5.23 / 第三关 §2.3）。 */
export type IdempotencyRecordRow = typeof idempotencyRecord.$inferSelect;

export interface IdempotencyRecordCreateInput {
  scope: string;
  idempotencyKey: string;
  requestHash: string;
  resourceType: string;
  resourceId: string;
  responseStatus: number;
  responseSnapshot?: unknown;
  createdAt?: Date;
  expiresAt: Date;
}

/**
 * IdempotencyRecordRepository：幂等记录持久化（`UNIQUE(scope, idempotency_key)`）。
 * 语义（第三关 §2.3）：同 scope+key+request_hash → 重放原始 status + response_snapshot；
 * 同 key 不同 hash → 409（业务判定在 IdempotencyService，本层只做数据访问）。
 * response_snapshot 入库前必须已脱敏（Secret 不进库，由 service 层保证）。
 */
export class IdempotencyRecordRepository extends BaseRepository {
  async create(input: IdempotencyRecordCreateInput): Promise<IdempotencyRecordRow> {
    const [row] = await this.db
      .insert(idempotencyRecord)
      .values({
        id: ulid(),
        scope: input.scope,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.requestHash,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        responseStatus: input.responseStatus,
        responseSnapshot:
          input.responseSnapshot !== undefined
            ? (input.responseSnapshot as Record<string, unknown>)
            : undefined,
        createdAt: input.createdAt ?? new Date(),
        expiresAt: input.expiresAt,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<IdempotencyRecordRow | undefined> {
    const [row] = await this.db.select().from(idempotencyRecord).where(eq(idempotencyRecord.id, id)).limit(1);
    return row;
  }

  /** 按 `UNIQUE(scope, idempotency_key)` 查找（重放/冲突判定）。 */
  async findByScopeAndKey(scope: string, idempotencyKey: string): Promise<IdempotencyRecordRow | undefined> {
    const [row] = await this.db
      .select()
      .from(idempotencyRecord)
      .where(and(eq(idempotencyRecord.scope, scope), eq(idempotencyRecord.idempotencyKey, idempotencyKey)))
      .limit(1);
    return row;
  }

  /** 保留窗口清理：删除 `expires_at < now` 的过期记录（维护任务）。 */
  async deleteExpired(before: Date): Promise<number> {
    const rows = await this.db
      .delete(idempotencyRecord)
      .where(lt(idempotencyRecord.expiresAt, before))
      .returning({ id: idempotencyRecord.id });
    return rows.length;
  }

  /** 测试辅助：删除一条（scope, key）。 */
  async deleteByScopeAndKey(scope: string, idempotencyKey: string): Promise<boolean> {
    const [row] = await this.db
      .delete(idempotencyRecord)
      .where(and(eq(idempotencyRecord.scope, scope), eq(idempotencyRecord.idempotencyKey, idempotencyKey)))
      .returning({ id: idempotencyRecord.id });
    return row !== undefined;
  }

  async count(): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)` }).from(idempotencyRecord);
    return Number(row?.n ?? 0);
  }

  async listAll(): Promise<IdempotencyRecordRow[]> {
    return this.db.select().from(idempotencyRecord);
  }
}
