import { describe, it, expect } from 'vitest';
import {
  createSecretStore,
  decryptEnvelope,
  encryptEnvelope,
  isSecretRef,
  parseSecretRef,
  redactSecretText,
} from '../src/secret/index.js';
import type { SecretEnvelope } from '../src/secret/index.js';

const KEY = 'test-master-key-32bytes-00000000000000';

function parse(serialized: string): SecretEnvelope {
  return JSON.parse(serialized) as SecretEnvelope;
}

describe('4.3 SecretStore 加密 envelope', () => {
  it('encrypt → decrypt 往返一致；密文不含明文', async () => {
    const s = createSecretStore(KEY);
    const plaintext = 'openrouter key abc';
    const ct = await s.encrypt(plaintext);
    expect(ct).not.toContain(plaintext);
    const pt = await s.decrypt(ct);
    expect(pt).toBe(plaintext);
  });

  it('envelope 结构含 version/algorithm/nonce/ciphertext/auth_tag', async () => {
    const s = createSecretStore(KEY);
    const env = parse(await s.encrypt('x'));
    expect(env.version).toBe(1);
    expect(env.algorithm).toBe('AES-256-GCM');
    for (const field of ['nonce', 'ciphertext', 'auth_tag']) {
      expect(typeof env[field as keyof SecretEnvelope]).toBe('string');
    }
  });

  it('每次加密 nonce 不同（禁止复用）', async () => {
    const s = createSecretStore(KEY);
    const a = parse(await s.encrypt('same-plaintext'));
    const b = parse(await s.encrypt('same-plaintext'));
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('错误主密钥解密 fail closed（抛错）', async () => {
    const s1 = createSecretStore(KEY);
    const ct = await s1.encrypt('secret-value');
    const s2 = createSecretStore('another-master-key-0000000000000000');
    await expect(s2.decrypt(ct)).rejects.toThrow();
  });

  it('篡改 ciphertext / auth_tag / version → 解密失败（fail closed）', async () => {
    const s = createSecretStore(KEY);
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
    const s = createSecretStore(KEY);
    const plaintext = 'super-secret-value-xyz';
    expect(await s.encrypt(plaintext)).not.toContain(plaintext);
    expect(s.redact(`Bearer ${plaintext}`)).not.toContain(plaintext);
  });
});

describe('4.3 redact', () => {
  it('redact 不泄漏明文，常见 key 名打码', () => {
    const s = createSecretStore(KEY);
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
    const s = createSecretStore(KEY);
    await s.set('openrouter:key', 'sk-or-123');
    expect(await s.get('openrouter:key')).toBe('sk-or-123');
    expect(await s.get('mcp:fuxia:token')).toBeUndefined();
  });

  it('主密钥未配置 / 过短 → 构造 fail closed', () => {
    expect(() => createSecretStore('')).toThrow();
    expect(() => createSecretStore('short')).toThrow();
  });
});
