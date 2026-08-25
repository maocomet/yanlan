export const KNOWN_CC_EVENT_TYPES = [
  'system',
  'assistant',
  'user',
  'result',
  'stream_event',
  'rate_limit_event',
] as const;

export type KnownCcEventType = (typeof KNOWN_CC_EVENT_TYPES)[number];

export type CcProtocolEvent =
  | { kind: 'known'; type: KnownCcEventType; name: CcEventName; raw: Record<string, unknown> }
  | { kind: 'unknown'; type: string | null; name: 'unknown'; raw: unknown };

export type CcEventName =
  | 'system.init' | 'system.api_retry' | 'system.compact_boundary' | 'system.other'
  | 'assistant.message' | 'assistant.tool_use'
  | 'user.message' | 'user.tool_result'
  | 'stream.message_start' | 'stream.content_block_start' | 'stream.text_delta'
  | 'stream.input_json_delta' | 'stream.content_block_stop' | 'stream.message_delta'
  | 'stream.message_stop' | 'stream.other'
  | 'result.success' | 'result.error'
  | 'rate_limit.event';

export interface SafeCcEventSummary {
  type: string | null;
  name: CcEventName | 'unknown';
  fields: string[];
  nestedFields?: string[];
}

const knownTypes = new Set<string>(KNOWN_CC_EVENT_TYPES);

/** Unknown/forward-compatible events are observable, but never treated as trusted commands. */
export function classifyCcEvent(raw: unknown): CcProtocolEvent {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'unknown', type: null, name: 'unknown', raw };
  }
  const record = raw as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : null;
  if (type !== null && knownTypes.has(type)) {
    return { kind: 'known', type: type as KnownCcEventType, name: eventName(type as KnownCcEventType, record), raw: record };
  }
  return { kind: 'unknown', type, name: 'unknown', raw };
}

/** Schema-drift diagnostics contain structure only: never values, chat text, stderr, or credentials. */
export function safeCcEventSummary(event: CcProtocolEvent): SafeCcEventSummary {
  const record = object(event.raw);
  const nested = object(record?.event) ?? object(record?.message);
  return {
    type: event.type,
    name: event.name,
    fields: record === undefined ? [] : Object.keys(record).sort().slice(0, 32),
    ...(nested === undefined ? {} : { nestedFields: Object.keys(nested).sort().slice(0, 32) }),
  };
}

function eventName(type: KnownCcEventType, raw: Record<string, unknown>): CcEventName {
  if (type === 'system') {
    if (raw.subtype === 'init') return 'system.init';
    if (raw.subtype === 'api_retry') return 'system.api_retry';
    if (raw.subtype === 'compact_boundary' || raw.subtype === 'compact') return 'system.compact_boundary';
    return 'system.other';
  }
  if (type === 'result') return raw.subtype === 'success' || raw.is_error === false ? 'result.success' : 'result.error';
  if (type === 'rate_limit_event') return 'rate_limit.event';
  if (type === 'assistant') return hasContentBlock(raw, 'tool_use') ? 'assistant.tool_use' : 'assistant.message';
  if (type === 'user') return hasContentBlock(raw, 'tool_result') ? 'user.tool_result' : 'user.message';
  const inner = object(raw.event);
  if (inner?.type === 'message_start') return 'stream.message_start';
  if (inner?.type === 'content_block_start') return 'stream.content_block_start';
  if (inner?.type === 'content_block_stop') return 'stream.content_block_stop';
  if (inner?.type === 'message_delta') return 'stream.message_delta';
  if (inner?.type === 'message_stop') return 'stream.message_stop';
  if (inner?.type === 'content_block_delta') {
    const delta = object(inner.delta);
    if (delta?.type === 'text_delta') return 'stream.text_delta';
    if (delta?.type === 'input_json_delta') return 'stream.input_json_delta';
  }
  return 'stream.other';
}

function hasContentBlock(raw: Record<string, unknown>, wanted: string): boolean {
  const message = object(raw.message);
  const content = message?.content;
  return Array.isArray(content) && content.some((item) => object(item)?.type === wanted);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
