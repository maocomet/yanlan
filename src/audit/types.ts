export type AuditActor = 'user' | 'ai' | 'system';

/** 审计写入输入（对齐第二关 §5.20 audit_log 列）。 */
export interface AuditLogInput {
  actor: AuditActor;
  /** actor='ai' 时 */
  actorAgentId?: string;
  /** 如 message.edit / config.change */
  action: string;
  /** 表/资源名 */
  targetType: string;
  targetId: string;
  /** JSON 变更前（脱敏后落库） */
  before?: unknown;
  /** JSON 变更后（脱敏后落库） */
  after?: unknown;
  requestId?: string;
  ip?: string;
}

/** 审计条目（内存桩形态；DB 版在 4.6/4.7 接 Repository 实现）。 */
export interface AuditLogEntry {
  id: string;
  actor: AuditActor;
  actorAgentId?: string;
  action: string;
  targetType: string;
  targetId: string;
  before?: unknown;
  after?: unknown;
  requestId?: string;
  ip?: string;
  createdAt: string;
}

/** AuditLog 服务接口：业务只依赖 log() 写入。 */
export interface AuditLogger {
  log(input: AuditLogInput): Promise<AuditLogEntry>;
}
