/**
 * secret_ref 命名约定（第二关 §3.10）：`<provider>:<key>`。
 * 例：`openrouter:key`、`mcp:fuxia:token`、`external:service_token`。
 * 业务模块只依赖 secret_ref，不直接读 env / 解密。
 */
export type SecretRef = string;

// key 段允许包含冒号（如 mcp:fuxia:token），parseSecretRef 按首个冒号切分
const SECRET_REF_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9_:-]*$/i;

export function isSecretRef(ref: string): boolean {
  return SECRET_REF_RE.test(ref);
}

export interface ParsedSecretRef {
  provider: string;
  key: string;
}

export function parseSecretRef(ref: string): ParsedSecretRef {
  const idx = ref.indexOf(':');
  if (idx <= 0 || idx === ref.length - 1 || !isSecretRef(ref)) {
    throw new Error(`非法 secret_ref: ${ref}`);
  }
  return { provider: ref.slice(0, idx), key: ref.slice(idx + 1) };
}
