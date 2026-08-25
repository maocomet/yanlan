export const KNOWN_CC_EVENT_TYPES = [
  'system',
  'assistant',
  'user',
  'result',
  'stream_event',
] as const;

export type KnownCcEventType = (typeof KNOWN_CC_EVENT_TYPES)[number];

export type CcProtocolEvent =
  | { kind: 'known'; type: KnownCcEventType; raw: Record<string, unknown> }
  | { kind: 'unknown'; type: string | null; raw: unknown };

const knownTypes = new Set<string>(KNOWN_CC_EVENT_TYPES);

/** Unknown/forward-compatible events are observable, but never treated as trusted commands. */
export function classifyCcEvent(raw: unknown): CcProtocolEvent {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'unknown', type: null, raw };
  }
  const record = raw as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : null;
  if (type !== null && knownTypes.has(type)) {
    return { kind: 'known', type: type as KnownCcEventType, raw: record };
  }
  return { kind: 'unknown', type, raw };
}
