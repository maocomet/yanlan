export type NodeEnv = 'development' | 'test' | 'production';

/**
 * 应用配置（4.1）。
 * 密钥类字段仅保存"引用/占位"，真实读取经 SecretStore（4.3）；此处仅用于
 * 启动校验与 readyz 的配置存在性检查。
 */
export interface AppConfig {
  artifactPdfSocket?:string;
  readingEnabled?:boolean;
  androidPushEnabled?:boolean;
  firebaseProjectId?:string;
  readOnlyMode?:boolean;
  host: string;
  port: number;
  nodeEnv: NodeEnv;
  logLevel: string;
  logRedact: boolean;
  maxRequestBodyBytes: number;
  /** AUTH_TOKEN（单用户 Bearer 令牌，4.2 使用） */
  authToken?: string;
  /** AUTH_TOKEN_PREVIOUS（轮换过渡期旧令牌，可选） */
  authTokenPrevious?: string;
  /** SECRET_MASTER_KEY（SecretStore 主密钥，4.3 使用） */
  secretMasterKey?: string;
  /** DATABASE_URL（PostgreSQL，4.4 起接入） */
  databaseUrl?: string;
  memoryCheckReaderDatabaseUrl?:string;
  memoryCheckWorkerDatabaseUrl?:string;
  /**
   * AVATAR_DATA_DIR（7.1）：头像本地磁盘存储根目录（§12 ①默认 `./data/avatars`）。
   * 可选字段——`buildApp` 缺省用 `DEFAULT_AVATAR_DATA_DIR`，避免既有测试 testConfig 字面量改动。
   */
  avatarDataDir?: string;
  /**
   * 8.0（8-2）rate limit 参数化。**缺省关闭**（`rateLimitEnabled=false` 不影响既有测试）；
   * 阈值缺省 = §16 确认 §12 ①。可选字段——缺省由 `loadConfig` / `buildApp` 兜底，避免既有
   * testConfig 字面量改动。
   */
  rateLimitEnabled?: boolean;
  rateLimitGlobalPerMin?: number;
  rateLimitMessagesPerMin?: number;
  rateLimitGenerationsPerMin?: number;
  rateLimitUploadPerHour?: number;
  /**
   * MODEL_DISCOVERY_TTL_SECONDS（v0.2 Gate 1 §2.1）：模型列表缓存 TTL（秒），缺省 21600（6 小时）。
   * 模型列表默认读缓存；仅显式刷新或 `fetched_at + TTL < now` 时访问上游（任务书 §2.1 / Gate 0 D5）。
   */
  modelDiscoveryTtlSeconds?: number;
  /**
   * ALLOW_CUSTOM_MODELS（v0.2 Gate 1 §2.2）：管理员显式使用未知自定义模型的兼容开关。
   * 缺省 `false`——`PUT /agents/:id/runtime` 校验所选 model 在该 provider_connection 下存在且 available；
   * 打开后跳过该校验（自定义 base_url / 手工模型名场景）。**仅管理员显式开启**，缺省关闭。
   */
  allowCustomModels?: boolean;
  /**
   * YANLAN_ATTACHMENT_DIR（v0.2 Gate 3 §4.2）：附件磁盘存储根目录。
   * 开发缺省 `./data/attachments`；部署建议 `/var/lib/yanlan/attachments`（禁止写入
   * release/current 或静态站点目录）。可选字段——`buildApp` 缺省用 DEFAULT_ATTACHMENT_DIR。
   */
  attachmentDir?: string;
  /**
   * v0.2 Gate 3 §4.2 附件限额（Gate 0 D6，全部配置化）。缺省见 config/load.ts；
   * 超限 → 413 payload_too_large / attachment_too_large。
   */
  attachmentMaxFileBytes?: number;
  attachmentMaxFilesPerRequest?: number;
  attachmentMaxImagePixels?: number;
  attachmentMaxPdfPages?: number;
  attachmentMaxAudioSeconds?: number;
  attachmentTotalStorageBytes?: number;
  /**
   * v0.2 Gate 6 §8.3：设备会话 TTL（秒），缺省 30 天。refresh 滚动续期。
   */
  sessionTtlSeconds?: number;
  /**
   * v0.2 Gate 6 §8.3：会话 cookie 是否带 Secure 标志。
   * 缺省 production=true（HTTPS 部署），development/test 默认 false（本地 http 可调试）；
   * 可显式 `COOKIE_SECURE` 覆盖。
   */
  cookieSecure?: boolean;
  /**
   * v0.2 Gate 6 §8.4：sync/changes 游标保留窗口（秒）。`since` 早于该窗口 → reset=true 全量重拉。
   * 缺省 7 天。
   */
  syncRetentionSeconds?: number;
  /**
   * v0.2 Gate 6 §8.3：登录 / 配对限流（每分钟每来源 IP + 账号桶）。缺省 10。
   * 与全局 RATE_LIMIT_* 独立——认证失败不限流就会成为暴力破解通道。
   */
  authRateLimitPerMinute?: number;
  /**
   * v0.2 Gate 6 §8.3（Codex 复审 P0-1）：首次初始化（`POST /auth/setup`）的独立高熵一次性
   * bootstrap 凭证。**浏览器普通匿名请求不能抢先 setup**。优先复用 `AUTH_TOKEN`，也可单独配置
   * `BOOTSTRAP_SECRET`（高熵随机值）；两者任一匹配即放行。缺省 undefined（仅 AUTH_TOKEN 可 bootstrap）。
   */
  bootstrapSecret?: string;
  /** Gate 7 private Backend Tool Runtime. Both values are required together; never exposed as a public route. */
  toolRuntimeSocket?: string;
  toolRuntimeToken?: string;
  /** 固定 MCP OAuth callback；仅允许 HTTPS 或 loopback HTTP，客户端请求不得覆盖。 */
  mcpOauthRedirectUri?: string;
  /** 可选 OAuth origin 限制；非空时保留管理员允许列表，空数组使用公开 HTTPS + DNS 绑定校验自动发现。 */
  mcpOauthAllowedOrigins?: string[];
  /** 经真实 tools/list 验证的只读记忆 MCP；两者同时配置才启用 breath_search 专属过滤。 */
  memoryRecallMcpServerName?: string;
  memoryRecallMcpOrigin?: string;
  /** Kiro CLI ACP V3 P1 提供商开关与运行参数（默认关闭，进程池与 Claude Code 严格隔离）。 */
  kiroCliEnabled?: boolean;
  /** Kiro CLI ACP V3 P2A 受控工具桥开关（默认关闭，保护 P1 纯文本能力）。 */
  kiroCliToolsEnabled?: boolean;
  /** Kiro CLI ACP V3 P2B 记忆系统适配开关（默认关闭，保护 P1/P2A 默认关闭态行为）。 */
  kiroCliMemoryEnabled?: boolean;
  /** Kiro CLI ACP V3 P2C 上下文轮换与后台整理开关（默认关闭，保护 P1/P2A/P2B 默认关闭态行为）。 */
  kiroCliRotationEnabled?: boolean;
  kiroCliCompanionEnabled?: boolean;
  kiroCliBinaryPath?: string;
  kiroCliHomeDir?: string;
  kiroCliDataDir?: string;
  kiroCliWorkspaceRoot?: string;
  kiroCliIdleTimeoutMs?: number;
  kiroCliMemoryMaxMb?: number;
  kiroCliTimeoutMs?: number;
  kiroCliAllowedModels?: string[];
}
