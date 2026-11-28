import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import { AppError } from '../errors/AppError.js';

export type ReadBasisEntityKind = 'memory' | 'social_person' | 'social_event' | 'memory_todo';

export interface TrustedToolScope {
  scopeKey: string;
  generationId: string;
  conversationId: string;
  agentId: string;
  toolCallId: string;
  idempotencyKey?: string;
  maintenanceTaskId?: string;
}

export interface StoredReadBasis extends Record<string, unknown> {
  scope_key: string;
  generation_id: string;
  conversation_id: string;
  agent_id: string;
  entity_kind: ReadBasisEntityKind;
  entity_id: string;
  read_version: number;
  append_epoch: number;
  content_hash: string;
  snapshot: Record<string, unknown>;
  complete: boolean;
  source_tool_call_id: string | null;
  updated_at: Date;
}

export function hashJson(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

/**
 * Resolve trusted execution scope from persisted tool_call -> generation -> conversation.
 * Returns null only when called directly outside a persisted generation (e.g. direct service tests or user HTTP routes).
 */
export async function resolveToolScope(db: DbClient, toolCallId?: string): Promise<TrustedToolScope | null> {
  if (!toolCallId) return null;
  const row = (
    await db.execute<{
      generation_id: string;
      conversation_id: string;
      agent_id: string;
      idempotency_key: string | null;
      maintenance_task_id: string | null;
    }>(sql`
      SELECT g.id AS generation_id, g.conversation_id, g.agent_id, t.idempotency_key,
             g.runtime_snapshot->>'maintenance_task_id' AS maintenance_task_id
      FROM tool_call t
      JOIN generation g ON g.id = t.generation_id
      WHERE t.id = ${toolCallId}
      LIMIT 1
    `)
  ).rows[0];
  if (!row) return null;
  return {
    scopeKey: `${row.agent_id}:${row.conversation_id}:${row.generation_id}`,
    generationId: row.generation_id,
    conversationId: row.conversation_id,
    agentId: row.agent_id,
    toolCallId,
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.maintenance_task_id ? { maintenanceTaskId: row.maintenance_task_id } : {}),
  };
}

export function deriveOperationKey(scope: TrustedToolScope | null | undefined, explicitKey?: unknown): string | undefined {
  if (typeof explicitKey === 'string' && explicitKey.trim().length > 0) {
    return `explicit:${explicitKey.trim()}`;
  }
  if (!scope) return undefined;
  return `gen:${scope.generationId}:${scope.idempotencyKey || scope.toolCallId}`;
}

export async function recordReadBasis(
  db: DbClient,
  scope: TrustedToolScope,
  entityKind: ReadBasisEntityKind,
  entityId: string,
  data: {
    version: number;
    appendEpoch?: number;
    contentHash: string;
    snapshot: Record<string, unknown>;
    complete: boolean;
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO memory_tool_read_basis_v1(
      scope_key, generation_id, conversation_id, agent_id, entity_kind, entity_id,
      read_version, append_epoch, content_hash, snapshot, complete, source_tool_call_id, updated_at
    ) VALUES (
      ${scope.scopeKey}, ${scope.generationId}, ${scope.conversationId}, ${scope.agentId},
      ${entityKind}, ${entityId}, ${data.version}, ${data.appendEpoch ?? 0},
      ${data.contentHash}, ${JSON.stringify(data.snapshot)}::jsonb, ${data.complete},
      ${scope.toolCallId}, now()
    )
    ON CONFLICT (scope_key, entity_kind, entity_id) DO UPDATE SET
      read_version = excluded.read_version,
      append_epoch = excluded.append_epoch,
      content_hash = excluded.content_hash,
      snapshot = excluded.snapshot,
      complete = excluded.complete,
      source_tool_call_id = excluded.source_tool_call_id,
      updated_at = now()
  `);
}

export async function getReadBasis(
  db: DbClient,
  scope: TrustedToolScope,
  entityKind: ReadBasisEntityKind,
  entityId: string,
): Promise<StoredReadBasis | undefined> {
  const row = (
    await db.execute<StoredReadBasis>(sql`
      SELECT * FROM memory_tool_read_basis_v1
      WHERE scope_key = ${scope.scopeKey}
        AND entity_kind = ${entityKind}
        AND entity_id = ${entityId}
      LIMIT 1
    `)
  ).rows[0];
  return row;
}

export async function checkToolIdempotency(
  db: DbClient,
  agentId: string,
  operationKey: string,
  requestHash: string,
): Promise<unknown | undefined> {
  const prior = (
    await db.execute<{ request_hash: string; response: unknown }>(sql`
      SELECT request_hash, response
      FROM memory_tool_idempotency_v1
      WHERE agent_id = ${agentId} AND operation_key = ${operationKey}
      LIMIT 1
    `)
  ).rows[0];
  if (!prior) return undefined;
  if (prior.request_hash !== requestHash) {
    throw new AppError('validation_error', { message: '操作标识已用于不同请求，不能重复提交' });
  }
  return prior.response;
}

export async function saveToolIdempotency(
  db: DbClient,
  agentId: string,
  operationKey: string,
  toolName: string,
  requestHash: string,
  response: unknown,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO memory_tool_idempotency_v1(agent_id, operation_key, request_hash, tool_name, response)
    VALUES (${agentId}, ${operationKey}, ${requestHash}, ${toolName}, ${JSON.stringify(response)}::jsonb)
    ON CONFLICT (agent_id, operation_key) DO NOTHING
  `);
}

/**
 * Strip technical version/epoch/hash fields from model-facing memory card outputs.
 * User/internal DTOs remain untouched.
 */
export function sanitizeMemoryForModel(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  delete row.version;
  delete row.append_epoch;
  delete row.fixed_slot;
  delete row.stored_read_policy;
  if (row.deleted_at === null) delete row.deleted_at;
  if (Array.isArray(row.related_memories)) {
    row.related_memories = row.related_memories.map((rel) => {
      if (!rel || typeof rel !== 'object' || Array.isArray(rel)) return rel;
      const clean = { ...(rel as Record<string, unknown>) };
      delete clean.memory_version;
      delete clean.relation_version;
      return clean;
    });
  }
  if (Array.isArray(row.revisions)) {
    row.revisions = row.revisions.map((rev) => {
      if (!rev || typeof rev !== 'object' || Array.isArray(rev)) return rev;
      const clean = { ...(rev as Record<string, unknown>) };
      delete clean.version;
      return clean;
    });
  }
  return row;
}

export function sanitizeSocialForModel(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  delete row.version;
  if (row.deleted_at === null) delete row.deleted_at;
  if (Array.isArray(row.events)) {
    row.events = row.events.map((ev) => sanitizeSocialForModel(ev));
  }
  return row;
}

export async function latestMemoryChangeMeta(
  db: DbClient,
  agentId: string,
  memoryId: string,
): Promise<{ changed_by?: string; changed_at?: string; summary: string } | undefined> {
  const row = (
    await db.execute<{ action: string; before_state: Record<string, unknown>; created_at: Date }>(sql`
      SELECT action, before_state, created_at
      FROM memory_mutation_v03
      WHERE agent_id = ${agentId} AND memory_id = ${memoryId}
        AND action NOT LIKE 'user_opinion_%'
      ORDER BY id DESC
      LIMIT 1
    `)
  ).rows[0];
  if (!row) return undefined;
  const bs = row.before_state ?? {};
  const source = typeof bs.source === 'string' ? bs.source : undefined;
  const changedBy = source?.startsWith('user:')
    ? '用户编辑'
    : source?.startsWith('tool:') || source === 'tool'
      ? '助手工具'
      : source?.startsWith('memory_todo')
        ? '每日整理'
        : source?.includes('rotation')
          ? '上下文轮换'
          : undefined;
  const before = (bs.before && typeof bs.before === 'object' ? bs.before : null) as Record<string, unknown> | null;
  const after = (bs.after && typeof bs.after === 'object' ? bs.after : null) as Record<string, unknown> | null;
  const changes: string[] = [];
  if (before && after) {
    if (before.content !== after.content) changes.push('正文已变化');
    if (before.title !== after.title) changes.push('标题已变化');
    if (JSON.stringify(before.appends ?? []) !== JSON.stringify(after.appends ?? [])) changes.push('有效追加已变化');
    if (before.lifecycle_state !== after.lifecycle_state) changes.push(`状态变为 ${String(after.lifecycle_state ?? '')}`);
  }
  return {
    ...(changedBy ? { changed_by: changedBy } : {}),
    changed_at: new Date(row.created_at).toISOString(),
    summary: changes.length ? changes.join('、') : `最近操作：${row.action}`,
  };
}
