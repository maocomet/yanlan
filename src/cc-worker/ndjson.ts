export type NdjsonErrorCode = 'line_too_long' | 'invalid_json' | 'invalid_utf8';

export class NdjsonProtocolError extends Error {
  constructor(
    readonly code: NdjsonErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'NdjsonProtocolError';
  }
}

/**
 * Byte-oriented incremental NDJSON decoder. Splitting on LF before UTF-8 decoding
 * makes chunk boundaries (including boundaries inside a code point) irrelevant.
 */
export class IncrementalNdjsonParser<T = unknown> {
  private buffered = new Uint8Array(0);
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly encoder = new TextEncoder();

  constructor(readonly maxLineBytes = 1024 * 1024) {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
      throw new RangeError('maxLineBytes must be a positive safe integer');
    }
  }

  push(chunk: Uint8Array | string): T[] {
    const bytes = typeof chunk === 'string' ? this.encoder.encode(chunk) : chunk;
    if (bytes.byteLength === 0) return [];
    const combined = new Uint8Array(this.buffered.byteLength + bytes.byteLength);
    combined.set(this.buffered);
    combined.set(bytes, this.buffered.byteLength);

    const records: T[] = [];
    let start = 0;
    for (let index = 0; index < combined.byteLength; index += 1) {
      if (combined[index] !== 0x0a) continue;
      let end = index;
      if (end > start && combined[end - 1] === 0x0d) end -= 1;
      const line = combined.subarray(start, end);
      this.assertLength(line.byteLength);
      if (line.byteLength > 0) records.push(this.parseLine(line));
      start = index + 1;
    }

    this.buffered = combined.slice(start);
    this.assertLength(this.buffered.byteLength);
    return records;
  }

  finish(): T[] {
    if (this.buffered.byteLength === 0) return [];
    const line = this.buffered[this.buffered.byteLength - 1] === 0x0d
      ? this.buffered.subarray(0, this.buffered.byteLength - 1)
      : this.buffered;
    this.buffered = new Uint8Array(0);
    this.assertLength(line.byteLength);
    return line.byteLength === 0 ? [] : [this.parseLine(line)];
  }

  reset(): void {
    this.buffered = new Uint8Array(0);
  }

  private assertLength(length: number): void {
    if (length > this.maxLineBytes) {
      this.reset();
      throw new NdjsonProtocolError('line_too_long', `NDJSON line exceeds ${this.maxLineBytes} bytes`);
    }
  }

  private parseLine(line: Uint8Array): T {
    let text: string;
    try {
      text = this.decoder.decode(line);
    } catch {
      throw new NdjsonProtocolError('invalid_utf8', 'NDJSON line is not valid UTF-8');
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new NdjsonProtocolError('invalid_json', 'NDJSON line is not valid JSON');
    }
  }
}
