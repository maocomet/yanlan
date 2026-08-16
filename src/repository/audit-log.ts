import { and, asc, desc, eq, lt, sql } from 'drizzle-orm';
import { auditLog } from '../db/schema/index.js';
import { redactSensitive } from '../log/redact.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import type { Page, PageOptions } from './types.js';

/** audit_log 行（第二关 §5.20）。 */
export type AuditLogRow = typeof auditLog.$inferSelect;

export interface AuditLogCreateInput {
  actor: string;
  actorAgentId?: string;
  action: string;
  targetType: string;
  targetId: string;
  before?: unknown;
  after?: unknown;
  requestId?: string;
  ip?: string;
  createdAt?: Date;
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (limit <= 0) return 1;
  return Math.min(limit, 200);
}

/**
 * AuditLogRepository：审计日志落库（第二关 §5.20 / 第三关 §2.1）。
 * **脱敏点集中**：before/after 在写入前统一 `redactSensitive`（Secret 不入 AuditLog，第三关 §2.8）。
 * 审计记录不可修改；仅按 retention 清理过期（删除归维护任务）。
 */
export class AuditLogRepository extends BaseRepository {
  async create(input: AuditLogCreateInput): Promise<AuditLogRow> {
    const [row] = await this.db
      .insert(auditLog)
      .values({
        id: ulid(),
        actor: input.actor,
        actorAgentId: input.actorAgentId,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId,
        before: input.before !== undefined ? (redactSensitive(input.before) as Record<string, unknown>) : undefined,
        after: input.after !== undefined ? (redactSensitive(input.after) as Record<string, unknown>) : undefined,
        requestId: input.requestId,
        ip: input.ip,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<AuditLogRow | undefined> {
    const [row] = await this.db.select().from(auditLog).where(eq(auditLog.id, id)).limit(1);
    return row;
  }

  /** 按 target（type, id）查询，最新在前。 */
  async listByTarget(targetType: string, targetId: string): Promise<AuditLogRow[]> {
    return this.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.targetType, targetType), eq(auditLog.targetId, targetId)))
      .orderBy(desc(auditLog.createdAt));
  }

  /** 游标分页（按 createdAt + id 降序；retention / 审计浏览）。 */
  async list(opts: PageOptions = {}): Promise<Page<AuditLogRow>> {
    const limit = normalizeLimit(opts.limit);
    const cursor = opts.cursor;
    const rows = await this.db
      .select()
      .from(auditLog)
      .where(cursor !== undefined && cursor !== '' ? lt(auditLog.createdAt, new Date(cursor)) : undefined)
      .orderBy(desc(auditLog.createdAt))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    return {
      items,
      next_cursor: hasMore ? (items.at(-1)?.createdAt.toISOString() ?? null) : null,
    };
  }

  /** 按保留窗口清理过期审计（`audit_retention_days`，默认 90）。 */
  async deleteExpired(before: Date): Promise<number> {
    const rows = await this.db
      .delete(auditLog)
      .where(lt(auditLog.createdAt, before))
      .returning({ id: auditLog.id });
    return rows.length;
  }

  async count(): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)` }).from(auditLog);
    return Number(row?.n ?? 0);
  }

  /** 测试辅助：按 id 升序列出全量。 */
  async listAll(): Promise<AuditLogRow[]> {
    return this.db.select().from(auditLog).orderBy(asc(auditLog.createdAt));
  }
}
