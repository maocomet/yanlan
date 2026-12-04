import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';
import {
  buildUserTimeContext,
  buildWakeupTimeContext,
  parseFrozenTimeContext,
  type FrozenTimeContextV1,
} from './message-time.js';

interface CausalMessageRow extends Record<string, unknown> {
  id: string;
  conversation_seq: number;
  author_kind: string;
  role: string;
  hidden: boolean;
  status: string;
  source_event: Record<string, unknown> | null;
  created_at: Date | string;
  deleted_at: Date | string | null;
  time_context_v1: unknown;
}

interface WakeupTimeRow extends Record<string, unknown> {
  id: string;
  started_at: Date | string;
  status: string;
}

const EXCLUDED_USER_SOURCE_KINDS = new Set([
  'user_send_cancelled',
  'call_summary',
  'reading_internal',
  'reading_trigger',
  'wakeup_trigger',
]);

const EXCLUDED_ASSISTANT_SOURCE_KINDS = new Set([
  'call_summary',
  'reading_internal',
]);

function sourceEventKind(sourceEvent: unknown): string {
  if (!sourceEvent || typeof sourceEvent !== 'object') return '';
  const kind = (sourceEvent as Record<string, unknown>).kind;
  return typeof kind === 'string' ? kind : '';
}

export function isRealUserMessageMeta(row: {
  authorKind?: string | null;
  role?: string | null;
  hidden?: boolean | null;
  sourceEvent?: unknown;
}): boolean {
  if (row.authorKind && row.authorKind !== 'user') return false;
  if (row.role !== 'user') return false;
  if (row.hidden === true) return false;
  return !EXCLUDED_USER_SOURCE_KINDS.has(sourceEventKind(row.sourceEvent));
}

function isRealVisibleAssistantMeta(row: {
  authorKind?: string | null;
  role?: string | null;
  hidden?: boolean | null;
  status?: string | null;
  sourceEvent?: unknown;
}): boolean {
  if (row.authorKind && row.authorKind !== 'ai') return false;
  if (row.role !== 'assistant') return false;
  if (row.hidden === true) return false;
  if (row.status !== 'complete') return false;
  return !EXCLUDED_ASSISTANT_SOURCE_KINDS.has(sourceEventKind(row.sourceEvent));
}

function toTimestamp(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function causallyVisibleAt(row: CausalMessageRow, atMs: number): boolean {
  const createdMs = toTimestamp(row.created_at);
  if (createdMs === null || createdMs > atMs) return false;
  const deletedMs = toTimestamp(row.deleted_at);
  return deletedMs === null || deletedMs > atMs;
}

/**
 * Resolves and atomically freezes causal time-context metadata onto `message.time_context_v1`
 * and `wakeup_run_v1.time_context_v1` so retries, edits, deletions, truncations, restarts,
 * and context rotations reproduce the exact same frozen prefix.
 */
export class MessageTimeStore {
  constructor(private readonly db: DbClient) {}

  async resolveAndFreezeUserMessages(
    conversationId: string,
    messageIds: string[],
  ): Promise<Map<string, FrozenTimeContextV1>> {
    const out = new Map<string, FrozenTimeContextV1>();
    const uniqueIds = [...new Set(messageIds.filter(Boolean))];
    if (uniqueIds.length === 0) return out;

    const allRows = (
      await this.db.execute<CausalMessageRow>(sql`
        SELECT id, conversation_seq, author_kind, role, hidden, status, source_event, created_at, deleted_at, time_context_v1
        FROM message
        WHERE conversation_id = ${conversationId}
        ORDER BY conversation_seq ASC
      `)
    ).rows;

    const byId = new Map(allRows.map((r) => [r.id, r]));
    const missingTargets: CausalMessageRow[] = [];
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) continue;
      if (
        !isRealUserMessageMeta({
          authorKind: row.author_kind,
          role: row.role,
          hidden: row.hidden,
          sourceEvent: row.source_event,
        })
      ) {
        continue;
      }
      const existing = parseFrozenTimeContext(row.time_context_v1);
      if (existing) {
        out.set(id, existing);
      } else {
        missingTargets.push(row);
      }
    }

    if (missingTargets.length === 0) return out;
    missingTargets.sort((a, b) => a.conversation_seq - b.conversation_seq);

    let wakeups: WakeupTimeRow[] = [];
    try {
      wakeups = (
        await this.db.execute<WakeupTimeRow>(sql`
          SELECT id, started_at, status
          FROM wakeup_run_v1
          WHERE conversation_id = ${conversationId}
            AND started_at IS NOT NULL
            AND status IN ('running', 'sent', 'silent', 'failed', 'cancelled')
          ORDER BY started_at ASC
        `)
      ).rows;
    } catch {
      wakeups = [];
    }

    for (const target of missingTargets) {
      const targetAtMs = toTimestamp(target.created_at);
      if (targetAtMs === null) continue;

      let priorVisible: { id: string; at: Date | string } | null = null;
      let lastUser: { id: string; at: Date | string; ms: number } | null = null;
      let lastAssistant: { id: string; at: Date | string } | null = null;

      for (const candidate of allRows) {
        if (candidate.conversation_seq >= target.conversation_seq) break;
        if (!causallyVisibleAt(candidate, targetAtMs)) continue;
        const candMeta = {
          authorKind: candidate.author_kind,
          role: candidate.role,
          hidden: candidate.hidden,
          status: candidate.status,
          sourceEvent: candidate.source_event,
        };
        const isUser = isRealUserMessageMeta(candMeta);
        const isAssistant = !isUser && isRealVisibleAssistantMeta(candMeta);
        if (!isUser && !isAssistant) continue;
        const candAtMs = toTimestamp(candidate.created_at);
        if (candAtMs === null) continue;
        priorVisible = { id: candidate.id, at: candidate.created_at };
        if (isUser) {
          lastUser = { id: candidate.id, at: candidate.created_at, ms: candAtMs };
        } else if (isAssistant) {
          lastAssistant = { id: candidate.id, at: candidate.created_at };
        }
      }

      const lowerBoundMs = lastUser ? lastUser.ms : Number.NEGATIVE_INFINITY;
      const hadWakeupSinceLastUser = wakeups.some((w) => {
        const wMs = toTimestamp(w.started_at);
        return wMs !== null && wMs > lowerBoundMs && wMs <= targetAtMs;
      });

      const computed = buildUserTimeContext({
        at: target.created_at,
        hadWakeupSinceLastUser,
        priorVisibleMessage: priorVisible,
        lastUserMessage: lastUser ? { id: lastUser.id, at: lastUser.at } : null,
        lastAssistantMessage: lastAssistant,
      });
      if (!computed) continue;

      const frozen = await this.freezeMessageTimeContext(target.id, computed);
      if (frozen) out.set(target.id, frozen);
    }

    return out;
  }

  async resolveAndFreezeWakeup(
    conversationId: string,
    runId: string,
    actualAtIso: string,
    timezone?: string,
  ): Promise<FrozenTimeContextV1 | undefined> {
    let existingRow: { time_context_v1: unknown } | undefined;
    try {
      existingRow = (
        await this.db.execute<{ time_context_v1: unknown }>(sql`
          SELECT time_context_v1 FROM wakeup_run_v1 WHERE id = ${runId} LIMIT 1
        `)
      ).rows[0];
      const existing = parseFrozenTimeContext(existingRow?.time_context_v1);
      if (existing) return existing;
    } catch {
      existingRow = undefined;
    }

    const actualAtMs = toTimestamp(actualAtIso);
    if (actualAtMs === null) return undefined;

    const candidateUsers = (
      await this.db.execute<CausalMessageRow>(sql`
        SELECT id, conversation_seq, author_kind, role, hidden, status, source_event, created_at, deleted_at, time_context_v1
        FROM message
        WHERE conversation_id = ${conversationId}
          AND author_kind = 'user'
          AND role = 'user'
          AND hidden = false
          AND created_at <= ${new Date(actualAtMs)}
        ORDER BY conversation_seq DESC
      `)
    ).rows;

    const lastUser = candidateUsers.find(
      (r) =>
        causallyVisibleAt(r, actualAtMs) &&
        isRealUserMessageMeta({
          authorKind: r.author_kind,
          role: r.role,
          hidden: r.hidden,
          sourceEvent: r.source_event,
        }),
    );

    const computed = buildWakeupTimeContext({
      runId,
      actualAt: actualAtIso,
      timezone,
      lastUserMessage: lastUser ? { id: lastUser.id, at: lastUser.created_at } : null,
    });
    if (!computed) return undefined;

    if (!existingRow) return computed;

    try {
      const inserted = (
        await this.db.execute<{ time_context_v1: unknown }>(sql`
          UPDATE wakeup_run_v1
          SET time_context_v1 = ${JSON.stringify(computed)}::jsonb
          WHERE id = ${runId} AND time_context_v1 IS NULL
          RETURNING time_context_v1
        `)
      ).rows[0];
      if (inserted) {
        return parseFrozenTimeContext(inserted.time_context_v1) ?? computed;
      }
      const winner = (
        await this.db.execute<{ time_context_v1: unknown }>(sql`
          SELECT time_context_v1 FROM wakeup_run_v1 WHERE id = ${runId} LIMIT 1
        `)
      ).rows[0];
      return parseFrozenTimeContext(winner?.time_context_v1) ?? computed;
    } catch {
      return computed;
    }
  }

  private async freezeMessageTimeContext(
    messageId: string,
    computed: FrozenTimeContextV1,
  ): Promise<FrozenTimeContextV1 | undefined> {
    try {
      const inserted = (
        await this.db.execute<{ time_context_v1: unknown }>(sql`
          UPDATE message
          SET time_context_v1 = ${JSON.stringify(computed)}::jsonb
          WHERE id = ${messageId} AND time_context_v1 IS NULL
          RETURNING time_context_v1
        `)
      ).rows[0];
      if (inserted) {
        return parseFrozenTimeContext(inserted.time_context_v1) ?? computed;
      }
      const winner = (
        await this.db.execute<{ time_context_v1: unknown }>(sql`
          SELECT time_context_v1 FROM message WHERE id = ${messageId} LIMIT 1
        `)
      ).rows[0];
      return parseFrozenTimeContext(winner?.time_context_v1) ?? computed;
    } catch {
      return computed;
    }
  }
}
