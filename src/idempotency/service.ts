import { IdempotencyRecordRepository, type IdempotencyRecordRow } from '../repository/index.js';

/** evaluate 判定结果。 */
export type IdempotencyResult =
  | { kind: 'replay'; status: number; snapshot: unknown }
  | { kind: 'conflict' }
  | { kind: 'new' };

export interface IdempotencyRecordInput {
  scope: string;
  key: string;
  requestHash: string;
  resourceType: string;
  resourceId: string;
  status: number;
  snapshot: unknown;
}

/**
 * Idempotency 服务（第三关 §2.3，非仅进程内存）：
 * - 同 `scope+key` + 同 `request_hash` → 重放原 status + 原 response_snapshot；
 * - 同 key 不同 hash → `conflict`（409 由调用方抛 AppError）；
 * - 过期记录视为新 key（删除以便重建，绕开 UNIQUE(scope,key)）。
 * 业务判定在此；数据访问在 IdempotencyRecordRepository。
 */
export class IdempotencyService {
  constructor(
    private readonly repo: IdempotencyRecordRepository,
    /** 保留窗口（小时），默认 24h（第二关 §5.23）。 */
    private readonly retentionHours: number = 24,
  ) {}

  async evaluate(scope: string, key: string, requestHash: string): Promise<IdempotencyResult> {
    const rec = await this.repo.findByScopeAndKey(scope, key);
    if (rec === undefined) return { kind: 'new' };

    if (rec.expiresAt.getTime() <= Date.now()) {
      // 已过期：按新 key 处理；删除旧记录，避免 UNIQUE(scope,key) 冲突
      await this.repo.deleteByScopeAndKey(scope, key);
      return { kind: 'new' };
    }

    if (rec.requestHash === requestHash) {
      return { kind: 'replay', status: rec.responseStatus, snapshot: rec.responseSnapshot };
    }
    return { kind: 'conflict' };
  }

  /** 记录首次成功响应（response_snapshot 必须已脱敏）。 */
  async record(input: IdempotencyRecordInput): Promise<IdempotencyRecordRow> {
    return this.repo.create({
      scope: input.scope,
      idempotencyKey: input.key,
      requestHash: input.requestHash,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      responseStatus: input.status,
      responseSnapshot: input.snapshot,
      expiresAt: new Date(Date.now() + this.retentionHours * 3600 * 1000),
    });
  }

  /** 清理过期记录（维护任务；本阶段不做 systemd timer）。 */
  async cleanup(): Promise<number> {
    return this.repo.deleteExpired(new Date());
  }
}
