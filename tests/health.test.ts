import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../src/types/build.js';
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

describe('4.1 健康端点', () => {
  it('/healthz 只查进程存活，返回 200 + status/version/build/uptime_s', async () => {
    const app = buildApp({ config: config(), logger: false });
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; version: string; build: string; uptime_s: number };
    expect(body.status).toBe('ok');
    expect(body.version).toBe(SERVICE_VERSION);
    expect(typeof body.build).toBe('string');
    expect(typeof body.uptime_s).toBe('number');
    await app.close();
  });

  it('/meta 返回 service/version/build/node/started_at', async () => {
    const app = buildApp({ config: config(), logger: false });
    const res = await app.inject({ method: 'GET', url: '/meta' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      service: string;
      version: string;
      build: string;
      node: string;
      started_at: string;
    };
    expect(body.service).toBe(SERVICE_NAME);
    expect(body.version).toBe(SERVICE_VERSION);
    expect(body.node.startsWith('v')).toBe(true);
    expect(Number.isNaN(Date.parse(body.started_at))).toBe(false);
    await app.close();
  });

  it('/readyz 缺关键配置 → 503 + checks.config=error', async () => {
    const app = buildApp({ config: config(), logger: false });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    const body = res.json() as {
      status: string;
      checks: { config: Record<string, string>; db: string };
    };
    expect(body.status).toBe('not_ready');
    expect(body.checks.config.database_url).toBe('error');
    expect(body.checks.config.auth_token).toBe('error');
    expect(body.checks.config.secret_master_key).toBe('error');
    expect(body.checks.db).toBe('skipped');
    await app.close();
  });

  it('/readyz 配置齐全 + DB 可达 → 200 + checks.db=ok', async () => {
    const app = buildApp({
      config: config({
        authToken: 't',
        secretMasterKey: 'k',
        databaseUrl: 'postgres://chat_backend:secret@127.0.0.1:5432/chat_backend',
      }),
      logger: false,
      dbCheck: async () => true,
    });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      checks: { config: Record<string, string>; db: string };
    };
    expect(body.status).toBe('ok');
    expect(body.checks.config.database_url).toBe('ok');
    expect(body.checks.config.auth_token).toBe('ok');
    expect(body.checks.config.secret_master_key).toBe('ok');
    expect(body.checks.db).toBe('ok');
    await app.close();
  });

  it('/readyz DB 不可达 → 503 + checks.db=error（配置齐全）', async () => {
    const app = buildApp({
      config: config({
        authToken: 't',
        secretMasterKey: 'k',
        databaseUrl: 'postgres://chat_backend:secret@127.0.0.1:5432/chat_backend',
      }),
      logger: false,
      dbCheck: async () => false,
    });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    const body = res.json() as {
      status: string;
      checks: { config: Record<string, string>; db: string };
    };
    expect(body.status).toBe('not_ready');
    expect(body.checks.config.database_url).toBe('ok');
    expect(body.checks.config.auth_token).toBe('ok');
    expect(body.checks.config.secret_master_key).toBe('ok');
    expect(body.checks.db).toBe('error');
    await app.close();
  });
});
