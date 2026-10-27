import { pino, type LoggerOptions, type Logger as PinoLogger } from 'pino';
import type { AppConfig } from '../config/types.js';
import { SERVICE_NAME, SERVICE_VERSION } from '../types/build.js';

/**
 * 默认脱敏路径：对 key/token/secret/password/authorization 等字段打码（第三关 §2.8）。
 * 同时覆盖 Fastify 自动记录的 req.headers.authorization。
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  // v0.2 Gate 6 §8.3：会话 cookie 是敏感凭证，日志不得出现明文（HttpOnly 只挡浏览器 JS，不挡日志）。
  'req.headers.cookie',
  'set-cookie',
  '*.set-cookie',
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
    serializers: {
      req: (req: { method?: string; url?: string; headers?: Record<string, unknown> }) => ({
        method: req.method, url: req.url?.split('?')[0],
        // OAuth callback codes/state and custom-header values never enter request logs.
      }),
    },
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
