/** 敏感键名词表（词尾边界匹配，见 isSensitiveKey）。 */
const SENSITIVE_WORDS = ['key', 'token', 'secret', 'password', 'authorization', 'credential', 'master', 'auth'];

/**
 * 敏感键名判定：敏感词须作为"完整 token"出现——词尾为键名结束 / `_` / 大写 / 数字。
 * 避免 `auth` 子串误伤 `author_kind` / `author_id` 等普通字段（5.1：幂等快照不该把 author_kind 打码成 ***）。
 * 词首不设边界，以保留 camelCase 覆盖（apiKey / authToken / privateKey）。
 */
export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  for (const word of SENSITIVE_WORDS) {
    let idx = lower.indexOf(word);
    while (idx !== -1) {
      // charAt：越界返回 ''（键名结尾）；`author` 后接小写字母（'or'）→ 不是词尾边界 → 不判敏感
      const after = key.charAt(idx + word.length);
      if (after === '' || !/[a-z]/.test(after)) return true;
      idx = lower.indexOf(word, idx + 1);
    }
  }
  return false;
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

/**
 * 对自由文本中的常见凭证形态脱敏。
 *
 * `redactSensitive` 适合结构化对象，但异常 message 是不可信自由文本，可能直接包含
 * `postgres://user:password@host/db`、Bearer token 或 `api_key=...`。错误响应和日志边界
 * 必须在输出前调用本函数，不能只依赖键名脱敏。
 */
export function redactSensitiveText(text: string): string {
  return text
    // URL userinfo：保留 scheme / username / host，隐藏 password。
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, '$1[REDACTED]@')
    // Authorization 头（含可选 Bearer scheme）与独立 Bearer 文本。
    .replace(/\b(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/\b(bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    // URL query 参数中的凭证。
    .replace(
      /([?&](?:api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password|credential)=)[^&#\s]+/gi,
      '$1[REDACTED]',
    )
    // 普通 key=value / key: value 文本。
    .replace(
      /\b((?:api[_-]?key|auth[_-]?token|access[_-]?token|token|secret|password|credential)\s*[:=]\s*)[^\s,;&]+/gi,
      '$1[REDACTED]',
    );
}
