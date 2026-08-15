import type { FastifyInstance } from 'fastify';
import { SERVICE_NAME, SERVICE_VERSION, BUILD_ID } from '../../types/build.js';

/**
 * 4.0 最小健康路由占位。
 * 4.1 将替换为正式的 /healthz /readyz /meta（含 uptime、config 检查等）。
 */
export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/healthz', async () => {
    return { status: 'ok' };
  });

  app.get('/meta', async () => {
    return {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      build: BUILD_ID,
    };
  });
}
