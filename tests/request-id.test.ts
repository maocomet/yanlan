import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { ulid } from '../src/types/ulid.js';
import type { AppConfig } from '../src/config/types.js';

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

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

describe('4.1 request_id', () => {
  it('ulid() 生成 26 位 Crockford 编码', () => {
    const id = ulid();
    expect(id).toMatch(ULID_RE);
    expect(id).toHaveLength(26);
  });

  it('响应头 X-Request-Id 为 ULID，且每次请求不同', async () => {
    const app = buildApp({ config: config(), logger: false });
    const r1 = await app.inject({ method: 'GET', url: '/healthz' });
    const r2 = await app.inject({ method: 'GET', url: '/healthz' });
    const h1 = r1.headers['x-request-id'] as string;
    const h2 = r2.headers['x-request-id'] as string;
    expect(h1).toMatch(ULID_RE);
    expect(h1).not.toBe(h2);
    await app.close();
  });
});
