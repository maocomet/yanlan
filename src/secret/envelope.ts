import { createCipheriv, createDecipheriv, randomBytes, type CipherGCMTypes } from 'node:crypto';

/**
 * 版本化加密 envelope（第三关 §2.8 / 4.3 修订）：
 * { version, algorithm, nonce, ciphertext, auth_tag }，AES-256-GCM。
 * 每次加密使用新的安全随机 nonce；解密失败 fail closed。
 */
export const ENVELOPE_VERSION = 1 as const;
export const ENVELOPE_ALGORITHM = 'AES-256-GCM' as const;
/** crypto API 使用小写算法名以匹配 CipherGCM 类型（名称本身不区分大小写）。 */
const GCM_ALGORITHM: CipherGCMTypes = 'aes-256-gcm';
export const GCM_NONCE_LENGTH = 12;
export const GCM_TAG_LENGTH = 16;

export interface SecretEnvelope {
  version: typeof ENVELOPE_VERSION;
  algorithm: typeof ENVELOPE_ALGORITHM;
  /** base64 */
  nonce: string;
  /** base64 */
  ciphertext: string;
  /** base64 */
  auth_tag: string;
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

export function encryptEnvelope(masterKey: Buffer, plaintext: string | Buffer): SecretEnvelope {
  if (masterKey.length !== 32) {
    throw new EnvelopeError(`master key 必须是 32 字节（当前 ${masterKey.length}）`);
  }
  const nonce = randomBytes(GCM_NONCE_LENGTH); // 每次新的安全随机 nonce，禁止复用
  const cipher = createCipheriv(GCM_ALGORITHM, masterKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    version: ENVELOPE_VERSION,
    algorithm: ENVELOPE_ALGORITHM,
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    auth_tag: authTag.toString('base64'),
  };
}

export function decryptEnvelope(masterKey: Buffer, envelope: SecretEnvelope): Buffer {
  if (masterKey.length !== 32) {
    throw new EnvelopeError(`master key 必须是 32 字节（当前 ${masterKey.length}）`);
  }
  if (envelope.version !== ENVELOPE_VERSION) {
    throw new EnvelopeError(`不支持的 envelope version: ${envelope.version}`);
  }
  if (envelope.algorithm !== ENVELOPE_ALGORITHM) {
    throw new EnvelopeError(`不支持的 algorithm: ${envelope.algorithm}`);
  }
  const nonce = Buffer.from(envelope.nonce, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const authTag = Buffer.from(envelope.auth_tag, 'base64');
  if (nonce.length !== GCM_NONCE_LENGTH || authTag.length !== GCM_TAG_LENGTH) {
    throw new EnvelopeError('envelope 字段长度非法');
  }
  const decipher = createDecipheriv(GCM_ALGORITHM, masterKey, nonce);
  decipher.setAuthTag(authTag);
  // fail closed：认证失败 / 密文被篡改 / 解析错误 → 抛错，绝不返回错误明文
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
