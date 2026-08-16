import { createHash } from 'node:crypto';

/**
 * 幂等请求体哈希（第三关 §2.3）：
 * `request_hash` 用于"同 scope+key 且同 body → 重放；同 key 不同 body → 409"判定。
 * 使用稳定 JSON 序列化（对象键排序）保证 body 等价 → hash 相等。
 */

export function canonicalStringify(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 请求体 → SHA-256 hex（空体视为 `{}`）。 */
export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(canonicalStringify(body ?? {})).digest('hex');
}
