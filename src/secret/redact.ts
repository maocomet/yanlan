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
