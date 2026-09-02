import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseGate7ERecord, readGate7ERecord } from '../scripts/gate7-e-input.mjs';

describe('Gate 7 E single-record stdin contract', () => {
  it('accepts one newline-terminated dry-run without EOF', async () => {
    expect(await readGate7ERecord(Readable.from(['{"mode":"dry-run"}\n']))).toEqual({ mode: 'dry-run' });
  });
  it('accepts a bounded execute record without exposing its prompt', () => {
    expect(parseGate7ERecord(JSON.stringify({ mode: 'execute', prompt: 'fixed' }))).toMatchObject({ mode: 'execute' });
  });
  it.each([
    [Readable.from(['{"mode":"dry-run"}']), 'truncated_input'],
    [Readable.from(['{bad}\n']), 'invalid_json'],
    [Readable.from([`${JSON.stringify({ mode: 'dry-run' })}\n{"mode":"dry-run"}\n`]), 'extra_record'],
    [Readable.from([`${'x'.repeat(5000)}\n`]), 'input_too_large'],
  ])('rejects truncated, malformed, extra, and oversized records', async (stream, error) => {
    await expect(readGate7ERecord(stream)).rejects.toThrow(error);
  });
  it('rejects fields that could expand the execution contract', () => {
    expect(() => parseGate7ERecord(JSON.stringify({ mode: 'execute', prompt: 'x', shell: true }))).toThrow('invalid_input');
    expect(() => parseGate7ERecord(JSON.stringify({ mode: 'execute', prompt: 'x\nnext' }))).toThrow('invalid_prompt');
  });
});
