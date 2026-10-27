import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import { registerAuthStatusRoute } from '../src/routes/auth.js';
import { buildApp } from '../src/server/app.js';
import { applyAuth } from '../src/server/plugins/auth.js';
import { applyCacheControl } from '../src/server/plugins/cache-control.js';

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

const tempRoots: string[] = [];
async function uiFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'yanlan-app-ui-'));
  tempRoots.push(root);
  await Promise.all([
    mkdir(join(root, 'vendor'), { recursive: true }),
    mkdir(join(root, 'icons'), { recursive: true }),
    mkdir(join(root, 'spark-demo', 'dist-pet'), { recursive: true }),
    mkdir(join(root, 'tests'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(root, 'v6.html'), '<!doctype html><title>檐岚</title>'),
    writeFile(join(root, 'richtext.js'), 'window.rich = true;'),
    writeFile(join(root, 'gate75.js'), 'window.gate75 = true;'),
    writeFile(join(root, 'sw.js'), 'self.addEventListener("fetch", () => {});'),
    writeFile(join(root, 'manifest.webmanifest'), '{"name":"檐岚"}'),
    writeFile(join(root, 'vendor', 'theme.css'), ':root{color-scheme:light}'),
    writeFile(join(root, 'icons', 'app.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    writeFile(join(root, 'icons', 'active.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    writeFile(join(root, 'spark-demo', 'dist-pet', 'spark-pet.js'), 'window.spark = true;'),
    writeFile(join(root, 'tests', 'package.json'), '{"private":true}'),
    writeFile(join(root, 'private.md'), 'must not be public'),
  ]);
  return root;
}

async function rawHttpStatus(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, method: 'GET', path }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode ?? 0));
    });
    request.once('error', reject);
    request.end();
  });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Gate 6 frontend prerequisites: auth status', () => {
  async function statusApp(hasAccount: boolean) {
    const app = Fastify({ logger: false });
    applyCacheControl(app);
    applyAuth(app, config({ authToken: 'server-only-token' }));
    registerAuthStatusRoute(app, { hasAccount: async () => hasAccount });
    await app.ready();
    return app;
  }

  it('无凭证公开访问：未初始化仅返回 setup_required=true 且 no-store', async () => {
    const app = await statusApp(false);
    const response = await app.inject({ method: 'GET', url: '/api/v1/auth/status' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ setup_required: true });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body).not.toContain('username');
    expect(response.body).not.toContain('bootstrap');
    await app.close();
  });

  it('初始化后仍可无凭证访问且只返回 setup_required=false', async () => {
    const app = await statusApp(true);
    const response = await app.inject({ method: 'GET', url: '/api/v1/auth/status' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ setup_required: false });
    expect(Object.keys(response.json() as object)).toEqual(['setup_required']);
    await app.close();
  });
});

describe('Gate 6 frontend prerequisites: Fastify /app/', () => {
  it('公开托管首页和必要资源，设置精确 MIME/cache/SW scope', async () => {
    const root = await uiFixture();
    const app = buildApp({ config: config({ authToken: 'protected-token' }), logger: false, appUiRoot: root });

    const redirect = await app.inject({ method: 'GET', url: '/app' });
    expect(redirect.statusCode).toBe(308);
    expect(redirect.headers.location).toBe('/app/');

    const home = await app.inject({ method: 'GET', url: '/app/' });
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toContain('text/html');
    expect(home.headers['cache-control']).toBe('no-store');
    expect(home.headers['x-content-type-options']).toBe('nosniff');

    const cases = [
      ['/app/richtext.js', 'text/javascript', 'public, max-age=0, must-revalidate'],
      ['/app/gate75.js', 'text/javascript', 'public, max-age=0, must-revalidate'],
      ['/app/vendor/theme.css', 'text/css', 'public, max-age=0, must-revalidate'],
      ['/app/manifest.webmanifest', 'application/manifest+json', 'no-store'],
      ['/app/icons/app.png', 'image/png', 'public, max-age=0, must-revalidate'],
      ['/app/spark-demo/dist-pet/spark-pet.js', 'text/javascript', 'public, max-age=0, must-revalidate'],
    ] as const;
    for (const [url, mime, cache] of cases) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(200);
      expect(response.headers['content-type'], url).toContain(mime);
      expect(response.headers['cache-control'], url).toBe(cache);
      expect(response.headers['x-content-type-options'], url).toBe('nosniff');
    }
    const sw = await app.inject({ method: 'GET', url: '/app/sw.js' });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers['cache-control']).toBe('no-cache');
    expect(sw.headers['service-worker-allowed']).toBe('/app/');
    await app.close();
  });

  it('拒绝未知资源、目录、危险扩展、测试文件和路径穿越；不提供旧 /app/session', async () => {
    const root = await uiFixture();
    const app = buildApp({ config: config({ authToken: 'protected-token' }), logger: false, appUiRoot: root });
    const blocked = [
      '/app/session',
      '/app/missing.js',
      '/app/vendor/',
      '/app/private.md',
      '/app/tests/package.json',
      '/app/%2e%2e/package.json',
      '/app/vendor/%252e%252e/v6.html',
      '/app/vendor%5ctheme.css',
    ];
    for (const url of blocked) {
      const response = await app.inject({ method: 'GET', url });
      // URL parser may normalize `%2e%2e` outside `/app/` before routing; it then
      // reaches the protected boundary and returns 401. In every case it must not
      // be served as an app asset.
      expect(response.statusCode, `${url} must be rejected`).not.toBe(200);
      if (response.statusCode === 404) expect(response.headers['x-content-type-options'], url).toBe('nosniff');
    }

    // light-my-request normalizes dot segments before Fastify sees the raw URL;
    // exercise the real Node HTTP path for the encoded traversal contract.
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('test server address unavailable');
    expect(await rawHttpStatus(address.port, '/app/vendor/%2e%2e/v6.html')).not.toBe(200);
    await app.close();
  });

  it('拒绝同源公开目录中的 SVG 主动内容', async () => {
    const root = await uiFixture();
    const app = buildApp({ config: config({ authToken: 'protected-token' }), logger: false, appUiRoot: root });
    const response = await app.inject({ method: 'GET', url: '/app/icons/active.svg' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body).not.toContain('<svg');
    await app.close();
  });

  it('/app/ 保持公开，但 /api/ 数据边界仍要求认证', async () => {
    const root = await uiFixture();
    const app = buildApp({ config: config({ authToken: 'protected-token' }), logger: false, appUiRoot: root });
    app.get('/api/v1/private-fixture', async () => ({ secret: false }));
    const appResponse = await app.inject({ method: 'GET', url: '/app/' });
    const apiResponse = await app.inject({ method: 'GET', url: '/api/v1/private-fixture' });
    expect(appResponse.statusCode).toBe(200);
    expect(apiResponse.statusCode).toBe(401);
    expect((apiResponse.json() as { error: { code: string } }).error.code).toBe('authentication_error');
    await app.close();
  });
});
