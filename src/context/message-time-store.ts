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

interface PriorMessageRow extends Record<string, unknown> {
  id: string;
  last_user_id: string | null;
  last_user_at: string | null;
  last_user_seq: number | null;
  last_assistant_id: string | null;
  last_assistant_at: string | null;
  last_assistant_seq: number | null;
  had_wakeup: boolean;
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

function toTimestamp(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// JavaScript's original comparisons used the millisecond floor of timestamps.
const atMillisecondEnd = sql`date_trunc('milliseconds', target.created_at) + interval '1 millisecond'`;
const causalPredecessor = sql`m.conversation_id = target.conversation_id
  AND m.conversation_seq < target.conversation_seq AND NOT m.hidden
  AND m.created_at < ${atMillisecondEnd}
  AND (m.deleted_at IS NULL OR m.deleted_at >= ${atMillisecondEnd})`;
const userKind = sql`m.author_kind = 'user' AND m.role = 'user'
  AND coalesce(m.source_event->>'kind', '') <> ALL(${sql.param([...EXCLUDED_USER_SOURCE_KINDS])}::text[])`;
const assistantKind = sql`m.author_kind = 'ai' AND m.role = 'assistant' AND m.status = 'complete'
  AND coalesce(m.source_event->>'kind', '') <> ALL(${sql.param([...EXCLUDED_ASSISTANT_SOURCE_KINDS])}::text[])`;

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

    const targets = (
      await this.db.execute<CausalMessageRow>(sql`
        SELECT id, conversation_seq, author_kind, role, hidden, status, source_event, created_at, deleted_at, time_context_v1
        FROM message
        WHERE conversation_id = ${conversationId} AND id = ANY(${sql.param(uniqueIds)}::text[])
      `)
    ).rows;

    const byId = new Map(targets.map((r) => [r.id, r]));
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

    const { rows: predecessors } = await this.db.execute<PriorMessageRow>(sql`
      SELECT target.id, u.id AS last_user_id, u.created_at AS last_user_at, u.conversation_seq AS last_user_seq,
        a.id AS last_assistant_id, a.created_at AS last_assistant_at, a.conversation_seq AS last_assistant_seq,
        EXISTS (
          SELECT 1 FROM wakeup_run_v1 w WHERE w.conversation_id = target.conversation_id
            AND w.started_at IS NOT NULL AND w.status IN ('running', 'sent', 'silent', 'failed', 'cancelled')
            AND w.started_at < ${atMillisecondEnd}
            AND w.started_at >= coalesce(date_trunc('milliseconds', u.created_at) + interval '1 millisecond', '-infinity')
        ) AS had_wakeup
      FROM message target
      LEFT JOIN LATERAL (
        SELECT m.id, m.created_at, m.conversation_seq FROM message m
        WHERE ${causalPredecessor} AND ${userKind}
        ORDER BY m.conversation_seq DESC LIMIT 1
      ) AS u ON true
      LEFT JOIN LATERAL (
        SELECT m.id, m.created_at, m.conversation_seq FROM message m
        WHERE ${causalPredecessor} AND ${assistantKind}
        ORDER BY m.conversation_seq DESC LIMIT 1
      ) AS a ON true
      WHERE target.conversation_id = ${conversationId}
        AND target.id = ANY(${sql.param(missingTargets.map(target => target.id))}::text[])
    `);
    const priorById = new Map(predecessors.map(row => [row.id, row]));
    for (const target of missingTargets) {
      const prior = priorById.get(target.id);
      if (!prior) continue;
      const lastUser = prior.last_user_id && prior.last_user_at ? { id: prior.last_user_id, at: prior.last_user_at } : null;
      const lastAssistant = prior.last_assistant_id && prior.last_assistant_at
        ? { id: prior.last_assistant_id, at: prior.last_assistant_at } : null;
      const priorVisible = (prior.last_user_seq ?? -1) > (prior.last_assistant_seq ?? -1) ? lastUser : lastAssistant;
      const computed = buildUserTimeContext({
        at: target.created_at,
        hadWakeupSinceLastUser: prior.had_wakeup,
        priorVisibleMessage: priorVisible,
        lastUserMessage: lastUser,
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

    const cutoff = new Date(actualAtMs + 1);
    const lastUser = (await this.db.execute<{ id: string; created_at: string }>(sql`
      SELECT m.id, m.created_at FROM message m
      WHERE m.conversation_id = ${conversationId} AND NOT m.hidden AND ${userKind}
        AND m.created_at < ${cutoff} AND (m.deleted_at IS NULL OR m.deleted_at >= ${cutoff})
      ORDER BY m.conversation_seq DESC LIMIT 1
    `)).rows[0];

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
