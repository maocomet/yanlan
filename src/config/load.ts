import type { AppConfig, NodeEnv } from './types.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4000;
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1MB
/** 7.1：头像本地磁盘存储根目录（§12 ①，相对进程 cwd）。 */
export const DEFAULT_AVATAR_DATA_DIR = './data/avatars';

const NODE_ENVS: NodeEnv[] = ['development', 'test', 'production'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** 配置加载失败（启动时即抛，不静默兜底）。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function nonEmpty(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    throw new ConfigError(`PORT 非法：${raw}`);
  }
  return n;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new ConfigError(`布尔值非法：${raw}`);
}

function parseSize(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_REQUEST_BODY_BYTES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`MAX_REQUEST_BODY_BYTES 非法：${raw}`);
  }
  return n;
}

/**
 * 从环境变量加载并校验配置。
 * AUTH_TOKEN / SECRET_MASTER_KEY / DATABASE_URL 缺失时不阻止启动——
 * 由 /readyz 报告配置错误（503），便于测试与部署前的探测。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnvRaw = env.NODE_ENV ?? 'development';
  if (!(NODE_ENVS as string[]).includes(nodeEnvRaw)) {
    throw new ConfigError(`NODE_ENV 非法：${nodeEnvRaw}`);
  }
  const nodeEnv = nodeEnvRaw as NodeEnv;

  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`LOG_LEVEL 非法：${logLevel}`);
  }

  return {
    host: env.HOST ?? DEFAULT_HOST,
    port: parsePort(env.PORT),
    nodeEnv,
    logLevel,
    logRedact: parseBoolean(env.LOG_REDACT, true),
    maxRequestBodyBytes: parseSize(env.MAX_REQUEST_BODY_BYTES),
    authToken: nonEmpty(env.AUTH_TOKEN),
    authTokenPrevious: nonEmpty(env.AUTH_TOKEN_PREVIOUS),
    secretMasterKey: nonEmpty(env.SECRET_MASTER_KEY),
    databaseUrl: nonEmpty(env.DATABASE_URL),
    // 7.1：头像本地磁盘存储目录；缺省 `./data/avatars`（§16 确认 §12 ①）。
    avatarDataDir: nonEmpty(env.AVATAR_DATA_DIR) ?? DEFAULT_AVATAR_DATA_DIR,
  };
}
