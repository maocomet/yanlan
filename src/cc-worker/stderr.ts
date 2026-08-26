import { redactSensitiveText } from '../log/redact.js';

export interface StderrSanitizeOptions {
  maxChars?: number;
}

export type CcStderrFailureCode =
  | 'authentication'
  | 'rate_limit'
  | 'upstream_unavailable'
  | 'mcp_initialization'
  | 'cli_configuration';

const STDERR_RULES: ReadonlyArray<readonly [CcStderrFailureCode, RegExp]> = [
  ['authentication', /(?:authentication|unauthorized|oauth|login required|invalid token)/i],
  ['rate_limit', /(?:rate limit|too many requests|\b429\b)/i],
  ['upstream_unavailable', /(?:service unavailable|upstream unavailable|overloaded|\b50[23]\b)/i],
  ['mcp_initialization', /(?:mcp.{0,32}(?:initialization|initialize|startup).{0,16}(?:failed|error)|(?:failed|error).{0,16}mcp.{0,32}(?:initialization|initialize|startup))/i],
  ['cli_configuration', /(?:invalid (?:cli )?(?:configuration|option|argument)|unknown option|configuration error)/i],
];

/** Bounded classifier. Raw stderr never leaves this in-memory object. */
export class StderrFailureClassifier {
  readonly #maxChars: number;
  readonly #overlapChars: number;
  #scanned = 0;
  #overlap = '';
  #classification: CcStderrFailureCode | undefined;

  constructor(options: { maxChars?: number; overlapChars?: number } = {}) {
    this.#maxChars = options.maxChars ?? 8192;
    this.#overlapChars = options.overlapChars ?? 128;
    if (!Number.isSafeInteger(this.#maxChars) || this.#maxChars < 1) throw new RangeError('maxChars must be positive');
    if (!Number.isSafeInteger(this.#overlapChars) || this.#overlapChars < 1) throw new RangeError('overlapChars must be positive');
  }

  push(chunk: string): void {
    if (this.#classification !== undefined || this.#scanned >= this.#maxChars) return;
    const remaining = this.#maxChars - this.#scanned;
    const bounded = chunk.slice(0, remaining).replace(/[\u0000-\u001F\u007F]/g, ' ');
    this.#scanned += bounded.length;
    const window = `${this.#overlap}${bounded}`;
    for (const [code, rule] of STDERR_RULES) {
      if (rule.test(window)) {
        this.#classification = code;
        this.#overlap = '';
        return;
      }
    }
    this.#overlap = window.slice(-this.#overlapChars);
  }

  result(): CcStderrFailureCode | undefined {
    return this.#classification;
  }
}

/** Stderr is diagnostics only; sanitize before it reaches events, logs, or persistence. */
export function sanitizeStderr(chunk: string, options: StderrSanitizeOptions = {}): string {
  const maxChars = options.maxChars ?? 4096;
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new RangeError('maxChars must be positive');
  const normalized = chunk.replace(/[^\P{C}\r\n\t]/gu, '');
  const redacted = redactSensitiveText(normalized)
    .replace(/\bsk-ant-[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/\b(?:ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)\s*=\s*[^\s]+/gi, (match) => {
      const separator = match.indexOf('=');
      return `${match.slice(0, separator + 1)}[REDACTED]`;
    });
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}…[truncated]`;
}
