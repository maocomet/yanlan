import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type AppConfig } from '../config/index.js';
import { checkDatabase, createDbPool } from '../db/client.js';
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
  /** 覆盖 readyz DB 检查（测试注入 mock；默认用真实 pg pool `SELECT 1`） */
  dbCheck?: () => Promise<boolean>;
}

/**
 * 构建 Fastify 应用实例（不含启动监听）。
 * 4.1：配置加载、结构化日志（脱敏）、request_id 贯穿、统一错误信封、healthz/readyz/meta。
 * 4.4：DATABASE_URL 存在时创建最小 pg 连接池供 readyz `SELECT 1` 使用。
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

  const dbPool = createDbPool(config.databaseUrl);
  const checkDb = opts.dbCheck ?? (dbPool !== null ? () => checkDatabase(dbPool) : undefined);

  applyRequestId(app);
  applyErrorHandler(app);
  applyAuth(app, config);

  registerHealthRoutes(app, { config, startedAt, checkDb });

  if (dbPool !== null) {
    app.addHook('onClose', async () => {
      await dbPool.end();
    });
  }

  return app;
}
