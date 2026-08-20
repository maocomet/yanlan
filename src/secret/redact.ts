/** Bearer token / sk-* 等明显密钥形态。 */
const SECRET_VALUE_RE = /\b(Bearer\s+|sk-)[A-Za-z0-9._~+/=-]{3,}\b/gi;

/** 敏感键值对：key=value / key:value（值非空时打码）。 */
const KEY_VALUE_RE =
  /\b(api[_-]?key|token|secret|password|master[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi;

/**
 * 对文本中的常见密钥模式打码（SecretStore.redact，第三关 §2.8）。
 * 输入 "Bearer sk-xxx" → "Bearer ***"，不泄漏明文。
 */
export function redactSecretText(text: string): string {
  return text
    .replace(SECRET_VALUE_RE, (match, prefix: string) => `${prefix}***`)
    .replace(KEY_VALUE_RE, (match) => match.replace(/[^\s:=]+$/g, '***'));
}

/**
 * 6.1：递归对对象 / 数组 / 字符串中的常见密钥形态打码（6-7 Secret 边界延伸）。
 * 用于工具结果持久化与 `GET /tool-calls/:id` 响应——工具返回的完整结果可能含敏感串
 * （如真实 web_search / MCP 结果），入库 / 出站前统一深脱敏。标量（number/boolean/null）
 * 原样保留。
 */
export function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactSecretText(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v);
    }
    return out;
  }
  return value;
}
