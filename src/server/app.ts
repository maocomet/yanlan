import Fastify, { type FastifyInstance } from 'fastify';
import { registerHealthRoutes } from './routes/health.js';

export interface BuildAppOptions {
  logger?: boolean;
}

/**
 * 构建 Fastify 应用实例（不含启动监听）。
 * 4.0：仅注册最小健康路由；4.1 起在此挂载插件与其余路由。
 */
export function buildApp(opts: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
  });

  registerHealthRoutes(app);

  return app;
}
