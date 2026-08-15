import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config/types.js';
import { SERVICE_NAME, SERVICE_VERSION, BUILD_ID } from '../types/build.js';

export interface HealthDeps {
  config: AppConfig;
  startedAt: Date;
}

interface ConfigCheckItem {
  key: string;
  status: 'ok' | 'error';
}

function buildConfigChecks(config: AppConfig): ConfigCheckItem[] {
  return [
    { key: 'database_url', status: config.databaseUrl !== undefined ? 'ok' : 'error' },
    { key: 'auth_token', status: config.authToken !== undefined ? 'ok' : 'error' },
    { key: 'secret_master_key', status: config.secretMasterKey !== undefined ? 'ok' : 'error' },
  ];
}

/**
 * 健康端点（第三关 §3）：
 * - /healthz 只查进程存活（不查库）；
 * - /readyz 查关键配置存在（DB/AUTH_TOKEN/SECRET_MASTER_KEY）；DB 连通检查延后到 4.4；
 * - /meta 返回 service/version/build/node/started_at（ISO 8601）。
 */
export async function registerHealthRoutes(app: FastifyInstance, deps: HealthDeps): Promise<void> {
  app.get('/healthz', async () => ({
    status: 'ok',
    version: SERVICE_VERSION,
    build: BUILD_ID,
    uptime_s: Math.round((Date.now() - deps.startedAt.getTime()) / 1000),
  }));

  app.get('/meta', async () => ({
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    build: BUILD_ID,
    node: process.version,
    started_at: deps.startedAt.toISOString(),
  }));

  app.get('/readyz', async (_req, reply) => {
    const configChecks = buildConfigChecks(deps.config);
    const ready = configChecks.every((c) => c.status === 'ok');
    reply.code(ready ? 200 : 503);
    return {
      status: ready ? 'ok' : 'not_ready',
      checks: {
        config: Object.fromEntries(configChecks.map((c) => [c.key, c.status])),
        db: 'skipped',
      },
    };
  });
}
