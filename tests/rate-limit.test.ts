/**
 * 8.0（8-2）rate limit 测试：
 * - 单元：SlidingWindowRateLimiter（阈值内放行 / 超阈值 429 + retry_after_seconds / 窗口滑动 /
 *   limit=0 / key 独立 / cleanup）；
 * - 内部工具循环不误伤：executor→handler 非 HTTP，高频调用全部成功（8-2）；
 * - HTTP 集成（chat_backend_test）：全局桶超限 429 + retry_after_seconds、关键写路径桶
 *   （messages / generations / upload）、healthz 豁免、SSE GET stream 豁免（8-2 不误伤长连接）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/config/types.js';
import { SlidingWindowRateLimiter } from '../src/rate-limit/index.js';
import { buildApp } from '../src/server/app.js';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';
import type { NormalizedToolCall } from '../src/runtime/index.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { MIN_PNG } from './helpers/image-fixtures.js';

const AUTH = { authorization: 'Bearer test-token' };

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

describe('8.0 · SlidingWindowRateLimiter（纯单测）', () => {
  it('阈值内放行；窗口满拒绝 + retry_after_seconds（≥1s）', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const limiter = new SlidingWindowRateLimiter();
      expect(limiter.check('k', 60_000, 2)).toEqual({ allowed: true });
      expect(limiter.check('k', 60_000, 2)).toEqual({ allowed: true });
      const r = limiter.check('k', 60_000, 2);
      expect(r.allowed).toBe(false);
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      // 窗口满时不记录本次（状态不变）
      expect(limiter.check('k', 60_000, 2).allowed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('窗口滑动后放行（时间戳惰性清理）', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const limiter = new SlidingWindowRateLimiter();
      expect(limiter.check('k', 1000, 1).allowed).toBe(true); // t=0 记录
      expect(limiter.check('k', 1000, 1).allowed).toBe(false); // 仍在窗口内
      vi.setSystemTime(1001); // 越过窗口 → 旧时间戳出窗
      expect(limiter.check('k', 1000, 1).allowed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limit=0 一律拒绝（配置化可立即封禁该桶）', () => {
    const limiter = new SlidingWindowRateLimiter();
    const r = limiter.check('k', 60_000, 0);
    expect(r.allowed).toBe(false);
    expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('不同 key 独立计数；cleanup 清理过期空 key', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const limiter = new SlidingWindowRateLimiter();
      expect(limiter.check('a', 1000, 1).allowed).toBe(true);
      expect(limiter.check('b', 1000, 1).allowed).toBe(true);
      expect(limiter.check('a', 1000, 1).allowed).toBe(false);
      expect(limiter.check('b', 1000, 1).allowed).toBe(false);
      vi.setSystemTime(2000);
      expect(limiter.cleanup()).toBe(0); // 全部过期 → 清空
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('8.0 · 内部工具循环不经过 HTTP 限流器（8-2）', () => {
  it('executor→handler 非 HTTP：高频调用全部成功（即使 HTTP 阈值极小也无 429）', async () => {
    const registry = new ToolRegistry();
    let calls = 0;
    registry.registerBuiltin('echo', async () => {
      calls += 1;
      return { status: 'completed', result: { ok: true } };
    });
    const executor = new UnifiedToolExecutor({ registry, defaultTimeoutMs: 1000 });
    const base: NormalizedToolCall = {
      toolCallId: 'tc',
      externalToolCallId: 'ext',
      toolName: 'echo',
      arguments: {},
    };
    for (let i = 0; i < 500; i += 1) {
      const r = await executor.execute({ ...base, toolCallId: `tc_${i}` }, { agentId: 'agent_8' });
      expect(r.status).toBe('completed');
    }
    expect(calls).toBe(500);
  });
});

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

runIfDb('8.0 · rate limit HTTP 集成（chat_backend_test）', () => {
  let t: TestDb;
  let tempDir: string;

  beforeAll(async () => {
    t = await createTestDb(url!);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanlan-ratelimit-'));
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    if (tempDir !== undefined) fs.rmSync(tempDir, { recursive: true, force: true });
    await t?.pool.end();
  });

  function makeApp(
    rate: Partial<{
      enabled: boolean;
      globalPerMin: number;
      messagesPerMin: number;
      generationsPerMin: number;
      uploadPerHour: number;
    }> = {},
  ) {
    return buildApp({
      config: testConfig({ avatarDataDir: tempDir }),
      db: t.db,
      logger: false,
      rateLimitEnabled: rate.enabled ?? true,
      rateLimitGlobalPerMin: rate.globalPerMin ?? 5,
      rateLimitMessagesPerMin: rate.messagesPerMin ?? 2,
      rateLimitGenerationsPerMin: rate.generationsPerMin ?? 2,
      rateLimitUploadPerHour: rate.uploadPerHour ?? 2,
    });
  }

  it('全局桶：超过阈值 → 429 rate_limit + retry_after_seconds + user_message；不泄漏内部计数', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 2 });
    const r1 = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    expect(r1.statusCode).toBe(200); // 空列表（非豁免 GET，走全局桶）
    const r2 = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    expect(r2.statusCode).toBe(200);
    const r3 = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    expect(r3.statusCode).toBe(429);
    const err = r3.json().error;
    expect(err.code).toBe('rate_limit');
    expect(err.retry_after_seconds).toBeGreaterThanOrEqual(1);
    expect(err.user_message).toBeTruthy();
    // 不泄漏内部计数（无 count / timestamps / window 字段；注意 `rate_limit` 错误码本身含子串 "limit"，勿误伤）
    expect(JSON.stringify(err)).not.toContain('count');
    expect(JSON.stringify(err)).not.toContain('timestamps');
    expect(JSON.stringify(err)).not.toContain('window');
  });

  it('healthz 豁免：全局阈值极小也不 429', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 1 });
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
    }
  });

  it('messages 写路径桶：POST /conversations/:id/messages 第 3 次 → 429', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 100, messagesPerMin: 2 });
    const mk = (): ReturnType<typeof app.inject> =>
      app.inject({
        method: 'POST', url: '/api/v1/conversations/conv_nope/messages', headers: AUTH, payload: { content: 'hi' },
      });
    const r1 = await mk();
    expect(r1.statusCode).not.toBe(429); // conv 不存在 → 404（限流先放行）
    const r2 = await mk();
    expect(r2.statusCode).not.toBe(429);
    const r3 = await mk();
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('rate_limit');
    expect(r3.json().error.retry_after_seconds).toBeGreaterThanOrEqual(1);
  });

  it('generations 写路径桶：POST /conversations/:id/generations 第 3 次 → 429', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 100, generationsPerMin: 2 });
    const mk = (): ReturnType<typeof app.inject> =>
      app.inject({ method: 'POST', url: '/api/v1/conversations/conv_nope/generations', headers: AUTH, payload: {} });
    const r1 = await mk();
    expect(r1.statusCode).not.toBe(429);
    const r2 = await mk();
    expect(r2.statusCode).not.toBe(429);
    const r3 = await mk();
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('rate_limit');
  });

  it('retry 写路径桶：POST /generations/:id/retry 第 3 次 → 429', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 100, generationsPerMin: 2 });
    const mk = (): ReturnType<typeof app.inject> =>
      app.inject({ method: 'POST', url: '/api/v1/generations/gen_nope/retry', headers: AUTH, payload: {} });
    const r1 = await mk();
    expect(r1.statusCode).not.toBe(429);
    const r2 = await mk();
    expect(r2.statusCode).not.toBe(429);
    const r3 = await mk();
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('rate_limit');
  });

  it('upload 桶：POST /avatar-assets 第 3 次 → 429（10/hour 默认，测试注入 2）', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 100, uploadPerHour: 2 });
    const mk = (): ReturnType<typeof app.inject> =>
      app.inject({
        method: 'POST', url: '/api/v1/avatar-assets', headers: AUTH,
        payload: { data_base64: MIN_PNG.toString('base64'), original_name: 'a.png', mime_type: 'image/png' },
      });
    const r1 = await mk();
    expect(r1.statusCode).toBe(201);
    const r2 = await mk();
    expect(r2.statusCode).not.toBe(429); // checksum 去重 → 200
    const r3 = await mk();
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('rate_limit');
  });

  it('SSE GET stream 豁免（8-2 不误伤长连接）：全局阈值极小也不 429', async () => {
    const app = await makeApp({ enabled: true, globalPerMin: 1 });
    // 对照：非豁免 GET 走全局桶，第 2 次即 429
    await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    const ctrl = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
    expect(ctrl.statusCode).toBe(429);
    // 豁免：stream（不存在 → 404，但未被 429 拦截 → 说明未走限流）
    const s1 = await app.inject({ method: 'GET', url: '/api/v1/generations/gen_nope/stream', headers: AUTH });
    expect(s1.statusCode).toBe(404);
    const s2 = await app.inject({ method: 'GET', url: '/api/v1/generations/gen_nope/stream', headers: AUTH });
    expect(s2.statusCode).toBe(404);
  });

  it('RATE_LIMIT_ENABLED 缺省关闭：高并发请求不受影响（7.1 回归不受 8.0 限流破坏）', async () => {
    const app = buildApp({ config: testConfig({ avatarDataDir: tempDir }), db: t.db, logger: false });
    for (let i = 0; i < 30; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/v1/avatar-assets', headers: AUTH });
      expect(res.statusCode).toBe(200);
    }
  });
});
