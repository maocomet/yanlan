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

export type ExpectedMcpBridgeStatus = 'connected' | 'pending' | 'error' | 'missing' | 'unknown';
export type SafeMcpErrorCategory = 'startup_error' | 'initialize_error' | 'tools_list_error' | 'authentication' | 'timeout' | 'protocol_error' | 'unknown';

export interface SafeMcpInitDiagnostic {
  expected_bridge_present: boolean;
  expected_bridge_status: ExpectedMcpBridgeStatus;
  mcp_server_count: number;
  mcp_server_error_count: number;
  expected_tool_present: boolean;
  list_avatar_gallery_present: boolean;
  set_my_avatar_present: boolean;
  mcp_tool_count: number;
  builtin_tool_count: number;
  other_mcp_tool_count: number;
  permission_denial_count: number;
  expected_tool_denied: boolean | 'unknown';
  error_categories: SafeMcpErrorCategory[];
  schema_known: boolean;
}

const EXPECTED_MCP_SERVER = 'yanlan-mcp-bridge';
const EXPECTED_MCP_TOOL = 'mcp__yanlan-mcp-bridge__yanlan_test_echo';
const AVATAR_GALLERY_TOOL = 'mcp__yanlan-mcp-bridge__list_avatar_gallery';
const SET_AVATAR_TOOL = 'mcp__yanlan-mcp-bridge__set_my_avatar';

/** Extracts only bounded counts, booleans and allowlisted enums; names and error text never escape. */
export function safeMcpInitDiagnostic(event: CcProtocolEvent): SafeMcpInitDiagnostic | undefined {
  if (event.kind !== 'known' || event.name !== 'system.init') return undefined;
  const raw = event.raw;
  const servers = Array.isArray(raw.mcp_servers) ? raw.mcp_servers : undefined;
  const tools = Array.isArray(raw.tools) ? raw.tools : undefined;
  const errors = Array.isArray(raw.mcp_server_errors) ? raw.mcp_server_errors : undefined;
  const serverRows = servers?.map(object).filter((row): row is Record<string, unknown> => row !== undefined) ?? [];
  const expected = serverRows.find((row) => row.name === EXPECTED_MCP_SERVER);
  const toolNames = tools?.filter((tool): tool is string => typeof tool === 'string') ?? [];
  const mcpTools = toolNames.filter((tool) => tool.startsWith('mcp__'));
  const denialRows = Array.isArray(raw.permission_denials) ? raw.permission_denials : undefined;
  const deniedNames = denialRows?.flatMap((row) => {
    if (typeof row === 'string') return [row];
    const record = object(row);
    return typeof record?.tool_name === 'string' ? [record.tool_name] : [];
  }) ?? [];
  const categories = new Set<SafeMcpErrorCategory>();
  for (const error of errors ?? []) categories.add(classifySafeMcpError(error));
  return {
    expected_bridge_present: expected !== undefined,
    expected_bridge_status: expected === undefined ? (servers === undefined ? 'unknown' : 'missing') : safeMcpStatus(expected.status),
    mcp_server_count: boundedCount(servers),
    mcp_server_error_count: boundedCount(errors),
    expected_tool_present: mcpTools.includes(EXPECTED_MCP_TOOL),
    list_avatar_gallery_present: mcpTools.includes(AVATAR_GALLERY_TOOL),
    set_my_avatar_present: mcpTools.includes(SET_AVATAR_TOOL),
    mcp_tool_count: boundedCount(mcpTools),
    builtin_tool_count: boundedCount(toolNames.filter((tool) => !tool.startsWith('mcp__'))),
    other_mcp_tool_count: boundedCount(mcpTools.filter((tool) => ![EXPECTED_MCP_TOOL, AVATAR_GALLERY_TOOL, SET_AVATAR_TOOL].includes(tool))),
    permission_denial_count: boundedCount(denialRows),
    expected_tool_denied: denialRows === undefined ? 'unknown' : deniedNames.includes(EXPECTED_MCP_TOOL),
    error_categories: [...categories].sort(),
    schema_known: servers !== undefined && tools !== undefined,
  };
}

function safeMcpStatus(value: unknown): ExpectedMcpBridgeStatus {
  return value === 'connected' || value === 'pending' || value === 'error' ? value : 'unknown';
}

function classifySafeMcpError(value: unknown): SafeMcpErrorCategory {
  const record = object(value);
  const safeCode = typeof record?.code === 'string' ? record.code.toLowerCase() : '';
  if (safeCode === 'startup_error' || safeCode === 'initialize_error' || safeCode === 'tools_list_error' || safeCode === 'timeout' || safeCode === 'protocol_error') return safeCode;
  if (safeCode === 'authentication' || safeCode === 'authentication_error') return 'authentication';
  return 'unknown';
}

function boundedCount(value: unknown[] | undefined): number { return Math.min(value?.length ?? 0, 10_000); }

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
