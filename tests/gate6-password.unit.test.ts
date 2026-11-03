/**
 * v0.2 Gate 6 §8.3 · 密码哈希 / 恢复码单元测试（无 DB）。
 * - hashPassword/verifyPassword 往返、错密码、坏格式、恒定时间语义；
 * - 恢复码生成 / 哈希（只存哈希，明文仅一次下发）。
 */
import { describe, expect, it } from 'vitest';
import { generateRecoveryCode, hashPassword, hashRecoveryCode, parsePasswordHash, verifyPassword } from '../src/auth/password.js';

describe('Gate 6 · 密码 scrypt 哈希', () => {
  it('hashPassword 生成带随机 salt 的编码串，verifyPassword 通过', async () => {
    const encoded = await hashPassword('正确的密码-123456');
    expect(encoded).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(await verifyPassword('正确的密码-123456', encoded)).toBe(true);
  });

  it('两次 hashPassword 的 salt 不同（不固定盐）', async () => {
    const a = await hashPassword('same-password');
    const b = await hashPassword('same-password');
    expect(parsePasswordHash(a)!.salt.equals(parsePasswordHash(b)!.salt)).toBe(false);
  });

  it('错误密码 → false（不抛错，防枚举）', async () => {
    const encoded = await hashPassword('correct-horse');
    expect(await verifyPassword('wrong-password', encoded)).toBe(false);
  });

  it('格式损坏的哈希 → parse 失败且 verify false（fail-safe）', async () => {
    expect(parsePasswordHash('not-a-valid-hash')).toBeUndefined();
    expect(parsePasswordHash('scrypt$1$1$1$zz$zz')).toBeUndefined();
    expect(await verifyPassword('anything', 'garbage')).toBe(false);
  });

  it('参数异常（N/r/p 非法）→ parse 失败', async () => {
    expect(parsePasswordHash('scrypt$0$8$1$aaaa$bbbb')).toBeUndefined();
    expect(parsePasswordHash('scrypt$16384$x$1$aaaa$bbbb')).toBeUndefined();
  });
});

describe('Gate 6 · 一次性恢复码', () => {
  it('生成 26 字符 Crockford Base32（去 I/L/O/U）且不含歧义字符', () => {
    const code = generateRecoveryCode();
    expect(code).toHaveLength(26);
    expect(code).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]+$/);
  });

  it('两次生成不同（随机）', () => {
    expect(generateRecoveryCode()).not.toBe(generateRecoveryCode());
  });

  it('hashRecoveryCode 为 SHA-256 hex（只存哈希）', () => {
    const code = generateRecoveryCode();
    expect(hashRecoveryCode(code)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRecoveryCode(code)).not.toContain(code);
  });
});
