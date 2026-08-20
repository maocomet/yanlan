export type NodeEnv = 'development' | 'test' | 'production';

/**
 * 应用配置（4.1）。
 * 密钥类字段仅保存"引用/占位"，真实读取经 SecretStore（4.3）；此处仅用于
 * 启动校验与 readyz 的配置存在性检查。
 */
export interface AppConfig {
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
  /**
   * AVATAR_DATA_DIR（7.1）：头像本地磁盘存储根目录（§12 ①默认 `./data/avatars`）。
   * 可选字段——`buildApp` 缺省用 `DEFAULT_AVATAR_DATA_DIR`，避免既有测试 testConfig 字面量改动。
   */
  avatarDataDir?: string;
}
