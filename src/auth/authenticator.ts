import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * 恒定时间比较（防时序侧信道，第三关 §2.1）：
 * 对两串先 SHA-256 归一化长度，再 timingSafeEqual，避免长度泄漏。
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export interface AuthTokens {
  current: string;
  /** 轮换过渡期旧令牌（可选） */
  previous?: string;
}

/** 提取 `Authorization: Bearer <token>` 中的 token；无或格式错误返回 undefined。 */
export function extractBearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token === undefined || token === '' ? undefined : token;
}

/** current 或 previous 任一通过即放行（轮换窗口）。 */
export function authenticate(authHeader: string | undefined, tokens: AuthTokens): boolean {
  const presented = extractBearerToken(authHeader);
  if (presented === undefined) return false;
  if (constantTimeEqual(presented, tokens.current)) return true;
  if (tokens.previous !== undefined && constantTimeEqual(presented, tokens.previous)) {
    return true;
  }
  return false;
}
