import type { AppConfig, NodeEnv } from './types.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4000;
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1MB
/** 7.1：头像本地磁盘存储根目录（§12 ①，相对进程 cwd）。 */
export const DEFAULT_AVATAR_DATA_DIR = './data/avatars';
/** 8.0（8-2）rate limit 缺省阈值（§16 确认 §12 ①：全局 300/min、messages 60/min、generations+retry 10/min、上传 10/hour）。 */
export const DEFAULT_RATE_LIMIT_GLOBAL_PER_MIN = 300;
export const DEFAULT_RATE_LIMIT_MESSAGES_PER_MIN = 60;
export const DEFAULT_RATE_LIMIT_GENERATIONS_PER_MIN = 10;
export const DEFAULT_RATE_LIMIT_UPLOAD_PER_HOUR = 10;
/** Gate 0 D5 / 任务书 §2.1：模型列表缓存 TTL 缺省 6 小时（21600s），配置化不写死。 */
export const DEFAULT_MODEL_DISCOVERY_TTL_SECONDS = 21600;
/** Gate 0 D6 / 任务书 §4.2：附件目录与限额缺省值（配置化不写死）。 */
export const DEFAULT_ATTACHMENT_DIR = './data/attachments';
export const DEFAULT_ATTACHMENT_MAX_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB; below common ingress request ceilings
export const DEFAULT_ATTACHMENT_MAX_FILES_PER_REQUEST = 5;
export const DEFAULT_ATTACHMENT_MAX_IMAGE_PIXELS = 120 * 1000 * 1000; // 120 MP; modern high-resolution phone images
export const DEFAULT_ATTACHMENT_MAX_PDF_PAGES = 200;
export const DEFAULT_ATTACHMENT_MAX_AUDIO_SECONDS = 600; // 10 分钟
export const DEFAULT_ATTACHMENT_TOTAL_STORAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
/** Gate 6 §8.3：设备会话 TTL 缺省 30 天；refresh 滚动续期。 */
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Gate 6 §8.4：sync/changes 游标保留窗口缺省 7 天；早于窗口 → reset=true 全量重拉。 */
export const DEFAULT_SYNC_RETENTION_SECONDS = 7 * 24 * 60 * 60;
/** Gate 6 §8.3：登录/配对限流缺省每分钟 10 次（每来源 IP + 账号桶）。 */
export const DEFAULT_AUTH_RATE_LIMIT_PER_MINUTE = 10;
/** Kiro CLI ACP V3 P1 缺省运行参数（开关默认关闭，MemoryMax 参考活跃峰值 508.5 MiB PSS）。 */
export const DEFAULT_KIRO_CLI_BINARY_PATH = 'kiro-cli';
export const DEFAULT_KIRO_CLI_WORKSPACE_ROOT = './data/kiro-workspaces';
export const DEFAULT_KIRO_CLI_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_KIRO_CLI_MEMORY_MAX_MB = 1024;
export const DEFAULT_KIRO_CLI_TIMEOUT_MS = 180_000;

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

/** 非负整数解析（rate limit 阈值；0 表示立即拒绝该桶，测试可注入小阈值）。 */
function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`阈值非法：${raw}`);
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
    artifactPdfSocket:nonEmpty(env.YANLAN_ARTIFACT_PDF_SOCKET),
    readingEnabled:parseBoolean(env.YANLAN_READING_ENABLED,false),
    androidPushEnabled:parseBoolean(env.ANDROID_PUSH_ENABLED,false),
    firebaseProjectId:nonEmpty(env.FIREBASE_PROJECT_ID),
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
    memoryCheckReaderDatabaseUrl:nonEmpty(env.MEMORY_CHECK_READER_DATABASE_URL),
    memoryCheckWorkerDatabaseUrl:nonEmpty(env.MEMORY_CHECK_WORKER_DATABASE_URL),
    // 7.1：头像本地磁盘存储目录；缺省 `./data/avatars`（§16 确认 §12 ①）。
    avatarDataDir: nonEmpty(env.AVATAR_DATA_DIR) ?? DEFAULT_AVATAR_DATA_DIR,
    // 8.0（8-2）：rate limit 参数化。**缺省关闭**（不影响既有测试 / 部署探测；生产部署显式开启，
    // 见报告 §5 说明）。阈值缺省 = §16 确认 §12 ①。
    rateLimitEnabled: parseBoolean(env.RATE_LIMIT_ENABLED, false),
    rateLimitGlobalPerMin: parseNonNegativeInt(env.RATE_LIMIT_GLOBAL_PER_MIN, DEFAULT_RATE_LIMIT_GLOBAL_PER_MIN),
    rateLimitMessagesPerMin: parseNonNegativeInt(
      env.RATE_LIMIT_MESSAGES_PER_MIN,
      DEFAULT_RATE_LIMIT_MESSAGES_PER_MIN,
    ),
    rateLimitGenerationsPerMin: parseNonNegativeInt(
      env.RATE_LIMIT_GENERATIONS_PER_MIN,
      DEFAULT_RATE_LIMIT_GENERATIONS_PER_MIN,
    ),
    rateLimitUploadPerHour: parseNonNegativeInt(env.RATE_LIMIT_UPLOAD_PER_HOUR, DEFAULT_RATE_LIMIT_UPLOAD_PER_HOUR),
    // Gate 0 D5 / 任务书 §2.1：模型列表缓存 TTL（秒），缺省 6h。
    modelDiscoveryTtlSeconds: parseNonNegativeInt(
      env.MODEL_DISCOVERY_TTL_SECONDS,
      DEFAULT_MODEL_DISCOVERY_TTL_SECONDS,
    ),
    // Gate 1 §2.2：管理员显式使用未知自定义模型开关（缺省关——保存 runtime_config 时校验模型存在且可用）。
    allowCustomModels: parseBoolean(env.ALLOW_CUSTOM_MODELS, false),
    // Gate 0 D6 / 任务书 §4.2：附件目录与限额（全部配置化；超限 → 413）。
    attachmentDir: nonEmpty(env.YANLAN_ATTACHMENT_DIR) ?? DEFAULT_ATTACHMENT_DIR,
    attachmentMaxFileBytes: parseNonNegativeInt(env.ATTACHMENT_MAX_FILE_BYTES, DEFAULT_ATTACHMENT_MAX_FILE_BYTES),
    attachmentMaxFilesPerRequest: parseNonNegativeInt(
      env.ATTACHMENT_MAX_FILES_PER_REQUEST,
      DEFAULT_ATTACHMENT_MAX_FILES_PER_REQUEST,
    ),
    attachmentMaxImagePixels: parseNonNegativeInt(
      env.ATTACHMENT_MAX_IMAGE_PIXELS,
      DEFAULT_ATTACHMENT_MAX_IMAGE_PIXELS,
    ),
    attachmentMaxPdfPages: parseNonNegativeInt(env.ATTACHMENT_MAX_PDF_PAGES, DEFAULT_ATTACHMENT_MAX_PDF_PAGES),
    attachmentMaxAudioSeconds: parseNonNegativeInt(
      env.ATTACHMENT_MAX_AUDIO_SECONDS,
      DEFAULT_ATTACHMENT_MAX_AUDIO_SECONDS,
    ),
    attachmentTotalStorageBytes: parseNonNegativeInt(
      env.ATTACHMENT_TOTAL_STORAGE_BYTES,
      DEFAULT_ATTACHMENT_TOTAL_STORAGE_BYTES,
    ),
    // Gate 6 §8.3/§8.4：设备会话 TTL / cookie Secure / sync 游标保留 / 登录限流。
    sessionTtlSeconds: parseNonNegativeInt(env.SESSION_TTL_SECONDS, DEFAULT_SESSION_TTL_SECONDS),
    // production 默认 Secure=true；显式 COOKIE_SECURE 覆盖（本地 http 调试设 false）。
    cookieSecure: parseBoolean(env.COOKIE_SECURE, nodeEnv === 'production'),
    syncRetentionSeconds: parseNonNegativeInt(env.SYNC_RETENTION_SECONDS, DEFAULT_SYNC_RETENTION_SECONDS),
    authRateLimitPerMinute: parseNonNegativeInt(env.AUTH_RATE_LIMIT_PER_MINUTE, DEFAULT_AUTH_RATE_LIMIT_PER_MINUTE),
    // Gate 6 §8.3 P0-1：首次 setup 的独立 bootstrap 凭证（缺省 undefined → 仅 AUTH_TOKEN 可 bootstrap）。
    bootstrapSecret: nonEmpty(env.BOOTSTRAP_SECRET),
    toolRuntimeSocket: nonEmpty(env.YANLAN_TOOL_RUNTIME_SOCKET),
    toolRuntimeToken: nonEmpty(env.YANLAN_TOOL_RUNTIME_TOKEN),
    mcpOauthRedirectUri: nonEmpty(env.MCP_OAUTH_REDIRECT_URI),
    mcpOauthAllowedOrigins: (env.MCP_OAUTH_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== ''),
    memoryRecallMcpServerName: nonEmpty(env.MEMORY_RECALL_MCP_SERVER_NAME),
    memoryRecallMcpOrigin: nonEmpty(env.MEMORY_RECALL_MCP_ORIGIN),
    kiroCliEnabled: parseBoolean(env.KIRO_CLI_ENABLED, false),
    kiroCliToolsEnabled: parseBoolean(env.KIRO_CLI_TOOLS_ENABLED, false),
    kiroCliMemoryEnabled: parseBoolean(env.KIRO_CLI_MEMORY_ENABLED, false),
    kiroCliCompanionEnabled: parseBoolean(env.KIRO_CLI_COMPANION_ENABLED, false),
    kiroCliRotationEnabled: parseBoolean(env.KIRO_CLI_ROTATION_ENABLED, false),
    kiroCliBinaryPath: nonEmpty(env.KIRO_CLI_BINARY_PATH) ?? DEFAULT_KIRO_CLI_BINARY_PATH,
    kiroCliHomeDir: nonEmpty(env.KIRO_CLI_HOME_DIR),
    kiroCliDataDir: nonEmpty(env.KIRO_CLI_DATA_DIR),
    kiroCliWorkspaceRoot: nonEmpty(env.KIRO_CLI_WORKSPACE_ROOT) ?? DEFAULT_KIRO_CLI_WORKSPACE_ROOT,
    kiroCliIdleTimeoutMs: parseNonNegativeInt(env.KIRO_CLI_IDLE_TIMEOUT_MS, DEFAULT_KIRO_CLI_IDLE_TIMEOUT_MS),
    kiroCliMemoryMaxMb: parseNonNegativeInt(env.KIRO_CLI_MEMORY_MAX_MB, DEFAULT_KIRO_CLI_MEMORY_MAX_MB),
    kiroCliTimeoutMs: parseNonNegativeInt(env.KIRO_CLI_TIMEOUT_MS, DEFAULT_KIRO_CLI_TIMEOUT_MS),
    kiroCliAllowedModels: (env.KIRO_CLI_ALLOWED_MODELS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== ''),
  };
}
