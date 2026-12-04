/**
 * Message Time Awareness V1: deterministic Asia/Shanghai formatting & frozen metadata helpers.
 *
 * Pure formatting and parsing logic only; never mutates message.content, sourceContent,
 * systemPrompt, or cache_control.
 */

export interface FrozenTimeContextV1 {
  version: 1;
  kind: 'user' | 'wakeup';
  timezone: string;
  /** Full UTC ISO-8601 instant of the event (message.created_at or wakeup actual_at). */
  at: string;
  mode: 'first' | 'gap' | 'after_wakeup' | 'wakeup';
  ref_message_id?: string | null;
  ref_at?: string | null;
  gap_ms?: number | null;
  last_user_message_id?: string | null;
  last_user_at?: string | null;
  since_user_ms?: number | null;
  last_assistant_message_id?: string | null;
  last_assistant_at?: string | null;
  since_assistant_ms?: number | null;
  wakeup_run_id?: string | null;
  rendered_prefix: string;
}

const MINUTE_FORMAT = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
} as const;
const SHANGHAI_FORMATTER = new Intl.DateTimeFormat('en-CA', { ...MINUTE_FORMAT, timeZone: 'Asia/Shanghai' });

export function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Formats an instant into `YYYY-MM-DD HH:mm` in Asia/Shanghai regardless of host timezone. */
export function formatShanghaiMinute(value: Date | string): string | null {
  return formatMinute(value, SHANGHAI_FORMATTER);
}

function formatMinute(value: Date | string, formatter: Intl.DateTimeFormat): string | null {
  const date = toValidDate(value);
  if (!date) return null;
  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const { year, month, day, hour, minute } = map;
  if (!year || !month || !day || !hour || !minute) return null;
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

/** Formats non-negative elapsed milliseconds into fixed Chinese duration units. */
export function formatElapsedDuration(diffMs: number | null | undefined): string | null {
  if (typeof diffMs !== 'number' || !Number.isFinite(diffMs) || diffMs < 0) return null;
  if (diffMs < 60_000) return '不足1分钟';
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  let out = '';
  if (days > 0) out += `${days}天`;
  if (hours > 0) out += `${hours}小时`;
  if (minutes > 0) out += `${minutes}分钟`;
  return out || '不足1分钟';
}

export function buildUserTimeContext(input: {
  at: Date | string;
  hadWakeupSinceLastUser: boolean;
  priorVisibleMessage?: { id: string; at: Date | string } | null;
  lastUserMessage?: { id: string; at: Date | string } | null;
  lastAssistantMessage?: { id: string; at: Date | string } | null;
}): FrozenTimeContextV1 | undefined {
  const atDate = toValidDate(input.at);
  if (!atDate) return undefined;
  const formattedAt = formatShanghaiMinute(atDate);
  if (!formattedAt) return undefined;

  if (input.hadWakeupSinceLastUser) {
    const lastUserDate = toValidDate(input.lastUserMessage?.at);
    const sinceUserMs =
      lastUserDate && atDate.getTime() >= lastUserDate.getTime()
        ? atDate.getTime() - lastUserDate.getTime()
        : null;
    const lastAssistantDate = toValidDate(input.lastAssistantMessage?.at);
    const sinceAssistantMs =
      lastAssistantDate && atDate.getTime() >= lastAssistantDate.getTime()
        ? atDate.getTime() - lastAssistantDate.getTime()
        : null;

    const segments = [formattedAt];
    const userDur = formatElapsedDuration(sinceUserMs);
    if (userDur) segments.push(`距上次发言${userDur}`);
    const assistantDur = formatElapsedDuration(sinceAssistantMs);
    if (assistantDur) segments.push(`距助手回复${assistantDur}`);

    return {
      version: 1,
      kind: 'user',
      timezone: 'Asia/Shanghai',
      at: atDate.toISOString(),
      mode: 'after_wakeup',
      last_user_message_id: lastUserDate ? (input.lastUserMessage?.id ?? null) : null,
      last_user_at: lastUserDate ? lastUserDate.toISOString() : null,
      since_user_ms: sinceUserMs,
      last_assistant_message_id: lastAssistantDate ? (input.lastAssistantMessage?.id ?? null) : null,
      last_assistant_at: lastAssistantDate ? lastAssistantDate.toISOString() : null,
      since_assistant_ms: sinceAssistantMs,
      rendered_prefix: `[${segments.join(' · ')}]`,
    };
  }

  const refDate = toValidDate(input.priorVisibleMessage?.at);
  const gapMs =
    refDate && atDate.getTime() >= refDate.getTime()
      ? atDate.getTime() - refDate.getTime()
      : null;
  const gapDur = formatElapsedDuration(gapMs);
  if (gapDur && input.priorVisibleMessage) {
    return {
      version: 1,
      kind: 'user',
      timezone: 'Asia/Shanghai',
      at: atDate.toISOString(),
      mode: 'gap',
      ref_message_id: input.priorVisibleMessage.id,
      ref_at: refDate!.toISOString(),
      gap_ms: gapMs,
      rendered_prefix: `[${formattedAt} · 间隔${gapDur}]`,
    };
  }

  return {
    version: 1,
    kind: 'user',
    timezone: 'Asia/Shanghai',
    at: atDate.toISOString(),
    mode: 'first',
    rendered_prefix: `[${formattedAt}]`,
  };
}

export function buildWakeupTimeContext(input: {
  runId: string;
  actualAt: Date | string;
  timezone?: string;
  lastUserMessage?: { id: string; at: Date | string } | null;
}): FrozenTimeContextV1 | undefined {
  const actualDate = toValidDate(input.actualAt);
  if (!actualDate) return undefined;
  const timezone = input.timezone ?? 'Asia/Shanghai';
  const formattedAt = timezone === 'Asia/Shanghai' ? formatShanghaiMinute(actualDate)
    : formatMinute(actualDate, new Intl.DateTimeFormat('en-CA', { ...MINUTE_FORMAT, timeZone: timezone }));
  if (!formattedAt) return undefined;

  const lastUserDate = toValidDate(input.lastUserMessage?.at);
  const sinceUserMs =
    lastUserDate && actualDate.getTime() >= lastUserDate.getTime()
      ? actualDate.getTime() - lastUserDate.getTime()
      : null;
  const dur = formatElapsedDuration(sinceUserMs);
  const renderedPrefix = dur
    ? `[${formattedAt} · 用户已${dur}未发言]`
    : `[${formattedAt}]`;

  return {
    version: 1,
    kind: 'wakeup',
    timezone,
    at: actualDate.toISOString(),
    mode: 'wakeup',
    wakeup_run_id: input.runId,
    last_user_message_id: lastUserDate ? (input.lastUserMessage?.id ?? null) : null,
    last_user_at: lastUserDate ? lastUserDate.toISOString() : null,
    since_user_ms: sinceUserMs,
    rendered_prefix: renderedPrefix,
  };
}

export function parseFrozenTimeContext(raw: unknown): FrozenTimeContextV1 | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    (obj.kind !== 'user' && obj.kind !== 'wakeup') ||
    (obj.kind === 'user' ? obj.timezone !== 'Asia/Shanghai' : typeof obj.timezone !== 'string' || !obj.timezone) ||
    typeof obj.at !== 'string' ||
    typeof obj.rendered_prefix !== 'string' ||
    obj.rendered_prefix.length === 0
  ) {
    return undefined;
  }
  return raw as FrozenTimeContextV1;
}

/**
 * Renders the frozen time prefix onto the outbound model copy only.
 * Never parses or modifies user prose; idempotency comes strictly from metadata identity.
 */
export function renderTimedModelContent(
  content: string,
  timeContext?: FrozenTimeContextV1 | null,
): string {
  const prefix = timeContext?.rendered_prefix;
  if (!prefix) return content;
  if (content.length === 0) return prefix;
  return `${prefix}\n${content}`;
}
