import { describe, it, expect } from 'vitest';
import { constantTimeEqual, extractBearerToken, authenticate } from '../src/auth/authenticator.js';
import { buildApp } from '../src/server/app.js';
import type { AppConfig } from '../src/config/types.js';
import { currentUserId, optionalSession, requireSession } from '../src/routes/session-guard.js';

function config(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    ...partial,
  };
}

describe('4.2 认证原语', () => {
  it('extractBearerToken 提取 Bearer token；无/格式错返回 undefined', () => {
    expect(extractBearerToken('Bearer abc123')).toBe('abc123');
    expect(extractBearerToken('bearer abc123')).toBe('abc123');
    expect(extractBearerToken('Basic abc')).toBeUndefined();
    expect(extractBearerToken(undefined)).toBeUndefined();
    expect(extractBearerToken('Bearer   ')).toBeUndefined();
  });

  it('constantTimeEqual：相等 true；不等/不同长度 false', () => {
    expect(constantTimeEqual('secret-token', 'secret-token')).toBe(true);
    expect(constantTimeEqual('secret-token', 'secret-tokne')).toBe(false);
    expect(constantTimeEqual('short', 'a-much-longer-token')).toBe(false);
  });

  it('authenticate：current 通过；previous 轮换通过；其余拒绝', () => {
    const tokens = { current: 'tok-new', previous: 'tok-old' };
    expect(authenticate('Bearer tok-new', tokens)).toBe(true);
    expect(authenticate('Bearer tok-old', tokens)).toBe(true);
    expect(authenticate('Bearer wrong', tokens)).toBe(false);
    expect(authenticate(undefined, tokens)).toBe(false);
    expect(authenticate('Bearer tok-new', { current: 'tok-new' })).toBe(true);
    expect(authenticate('Bearer tok-old', { current: 'tok-new' })).toBe(false);
  });
});

describe('4.2 Auth 插件（HTTP）', () => {
  function appWithProtected(partial: Partial<AppConfig> = {}) {
    const app = buildApp({
      config: config({ authToken: 'tok-new', authTokenPrevious: 'tok-old', ...partial }),
      logger: false,
    });
    app.get('/api/v1/ping', async () => ({ status: 'ok' }));
    return app;
  }

  it('无 token → 401 authentication_error 信封', async () => {
    const app = appWithProtected();
    const res = await app.inject({ method: 'GET', url: '/api/v1/ping' });
    expect(res.statusCode).toBe(401);
    const body = res.json() as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe('authentication_error');
    expect(typeof body.error.request_id).toBe('string');
    expect(res.headers['x-request-id']).toBe(body.error.request_id);
    await app.close();
  });

  it('错误 token → 401', async () => {
    const app = appWithProtected();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(res.statusCode).toBe(401);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe('authentication_error');
    await app.close();
  });

  it('正确 token → 放行', async () => {
    const app = appWithProtected();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { authorization: 'Bearer tok-new' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('previous token 轮换路径 → 放行', async () => {
    const app = appWithProtected();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { authorization: 'Bearer tok-old' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('真实 buildApp auth：legacy Bearer 不会伪装 device session，null 稳定映射 session_invalid', async () => {
    const app = appWithProtected();
    app.get('/api/v1/session-only', async (req) => {
      expect(optionalSession(req)).toBeUndefined();
      expect(currentUserId(req)).toBeUndefined();
      return { session_id: requireSession(req).id };
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/session-only',
      headers: { authorization: 'Bearer tok-new' },
    });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe('session_invalid');
    await app.close();
  });

  it('healthz / readyz / meta 免认证', async () => {
    const app = appWithProtected();
    for (const url of ['/healthz', '/readyz', '/meta']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, `${url} 应免认证`).not.toBe(401);
    }
    await app.close();
  });

  it('AUTH_TOKEN 未配置 → 受保护路由一律 401（服务拒绝）', async () => {
    const app = appWithProtected({ authToken: undefined });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { authorization: 'Bearer anything' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
