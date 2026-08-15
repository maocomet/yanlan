const SENSITIVE_KEY_RE = /(key|token|secret|password|authorization|credential|master|auth)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/**
 * 递归脱敏：对"敏感键名"下的字符串值打码为 '***'。
 * 用于错误信封 technical_details 等场景，保证 Secret 不进响应体（第二关 §3.9）。
 */
export function redactSensitive(value: unknown, key = ''): unknown {
  if (typeof value === 'string' && key !== '' && isSensitiveKey(key)) {
    return '***';
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactSensitive(v, key));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactSensitive(v, k);
    }
    return out;
  }
  return value;
}
