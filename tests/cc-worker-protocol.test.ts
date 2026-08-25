import { describe, expect, it } from 'vitest';
import {
  classifyCcEvent,
  IncrementalNdjsonParser,
  NdjsonProtocolError,
  sanitizeStderr,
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
    expect(classifyCcEvent({ type: 'future_tool_magic', instruction: 'do not execute' })).toEqual({
      kind: 'unknown',
      type: 'future_tool_magic',
      raw: { type: 'future_tool_magic', instruction: 'do not execute' },
    });
    expect(classifyCcEvent({ type: 'assistant', message: {} })).toMatchObject({
      kind: 'known',
      type: 'assistant',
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
});
