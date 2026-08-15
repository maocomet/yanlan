import { redactSensitive } from '../log/redact.js';
import { ulid } from '../types/ulid.js';
import type { AuditLogEntry, AuditLogger, AuditLogInput } from './types.js';

/**
 * 内存桩 AuditLog：4.2 阶段不落库（DB 版在 4.6/4.7 接 Repository）。
 * before/after 写入前统一脱敏（Secret 不入 AuditLog，第三关 §2.8）。
 */
export class InMemoryAuditLog implements AuditLogger {
  private readonly entries: AuditLogEntry[] = [];

  async log(input: AuditLogInput): Promise<AuditLogEntry> {
    const entry: AuditLogEntry = {
      id: ulid(),
      actor: input.actor,
      actorAgentId: input.actorAgentId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      before: input.before !== undefined ? redactSensitive(input.before) : undefined,
      after: input.after !== undefined ? redactSensitive(input.after) : undefined,
      requestId: input.requestId,
      ip: input.ip,
      createdAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  /** 测试/调试用：读取已记录条目。 */
  async list(): Promise<AuditLogEntry[]> {
    return [...this.entries];
  }

  /** 测试用：清空。 */
  async clear(): Promise<void> {
    this.entries.length = 0;
  }
}
