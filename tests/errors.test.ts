import { describe, it, expect } from 'vitest';
import { AppError } from '../src/errors/AppError.js';
import { ERROR_CODES, type ErrorCode } from '../src/errors/codes.js';
import { buildApp } from '../src/server/app.js';
import type { AppConfig } from '../src/config/types.js';

function fullConfig(): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    authTokenPrevious: undefined,
    secretMasterKey: 'test-master-key-32bytes-00000000000000',
    databaseUrl: 'postgres://test',
  };
}

/** 构建带抛错路由的测试应用。 */
function appWithThrowRoute() {
  const app = buildApp({ config: fullConfig(), logger: false });
  app.get('/__test/throw', async (req) => {
    const code = (req.query as { code?: string }).code as ErrorCode | undefined;
    if (code === 'custom') {
      throw new AppError('provider_error', {
        message: 'provider boom',
        userMessage: '上游服务异常',
        technicalDetails: { provider: 'openrouter', api_key: 'sk-live-abc123' },
        retryAfterSeconds: 3,
      });
    }
    throw new AppError(code ?? 'internal_error', { message: `boom:${code}` });
  });
  app.get('/__test/throw-raw-secret', async () => {
    throw new Error('failed postgres://user:SUPERSECRET@db/chat?api_key=sk-live-demo');
  });
  app.post('/__test/validation', {
    schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    handler: async () => ({ ok: true }),
  });
  return app;
}

describe('4.1 统一错误框架', () => {
  it('每个错误码映射到正确的 HTTP 状态与信封', async () => {
    const app = appWithThrowRoute();
    const entries = Object.entries(ERROR_CODES) as [ErrorCode, { httpStatus: number }][];
    expect(entries.length).toBeGreaterThanOrEqual(21);
    for (const [code, meta] of entries) {
      const res = await app.inject({
        method: 'GET',
        url: `/__test/throw?code=${code}`,
        headers: { authorization: 'Bearer test-token' },
      });
      expect(res.statusCode).toBe(meta.httpStatus);
      const body = res.json() as { error: { code: string; request_id: string } };
      expect(body.error.code).toBe(code);
      expect(typeof body.error.request_id).toBe('string');
    }
    await app.close();
  });

  it('Fastify schema 校验错误 → 400 validation_error + X-Request-Id 响应头', async () => {
    const app = appWithThrowRoute();
    const res = await app.inject({
      method: 'POST',
      url: '/__test/validation',
      headers: { authorization: 'Bearer test-token' },
      payload: { nope: 1 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe('validation_error');
    expect(body.error.request_id).toBeTruthy();
    expect(res.headers['x-request-id']).toBe(body.error.request_id);
    await app.close();
  });

  it('未匹配路由 → 404 not_found 信封', async () => {
    const app = appWithThrowRoute();
    const res = await app.inject({
      method: 'GET',
      url: '/no/such/route',
      headers: { authorization: 'Bearer test-token' },
    });
    expect(res.statusCode).toBe(404);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe('not_found');
    await app.close();
  });

  it('Secret 不进错误体：technical_details 中敏感键被脱敏', async () => {
    const app = appWithThrowRoute();
    const res = await app.inject({
      method: 'GET',
      url: '/__test/throw?code=custom',
      headers: { authorization: 'Bearer test-token' },
    });
    expect(res.statusCode).toBe(502);
    const body = res.json() as {
      error: {
        code: string;
        user_message: string;
        technical_details: Record<string, string>;
        retry_after_seconds: number;
      };
    };
    expect(body.error.code).toBe('provider_error');
    expect(body.error.user_message).toBe('上游服务异常');
    expect(body.error.retry_after_seconds).toBe(3);
    expect(body.error.technical_details.provider).toBe('openrouter');
    expect(body.error.technical_details.api_key).toBe('***');
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('sk-live-abc123');
    await app.close();
  });

  it('未捕获异常的自由文本不把连接串密码 / API Key 返回客户端', async () => {
    const app = appWithThrowRoute();
    const res = await app.inject({
      method: 'GET',
      url: '/__test/throw-raw-secret',
      headers: { authorization: 'Bearer test-token' },
    });
    expect(res.statusCode).toBe(500);
    const body = res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).toBe('Internal Server Error');
    expect(res.body).not.toContain('SUPERSECRET');
    expect(res.body).not.toContain('sk-live-demo');
    await app.close();
  });

  it('请求体超限 → 413 payload_too_large', async () => {
    const app = buildApp({
      config: { ...fullConfig(), maxRequestBodyBytes: 100 },
      logger: false,
    });
    app.post('/__test/echo', async (req) => req.body);
    const res = await app.inject({
      method: 'POST',
      url: '/__test/echo',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer test-token',
      },
      payload: JSON.stringify({ data: 'x'.repeat(500) }),
    });
    expect(res.statusCode).toBe(413);
    const body = res.json() as { error: { code: string } };
    expect(body.error.code).toBe('payload_too_large');
    await app.close();
  });
});
