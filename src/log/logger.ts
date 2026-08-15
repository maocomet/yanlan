import { pino, type LoggerOptions, type Logger as PinoLogger } from 'pino';
import type { AppConfig } from '../config/types.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../types/build.js';

/**
 * 默认脱敏路径：对 key/token/secret/password/authorization 等字段打码（第三关 §2.8）。
 * 同时覆盖 Fastify 自动记录的 req.headers.authorization。
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'res.headers',
  'secret',
  '*.secret',
  'token',
  '*.token',
  'password',
  '*.password',
  'apiKey',
  '*.apiKey',
  'api_key',
  '*.api_key',
  'authorization',
  '*.authorization',
  'masterKey',
  '*.masterKey',
];

/** 构造 Fastify / pino 共用日志选项（Pino 结构化 JSON + 默认脱敏）。 */
export function loggerOptions(config: Pick<AppConfig, 'logLevel' | 'logRedact'>): LoggerOptions {
  const opts: LoggerOptions = {
    level: config.logLevel,
    base: { service: SERVICE_NAME, version: SERVICE_VERSION },
  };
  if (config.logRedact) {
    opts.redact = { paths: REDACT_PATHS, censor: '***' };
  }
  return opts;
}

/** 独立创建 pino 实例（测试 / 非 Fastify 场景）。 */
export function createLogger(config: Pick<AppConfig, 'logLevel' | 'logRedact'>): PinoLogger {
  return pino(loggerOptions(config));
}
