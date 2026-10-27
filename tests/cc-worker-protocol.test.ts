import { describe, expect, it } from 'vitest';
import {
  classifyCcEvent,
  IncrementalNdjsonParser,
  NdjsonProtocolError,
  sanitizeStderr,
  StderrFailureClassifier,
  safeCcEventSummary,
  mapCcProtocolEvent,
  extractQuotaPayload,
  safeMcpInitDiagnostic,
} from '../src/cc-worker/index.js';

describe('CC Worker NDJSON protocol', () => {
  it('buffers residual lines and decodes a UTF-8 code point split across chunks', () => {
    const parser = new IncrementalNdjsonParser<{ text: string }>();
    const bytes = new TextEncoder().encode('{"text":"檐岚"}\n{"text":"tail"}');
    const split = bytes.indexOf(0xe5) + 1;
    expect(parser.push(bytes.subarray(0, split))).toEqual([]);
    expect(parser.push(bytes.subarray(split))).toEqual([{ text: '檐岚' }]);
    expect(parser.finish()).toEqual([{ text: 'tail' }]);
  });

  it('accepts CRLF and skips empty lines', () => {
    const parser = new IncrementalNdjsonParser();
    expect(parser.push('\r\n{"ok":true}\r\n\n')).toEqual([{ ok: true }]);
    expect(parser.finish()).toEqual([]);
  });

  it('rejects oversized residual and complete lines with a stable code', () => {
    const parser = new IncrementalNdjsonParser(8);
    expect(() => parser.push('123456789')).toThrowError(NdjsonProtocolError);
    try {
      parser.push('123456789\n');
    } catch (error) {
      expect(error).toMatchObject({ code: 'line_too_long' });
    }
  });

  it('rejects invalid JSON and invalid UTF-8 without echoing line contents', () => {
    const parser = new IncrementalNdjsonParser();
    expect(() => parser.push('secret-token\n')).toThrowError('NDJSON line is not valid JSON');
    expect(() => parser.push(new Uint8Array([0xff, 0x0a]))).toThrowError('NDJSON line is not valid UTF-8');
  });

  it('preserves unknown events as inert forward-compatible records', () => {
    expect(classifyCcEvent({ type: 'future_tool_magic', instruction: 'do not execute' })).toMatchObject({
      kind: 'unknown',
      type: 'future_tool_magic',
      name: 'unknown',
    });
    expect(classifyCcEvent({ type: 'assistant', message: {} })).toMatchObject({
      kind: 'known',
      type: 'assistant',
    });
  });

  it('classifies the documented stream flow and synthetic compatibility events without exposing values', () => {
    // Sources: official Claude Code streaming-output/agent-loop/headless docs. api_retry fields are documented;
    // compact and unknown variants remain synthetic compatibility fixtures pending a real locked-version smoke.
    const fixtures: Array<[unknown, string]> = [
      [{ type: 'system', subtype: 'init', session_id: 'secret-session' }, 'system.init'],
      [{ type: 'system', subtype: 'api_retry', attempt: 1, error: 'rate_limit' }, 'system.api_retry'],
      [{ type: 'system', subtype: 'compact_boundary', compact_metadata: {} }, 'system.compact_boundary'],
      [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'safe', input: {} }] } }, 'assistant.tool_use'],
      [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'private' }] } }, 'user.tool_result'],
      [{ type: 'stream_event', event: { type: 'message_start', message: {} } }, 'stream.message_start'],
      [{ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }, 'stream.content_block_start'],
      [{ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'safe output' } } }, 'stream.text_delta'],
      [{ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"secret":' } } }, 'stream.input_json_delta'],
      [{ type: 'stream_event', event: { type: 'content_block_stop' } }, 'stream.content_block_stop'],
      [{ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } }, 'stream.message_delta'],
      [{ type: 'stream_event', event: { type: 'message_stop' } }, 'stream.message_stop'],
      [{ type: 'result', subtype: 'success', result: 'final' }, 'result.success'],
      [{ type: 'result', subtype: 'error', error: 'private' }, 'result.error'],
      [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rate_limit_type: 'future_window', utilization: 0.42, resetsAt: 1787616000 } }, 'rate_limit.event'],
    ];
    for (const [raw, name] of fixtures) expect(classifyCcEvent(raw)).toMatchObject({ name });
    const unknown = classifyCcEvent({ type: 'future', secret: 'never-log-me', nested: { body: 'private' } });
    const summary = safeCcEventSummary(unknown);
    expect(summary).toEqual({ type: 'future', name: 'unknown', fields: ['nested', 'secret', 'type'] });
    expect(JSON.stringify(summary)).not.toContain('never-log-me');
    expect(JSON.stringify(summary)).not.toContain('private');
  });

  it('maps public text and visible thinking separately, never opaque signatures/tool input/unknown content', () => {
    const text = classifyCcEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } } });
    expect(mapCcProtocolEvent(text)).toEqual([{ type: 'text.delta', delta: 'hello' }]);
    expect(mapCcProtocolEvent(classifyCcEvent({type:'stream_event',event:{type:'content_block_delta',delta:{type:'thinking_delta',thinking:'fictional public summary'}}}))).toEqual([{type:'reasoning.delta',delta:'fictional public summary'}]);
    expect(mapCcProtocolEvent(classifyCcEvent({type:'stream_event',event:{type:'content_block_start',content_block:{type:'thinking',thinking:''}}}))).toEqual([]);
    expect(mapCcProtocolEvent(classifyCcEvent({type:'result',subtype:'success',result:'fictional',usage:{input_tokens:60,output_tokens:101,cache_read_input_tokens:59900}}))).toEqual([{type:'result',content:'fictional',usage:{input_tokens:60,output_tokens:101,cache_read_tokens:59900,accuracy:'official'}}]);
    for (const raw of [
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'opaque' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"token":"x"}' } } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', input: { token: 'x' } }] } },
      { type: 'future', body: 'private' },
    ]) expect(mapCcProtocolEvent(classifyCcEvent(raw))).toEqual([]);
    expect(mapCcProtocolEvent(classifyCcEvent({ type: 'result', subtype: 'error', result: 'must-not-complete' }))).toEqual([{ type: 'runtime.error' }]);
    expect(extractQuotaPayload(classifyCcEvent({type:'rate_limit_event',rate_limit_info:{status:'allowed',rateLimitType:'five_hour',resetsAt:1787616000}}))).toMatchObject({windows:[{kind:'five_hour'}]});
    expect(extractQuotaPayload(classifyCcEvent({ type: 'result', subtype: 'success', rate_limits: { windows: [] } }))).toEqual({ windows: [] });
    expect(extractQuotaPayload(classifyCcEvent({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rate_limit_type: 'future_window', utilization: 0.42, resetsAt: 1787616000 } }))).toMatchObject({
      source: 'claude_stream_json', windows: [{ kind: 'future_window', used_percentage: 42, status: 'allowed_warning' }],
    });
  });
});

describe('CC Worker stderr boundary', () => {
  it('redacts credential shapes, strips controls, and caps diagnostics', () => {
    const value = sanitizeStderr(
      'Authorization: Bearer abc123\u0000 ANTHROPIC_API_KEY=sk-ant-secret password=hunter2',
      { maxChars: 200 },
    );
    expect(value).not.toContain('abc123');
    expect(value).not.toContain('sk-ant-secret');
    expect(value).not.toContain('hunter2');
    expect(value).not.toContain('\u0000');
    expect(value).toContain('[REDACTED]');

    expect(sanitizeStderr('x'.repeat(20), { maxChars: 5 })).toBe('xxxxx…[truncated]');
  });

  it('classifies only allowlisted categories across chunks and stops at its byte budget', () => {
    const split = new StderrFailureClassifier({ maxChars: 256, overlapChars: 32 });
    split.push('upstream ra');
    split.push('te limit; Bearer secret-value; https://user:pass@example.invalid');
    expect(split.result()).toBe('rate_limit');
    expect(JSON.stringify(split)).not.toContain('secret-value');
    expect(JSON.stringify(split)).not.toContain('user:pass');

    const capped = new StderrFailureClassifier({ maxChars: 8, overlapChars: 4 });
    capped.push('12345678');
    capped.push(' authentication OAuth API_KEY=secret');
    expect(capped.result()).toBeUndefined();
    expect(JSON.stringify(capped)).not.toContain('secret');

    const unknown = new StderrFailureClassifier();
    unknown.push('arbitrary diagnostic with sk-ant-private and Authorization: Bearer hidden');
    expect(unknown.result()).toBeUndefined();
    expect(JSON.stringify(unknown)).not.toContain('sk-ant-private');
    expect(JSON.stringify(unknown)).not.toContain('hidden');
  });

  it.each([
    ['authentication', 'authentication failed'],
    ['upstream_unavailable', 'service unavailable 503'],
    ['mcp_initialization', 'MCP initialization failed'],
    ['cli_configuration', 'invalid CLI configuration'],
  ] as const)('classifies %s without retaining the source text', (expected, message) => {
    const classifier = new StderrFailureClassifier();
    classifier.push(message);
    expect(classifier.result()).toBe(expected);
    expect(JSON.stringify(classifier)).not.toContain(message);
  });
});

describe('safe MCP init diagnostics', () => {
  const init = (extra: Record<string, unknown>) => classifyCcEvent({ type: 'system', subtype: 'init', session_id: 'secret-session', ...extra });

  it('reports only the expected connected bridge and tool', () => {
    expect(safeMcpInitDiagnostic(init({ mcp_servers: [{ name: 'yanlan-mcp-bridge', status: 'connected' }], tools: ['mcp__yanlan-mcp-bridge__yanlan_test_echo'], mcp_server_errors: [], permission_denials: [] }))).toEqual({
      expected_bridge_present: true, expected_bridge_status: 'connected', mcp_server_count: 1, mcp_server_error_count: 0,
      expected_tool_present: true, list_avatar_gallery_present: false, set_my_avatar_present: false,
      mcp_tool_count: 1, builtin_tool_count: 0, other_mcp_tool_count: 0,
      permission_denial_count: 0, expected_tool_denied: false, error_categories: [], schema_known: true,
    });
  });

  it('recognizes the two fixed avatar tools without treating them as unknown names', () => {
    expect(safeMcpInitDiagnostic(init({ mcp_servers: [], tools: [
      'mcp__yanlan-mcp-bridge__yanlan_test_echo',
      'mcp__yanlan-mcp-bridge__list_avatar_gallery',
      'mcp__yanlan-mcp-bridge__set_my_avatar',
    ] }))).toMatchObject({ list_avatar_gallery_present: true, set_my_avatar_present: true, mcp_tool_count: 3, other_mcp_tool_count: 0 });
  });

  it.each([
    [[{ name: 'private-server-name', status: 'connected' }], 'missing'],
    [[{ name: 'yanlan-mcp-bridge', status: 'pending' }], 'pending'],
    [[{ name: 'yanlan-mcp-bridge', status: 'error' }], 'error'],
  ] as const)('handles bridge state without exposing names', (mcp_servers, status) => {
    const diagnostic = safeMcpInitDiagnostic(init({ mcp_servers, tools: [] }));
    expect(diagnostic?.expected_bridge_status).toBe(status);
    expect(JSON.stringify(diagnostic)).not.toContain('private-server-name');
  });

  it('counts builtins and other MCP tools without exposing names or error text', () => {
    const diagnostic = safeMcpInitDiagnostic(init({
      mcp_servers: [], tools: ['Read', 'mcp__secret-server__secret-tool'],
      mcp_server_errors: [{ code: 'authentication_error', message: 'Bearer SECRET at /private https://u:p@example.test' }],
      permission_denials: [{ tool_name: 'mcp__yanlan-mcp-bridge__yanlan_test_echo', reason: 'API_KEY=SECRET' }],
    }));
    expect(diagnostic).toMatchObject({ builtin_tool_count: 1, other_mcp_tool_count: 1, mcp_server_error_count: 1, permission_denial_count: 1, expected_tool_denied: true, error_categories: ['authentication'] });
    const encoded = JSON.stringify(diagnostic);
    for (const secret of ['Read', 'secret-server', 'secret-tool', 'Bearer', 'SECRET', '/private', 'example.test', 'API_KEY']) expect(encoded).not.toContain(secret);
  });

  it('degrades missing, malformed and future shapes without throwing or leaking', () => {
    expect(safeMcpInitDiagnostic(init({ mcp_servers: 'future', tools: { value: 'secret-tool' }, mcp_server_errors: { message: 'TOKEN' } }))).toMatchObject({
      expected_bridge_status: 'unknown', schema_known: false, mcp_server_count: 0, mcp_tool_count: 0, expected_tool_denied: 'unknown', error_categories: [],
    });
  });
});
