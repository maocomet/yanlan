import { decryptEnvelope, encryptEnvelope, type SecretEnvelope } from './envelope.js';
import { redactSecretText } from './redact.js';
import type { SecretRef } from './secret-ref.js';

/**
 * SecretStore 抽象（第二关 §3.10）：
 * 所有外部凭证统一经此访问；业务模块只依赖 secret_ref，不直接读 env / 解密。
 */
export interface SecretStore {
  /** 按 secret_ref 解析密钥；不存在返回 undefined。 */
  get(ref: SecretRef): Promise<string | undefined>;
  /** 加密 → 序列化 envelope（JSON）。 */
  encrypt(plaintext: string): Promise<string>;
  /** 解密；认证/格式/解析错误一律 fail closed 抛错。 */
  decrypt(ciphertext: string): Promise<string>;
  /** 对文本打码常见密钥模式，不泄漏明文。 */
  redact(text: string): string;
}

/** AES-256-GCM 要求主密钥严格为 32 字节。 */
export const MASTER_KEY_BYTES = 32;

/**
 * 解码 SECRET_MASTER_KEY（Base64 或 Base64URL，允许带/不带 padding）。
 *
 * SECRET_MASTER_KEY 是服务器机器 Secret，必须是密码学安全随机生成的 32 字节原始密钥，
 * 推荐经 Base64 / Base64URL 编码后放入环境变量。decode 后必须严格等于 32 字节；
 * 编码非法 / 长度不对 → fail closed，初始化失败。
 *
 * 不再接受任意长度字符串经 SHA-256 扩展为 AES-256 key——短口令经一次哈希并不等同
 * 256-bit 随机密钥强度；本阶段也不实现 passphrase KDF（scrypt / Argon2id + salt 属后续设计）。
 */
export function decodeMasterKey(encoded: string | undefined): Buffer {
  if (encoded === undefined || encoded.trim() === '') {
    throw new Error('SECRET_MASTER_KEY 未配置');
  }
  const raw = encoded.trim();
  // base64url 归一化为标准 base64（- → +，_ → /），允许 unpadded
  const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new Error('SECRET_MASTER_KEY 编码非法（需 Base64 或 Base64URL 编码的 32 字节密钥）');
  }
  const padded = b64.length % 4 === 0 ? b64 : `${b64}${'='.repeat(4 - (b64.length % 4))}`;
  let buf: Buffer;
  try {
    buf = Buffer.from(padded, 'base64');
  } catch {
    throw new Error('SECRET_MASTER_KEY 编码非法（需 Base64 或 Base64URL 编码的 32 字节密钥）');
  }
  if (buf.length !== MASTER_KEY_BYTES) {
    throw new Error(`SECRET_MASTER_KEY 解码后必须为 ${MASTER_KEY_BYTES} 字节（当前 ${buf.length}）`);
  }
  return buf;
}

function parseEnvelope(serialized: string): SecretEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error('ciphertext 不是合法 JSON envelope');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('ciphertext 不是合法 envelope');
  }
  const e = parsed as Partial<SecretEnvelope>;
  if (typeof e.version !== 'number' || typeof e.algorithm !== 'string' ||
      typeof e.nonce !== 'string' || typeof e.ciphertext !== 'string' ||
      typeof e.auth_tag !== 'string') {
    throw new Error('envelope 字段不完整');
  }
  return e as SecretEnvelope;
}

/**
 * test / in-memory backend：无需数据库即可单测。
 * 密钥按 secret_ref 存内存（持久化 adapter 在第五/六关接真实凭证时实现）。
 */
export class InMemorySecretStore implements SecretStore {
  private readonly masterKey: Buffer;
  private readonly store = new Map<SecretRef, string>();

  constructor(masterKey: string | undefined) {
    // 解码 Base64/Base64URL 32 字节密钥；长度不对 / 编码非法 → fail closed
    this.masterKey = decodeMasterKey(masterKey);
  }

  /** 测试用：写入一条明文（模拟持久化层数据）。 */
  async set(ref: SecretRef, plaintext: string): Promise<void> {
    this.store.set(ref, plaintext);
  }

  async get(ref: SecretRef): Promise<string | undefined> {
    return this.store.get(ref);
  }

  async encrypt(plaintext: string): Promise<string> {
    return JSON.stringify(encryptEnvelope(this.masterKey, plaintext));
  }

  async decrypt(ciphertext: string): Promise<string> {
    return decryptEnvelope(this.masterKey, parseEnvelope(ciphertext)).toString('utf8');
  }

  redact(text: string): string {
    return redactSecretText(text);
  }
}

/** 便捷工厂。 */
export function createSecretStore(masterKey: string | undefined): InMemorySecretStore {
  return new InMemorySecretStore(masterKey);
}
