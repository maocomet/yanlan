import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type AppConfig } from '../config/index.js';
import { registerHealthRoutes } from '../health/routes.js';
import { loggerOptions } from '../log/logger.js';
import { ulid } from '../types/ulid.js';
import { applyAuth } from './plugins/auth.js';
import { applyErrorHandler } from './plugins/error-handler.js';
import { applyRequestId } from './plugins/request-id.js';

export interface BuildAppOptions {
  /** 未提供时从 process.env 加载 */
  config?: AppConfig;
  /** logger=false 关闭 pino（测试静音）；默认按 config 开启 */
  logger?: boolean;
}

/**
 * 构建 Fastify 应用实例（不含启动监听）。
 * 4.1：配置加载、结构化日志（脱敏）、request_id 贯穿、统一错误信封、healthz/readyz/meta。
 */
export function buildApp(opts: BuildAppOptions = {}): FastifyInstance {
  const config = opts.config ?? loadConfig();
  const startedAt = new Date();

  const app = Fastify({
    logger: opts.logger === false ? false : loggerOptions(config),
    genReqId: () => ulid(),
    requestIdHeader: false,
    bodyLimit: config.maxRequestBodyBytes,
  });

  applyRequestId(app);
  applyErrorHandler(app);
  applyAuth(app, config);

  registerHealthRoutes(app, { config, startedAt });

  return app;
}
