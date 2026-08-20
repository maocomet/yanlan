/**
 * 8.0（8-2）零依赖内存滑动窗口 rate limit（§16 确认 §13 ①：无新依赖、无 Redis）。
 *
 * 语义：
 * - `Map<key, number[]>`：每个 key 一个升序时间戳数组；`check` 时先惰性清理窗口外旧时间戳，
 *   窗口内时间戳数 < limit → 记录本次并放行；≥ limit → 不放行 + `retry_after_seconds`；
 * - 进程内存（v0.1 单进程），窗口 / 阈值由配置注入；计数**不入日志、不出错误体**（8-2）；
 * - 每个 key 按需创建，`maxKeys` 兜底防内存无限增长（单用户自用远低于阈值）。
 */

export interface RateLimitCheckResult {
  allowed: boolean;
  /** 窗口满时建议重试等待秒数（>0；allowed=true 时为 undefined）。 */
  retryAfterSeconds?: number;
}

export class SlidingWindowRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(private readonly maxKeys = 100_000) {}

  /**
   * 滑动窗口检查 + 记录（一次调用）：窗口 `windowMs` 内至多 `limit` 次。
   * 窗口满 → 不记录本次 + 返回 `retry_after_seconds`（最小 1s）；`limit <= 0` → 一律拒绝。
   */
  check(key: string, windowMs: number, limit: number): RateLimitCheckResult {
    if (limit <= 0) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)) };
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    let timestamps = this.windows.get(key);
    if (timestamps === undefined) {
      timestamps = [];
      this.windows.set(key, timestamps);
      this.enforceMaxKeys();
    }
    // 惰性清理：丢弃窗口外的旧时间戳（升序数组，仅头部过期）。
    while (timestamps.length > 0 && timestamps[0]! <= cutoff) timestamps.shift();
    if (timestamps.length >= limit) {
      const oldest = timestamps[0]!;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      };
    }
    timestamps.push(now);
    return { allowed: true };
  }

  /** 清理全部 key 的过期时间戳；返回剩余活跃 key 数（测试 / 防泄漏用）。 */
  cleanup(now = Date.now()): number {
    for (const [key, timestamps] of this.windows) {
      const cutoff = now - 1;
      while (timestamps.length > 0 && timestamps[0]! <= cutoff) timestamps.shift();
      if (timestamps.length === 0) this.windows.delete(key);
    }
    return this.windows.size;
  }

  /** 清空全部状态（测试隔离用）。 */
  reset(): void {
    this.windows.clear();
  }

  /** 当前 key 数（测试断言辅助）。 */
  get size(): number {
    return this.windows.size;
  }

  /** 新 key 创建超过 `maxKeys` 兜底：先清理过期空 key，仍超限则淘汰最旧 key。 */
  private enforceMaxKeys(): void {
    if (this.windows.size <= this.maxKeys) return;
    this.cleanup();
    if (this.windows.size <= this.maxKeys) return;
    const oldest = this.windows.keys().next();
    if (!oldest.done && oldest.value !== undefined) this.windows.delete(oldest.value);
  }
}
