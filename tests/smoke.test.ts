import { describe, it, expect, afterEach } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../src/types/build.js';

const apps: ReturnType<typeof buildApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.map((a) => a.close()));
  apps.length = 0;
});

function makeApp() {
  const app = buildApp({ logger: false });
  apps.push(app);
  return app;
}

describe('4.0 冒烟测试', () => {
  it('GET /healthz 返回 200', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; version: string; build: string; uptime_s: number };
    expect(body.status).toBe('ok');
    expect(body.version).toBe(SERVICE_VERSION);
    expect(typeof body.build).toBe('string');
    expect(typeof body.uptime_s).toBe('number');
  });

  it('GET /meta 返回 service / version / build', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/meta' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { service: string; version: string; build: string };
    expect(body.service).toBe(SERVICE_NAME);
    expect(body.version).toBe(SERVICE_VERSION);
    expect(typeof body.build).toBe('string');
  });
});
