import { redactSensitiveText } from '../log/redact.js';

export interface StderrSanitizeOptions {
  maxChars?: number;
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
