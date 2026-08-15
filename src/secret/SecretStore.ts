import { createHash } from 'node:crypto';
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

/** 主密钥经 SHA-256 归一化为 32 字节（AES-256 要求）。 */
export function deriveMasterKey(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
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

  constructor(masterKey: string) {
    if (masterKey === undefined || masterKey === '') {
      throw new Error('SECRET_MASTER_KEY 未配置');
    }
    if (masterKey.length < 8) {
      throw new Error('SECRET_MASTER_KEY 过短（至少 8 字符）');
    }
    this.masterKey = deriveMasterKey(masterKey);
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
export function createSecretStore(masterKey: string): InMemorySecretStore {
  return new InMemorySecretStore(masterKey);
}
