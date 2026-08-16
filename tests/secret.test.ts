import { describe, it, expect } from 'vitest';
import {
  createSecretStore,
  decodeMasterKey,
  decryptEnvelope,
  encryptEnvelope,
  isSecretRef,
  parseSecretRef,
  redactSecretText,
} from '../src/secret/index.js';
import type { SecretEnvelope } from '../src/secret/index.js';

// 32 字节原始密钥的 Base64 / Base64URL 编码（测试用固定占位值，非真实密钥）
const KEY_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const KEY_B64URL = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY'; // unpadded
const WRONG_KEY_B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWY=';
const SHORT_16B_B64 = 'MDEyMzQ1Njc4OWFiY2RlZg=='; // 16 字节
const SHORT_24B_B64 = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3'; // 24 字节

function parse(serialized: string): SecretEnvelope {
  return JSON.parse(serialized) as SecretEnvelope;
}

describe('4.3 SECRET_MASTER_KEY 解码（Base64/Base64URL，严格 32 字节）', () => {
  it('合法 Base64 32 字节密钥 → 初始化成功', () => {
    expect(decodeMasterKey(KEY_B64)).toHaveLength(32);
    expect(() => createSecretStore(KEY_B64)).not.toThrow();
  });

  it('合法 Base64URL（unpadded）32 字节密钥 → 初始化成功', () => {
    expect(decodeMasterKey(KEY_B64URL)).toHaveLength(32);
    expect(() => createSecretStore(KEY_B64URL)).not.toThrow();
  });

  it('decode 后非 32 字节 → 拒绝（fail closed）', () => {
    expect(() => createSecretStore(SHORT_16B_B64)).toThrow();
    expect(() => createSecretStore(SHORT_24B_B64)).toThrow();
  });

  it('非法编码 → 拒绝（fail closed）', () => {
    expect(() => createSecretStore('!!!not-base64!!!')).toThrow();
    expect(() => createSecretStore('ab=cd')).toThrow();
  });

  it('未配置 / 空值 → 拒绝', () => {
    expect(() => createSecretStore('')).toThrow();
    expect(() => createSecretStore('   ')).toThrow();
  });

  it('不再接受任意字符串 passphrase（无 SHA-256 扩展）', () => {
    // 纯字母字符串虽“长度足够”，但 decode 后非 32 字节 → 拒绝
    expect(() => createSecretStore('short')).toThrow();
    expect(() => createSecretStore('this-is-a-passphrase-not-a-32-byte-key')).toThrow();
  });
});

describe('4.3 SecretStore 加密 envelope', () => {
  it('encrypt → decrypt 往返一致；密文不含明文', async () => {
    const s = createSecretStore(KEY_B64);
    const plaintext = 'openrouter key abc';
    const ct = await s.encrypt(plaintext);
    expect(ct).not.toContain(plaintext);
    const pt = await s.decrypt(ct);
    expect(pt).toBe(plaintext);
  });

  it('envelope 结构含 version/algorithm/nonce/ciphertext/auth_tag', async () => {
    const s = createSecretStore(KEY_B64);
    const env = parse(await s.encrypt('x'));
    expect(env.version).toBe(1);
    expect(env.algorithm).toBe('AES-256-GCM');
    for (const field of ['nonce', 'ciphertext', 'auth_tag']) {
      expect(typeof env[field as keyof SecretEnvelope]).toBe('string');
    }
  });

  it('每次加密 nonce 不同（禁止复用）', async () => {
    const s = createSecretStore(KEY_B64);
    const a = parse(await s.encrypt('same-plaintext'));
    const b = parse(await s.encrypt('same-plaintext'));
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('错误主密钥解密 fail closed（抛错）', async () => {
    const s1 = createSecretStore(KEY_B64);
    const ct = await s1.encrypt('secret-value');
    const s2 = createSecretStore(WRONG_KEY_B64);
    await expect(s2.decrypt(ct)).rejects.toThrow();
  });

  it('篡改 ciphertext / auth_tag / version → 解密失败（fail closed）', async () => {
    const s = createSecretStore(KEY_B64);
    const env = parse(await s.encrypt('sensitive'));
    await expect(s.decrypt(JSON.stringify({ ...env, ciphertext: 'AAAA' }))).rejects.toThrow();
    await expect(s.decrypt(JSON.stringify({ ...env, auth_tag: 'BBBB' }))).rejects.toThrow();
    await expect(s.decrypt(JSON.stringify({ ...env, version: 99 }))).rejects.toThrow();
    await expect(s.decrypt('not-json')).rejects.toThrow();
  });

  it('envelope 拒绝非 32 字节主密钥', () => {
    expect(() => encryptEnvelope(Buffer.alloc(16), 'x')).toThrow();
    expect(() => decryptEnvelope(Buffer.alloc(31), { version: 1, algorithm: 'AES-256-GCM', nonce: 'A', ciphertext: 'A', auth_tag: 'A' })).toThrow();
  });

  it('明文永不进入密文形态 / 脱敏输出', async () => {
    const s = createSecretStore(KEY_B64);
    const plaintext = 'super-secret-value-xyz';
    expect(await s.encrypt(plaintext)).not.toContain(plaintext);
    expect(s.redact(`Bearer ${plaintext}`)).not.toContain(plaintext);
  });
});

describe('4.3 redact', () => {
  it('redact 不泄漏明文，常见 key 名打码', () => {
    const s = createSecretStore(KEY_B64);
    const out = s.redact('Bearer sk-abc123xyz api_key=LEAK visible-keep');
    expect(out).not.toContain('sk-abc123xyz');
    expect(out).not.toContain('LEAK');
    expect(out).toContain('***');
    expect(out).toContain('visible-keep');
  });

  it('redactSecretText 独立可用', () => {
    expect(redactSecretText('Bearer sk-xxx')).toBe('Bearer ***');
    expect(redactSecretText('secret=abc')).toBe('secret=***');
  });
});

describe('4.3 secret_ref 语义', () => {
  it('isSecretRef / parseSecretRef 解析 <provider>:<key>', () => {
    expect(isSecretRef('openrouter:key')).toBe(true);
    expect(isSecretRef('mcp:fuxia:token')).toBe(true);
    expect(isSecretRef('bad ref')).toBe(false);
    expect(isSecretRef('')).toBe(false);
    expect(parseSecretRef('mcp:fuxia:token')).toEqual({ provider: 'mcp', key: 'fuxia:token' });
    expect(() => parseSecretRef('nocolon')).toThrow();
    expect(() => parseSecretRef(':empty')).toThrow();
  });

  it('in-memory backend：按 secret_ref 存取', async () => {
    const s = createSecretStore(KEY_B64);
    await s.set('openrouter:key', 'sk-or-123');
    expect(await s.get('openrouter:key')).toBe('sk-or-123');
    expect(await s.get('mcp:fuxia:token')).toBeUndefined();
  });
});
