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

  it('/readyz 缺任一关键配置 → 503 + 仅缺项 status=error（其余 ok）', async () => {
    // 只缺 database_url（8.2 §5 ① 核对项：缺任一 → not_ready + 对应 status=error）
    const app = buildApp({
      config: config({
        authToken: 't',
        secretMasterKey: 'k',
        // databaseUrl 缺省 → 该项 error；auth_token / secret_master_key 仍 ok
      }),
      logger: false,
    });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    const body = res.json() as {
      status: string;
      checks: { config: Record<string, string>; db: string };
    };
    expect(body.status).toBe('not_ready');
    expect(body.checks.config.database_url).toBe('error');
    expect(body.checks.config.auth_token).toBe('ok');
    expect(body.checks.config.secret_master_key).toBe('ok');
    expect(body.checks.db).toBe('skipped');
    await app.close();
  });

  it('/readyz 响应不泄漏 Secret 值（checks 只报存在性 ok/error，不含配置值）', async () => {
    // 8-5 / 8.2 §5 ①：readyz 不泄漏 Secret 值——只查存在性不查值。
    // 用与测试名可区分的假值断言原始响应体不含它们（含 DATABASE_URL 口令）。
    const authToken = 'sk-really-secret-auth-token-8-2';
    const secretMasterKey = 'really-secret-master-key-8-2';
    const dbPassword = 'really-secret-db-password-8-2';
    const app = buildApp({
      config: config({
        authToken,
        secretMasterKey,
        databaseUrl: `postgres://chat_backend:${dbPassword}@127.0.0.1:5432/chat_backend`,
      }),
      logger: false,
      dbCheck: async () => true,
    });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(authToken);
    expect(res.body).not.toContain(secretMasterKey);
    expect(res.body).not.toContain(dbPassword);
    await app.close();
  });
});
