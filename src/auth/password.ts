import { promisify } from 'node:util';
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

/**
 * v0.2 Gate 6 §8.3：密码抗暴力哈希（Node 内置 `scrypt`，无需原生依赖）。
 * - 带随机 salt；参数 N/r/p 固定并编码进哈希串（`scrypt$N$r$p$salthex$hashhex`），
 *   未来可升级参数/算法（password_algorithm 列已预留版本控制）；
 * - 校验恒定时间比较（timingSafeEqual），登录不枚举账号（统一错误信息见路由层）。
 */

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;
const SALT_BYTES = 16;

const scryptAsync = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number }) => Promise<Buffer>;

/** 生成密码哈希串。算法版本 `scrypt`。 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export interface ParsedPasswordHash {
  algorithm: string;
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

/** 解析哈希串；格式不识别 → undefined（调用方按「未设置/损坏」处理）。 */
export function parsePasswordHash(encoded: string): ParsedPasswordHash | undefined {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return undefined;
  const [alg, nStr, rStr, pStr, saltHex, hashHex] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return undefined;
  if (N <= 0 || r <= 0 || p <= 0) return undefined;
  // 严格校验 hex（Node Buffer.from('zz','hex') 不会抛错而是产出空 buffer——必须显式校验格式）。
  if (!/^[0-9a-f]+$/.test(saltHex!) || !/^[0-9a-f]+$/.test(hashHex!)) return undefined;
  const salt = Buffer.from(saltHex!, 'hex');
  const hash = Buffer.from(hashHex!, 'hex');
  if (salt.length === 0 || hash.length === 0) return undefined;
  return { algorithm: alg, N, r, p, salt, hash };
}

/** 校验密码（恒定时间）；哈希格式损坏 / 无账号 → false（不抛错，避免枚举）。 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parsePasswordHash(encoded);
  if (parsed === undefined) return false;
  try {
    const derived = await scryptAsync(password, parsed.salt, parsed.hash.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
    });
    return timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

/**
 * 防枚举 dummy 哈希（预先计算好的合法 scrypt 串）：账号不存在时对提交密码跑一次
 * `verifyPassword(password, DUMMY_PASSWORD_HASH)`，使「账号存在/不存在」的响应时间一致
 * （恒定时间防枚举；配合统一 invalid_credentials 错误信息）。
 */
export const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$3f0ed3ffe72d3b00687900c06176b1d1$cb55faed880707ac1cd51abc08b4002a2c6de89cf09b189bb80fa50803e5755e';

/** 生成一次性恢复码（26 字节 → 26 字符 Crockford Base32，去 I/L/O/U 防误读；约 130bit 熵）。 */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(26);
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '';
  for (const b of bytes) out += alphabet[b % 32];
  return out;
}

/** 恢复码哈希（SHA-256 hex；服务端只存哈希，一次性消费见 UserAccountRepository.consumeRecoveryCode）。 */
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}
