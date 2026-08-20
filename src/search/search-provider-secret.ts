import { AppError } from '../errors/AppError.js';
import {
  SearchProviderConfigRepository,
  type SearchProviderConfigRow,
} from '../repository/index.js';
import {
  parseKeyRef,
  SECRET_VERSION_PREFIX,
  type SecretStore,
} from '../secret/index.js';
import { ulid } from '../types/ulid.js';

/** search_provider_config 支持的真实 SearchProvider（schema CHECK：tavily）。 */
export const SEARCH_PROVIDER_PROVIDERS = ['tavily'] as const;
export type SearchProviderProvider = (typeof SEARCH_PROVIDER_PROVIDERS)[number];

const SEARCH_PROVIDER_STATUSES = ['untested', 'ok', 'error'] as const;
type SearchProviderStatus = (typeof SEARCH_PROVIDER_STATUSES)[number];

/** 创建搜索配置的服务层输入（api_key 仅写不返，不落库明文）。 */
export interface SearchProviderConfigCreateInput {
  provider: SearchProviderProvider;
  name: string;
  apiKey: string;
  defaultMaxResults?: number;
  enabled?: boolean;
}

/** 更新搜索配置（管理操作：name / default_max_results / status / enabled，软下 enabled=0）。 */
export interface SearchProviderConfigUpdateInput {
  name?: string;
  defaultMaxResults?: number;
  status?: SearchProviderStatus;
  enabled?: boolean;
}

/** 连接测试结果（6.3 方案 A：**零真实搜索成本**——只验证 Secret 解密 / ref 格式 / enabled 门禁）。 */
export interface SearchConnectionTestResult {
  status: 'ok' | 'error';
  detail?: string;
}

/**
 * 6.3 `search_provider_config` Secret persistence adapter（严格镜像 5.7 provider_connection 模式）：
 * - 创建：`SecretStore.encrypt(明文 apiKey)` → `search_provider_config.api_key_ciphertext`（BYTEA）落库；
 *   `api_key_ref` = `tavily:sk_<config_id>`（**唯一 + 指向本行的不可变 Secret version**，脱敏日志 / 执行解析用）；
 *   **api_key 明文只在请求体内瞬时存在，绝不落库 / 日志 / 返回 / 审计**；
 * - 读取：`api_key_ciphertext` → `SecretStore.decrypt` 供 web_search 执行；
 * - **Secret version 不可变（5.7 Review A）**：`api_key_ciphertext` 创建后**禁止覆盖**——换 Key = 新建配置
 *   （新 key_ref）并保留旧配置；本服务**不提供 updateApiKey**；
 * - **enabled=0 = 凭证已撤销（5.7 Final Review 授权门禁）**：`resolveApiKeyByRef` 对 enabled=0 的配置
 *   fail-closed 返回 undefined，`resolveApiKeyByRefOrThrow` 抛 `provider_unconfigured`；历史保留（软撤销）；
 * - **连接测试 = 方案 A（人工确认 3）**：零真实搜索——仅验证 ① `api_key_ref` 格式可解析（tavily:sk_<id>）
 *   ② `SecretStore.decrypt` 往返成功 ③ enabled=1 门禁；真实有效性由"真实门禁"最小成本搜索证明。
 */
export class SearchProviderSecretService {
  constructor(
    private readonly repo: SearchProviderConfigRepository,
    private readonly secretStore: SecretStore,
  ) {}

  /** 创建搜索配置：加密落库（status='untested'，enabled 默认 1）；返回行（不含明文 Key）。 */
  async create(input: SearchProviderConfigCreateInput): Promise<SearchProviderConfigRow> {
    if (!SEARCH_PROVIDER_PROVIDERS.includes(input.provider)) {
      throw new AppError('validation_error', { message: `unsupported search provider: ${input.provider}` });
    }
    const apiKey = input.apiKey.trim();
    if (apiKey === '') {
      throw new AppError('validation_error', { message: 'api_key 不能为空' });
    }
    const name = input.name.trim();
    if (name === '') {
      throw new AppError('validation_error', { message: 'name 不能为空' });
    }
    const defaultMaxResults = input.defaultMaxResults ?? 5;
    if (!Number.isInteger(defaultMaxResults) || defaultMaxResults < 1 || defaultMaxResults > 20) {
      throw new AppError('validation_error', { message: 'default_max_results 需为 1..20 整数' });
    }
    const ciphertext = await this.secretStore.encrypt(apiKey);
    const now = new Date();
    const configId = ulid();
    // config id 即不可变 Secret version id：key_ref 唯一（tavily:sk_<id>）。
    return this.repo.create({
      id: configId,
      provider: input.provider,
      name,
      apiKeyRef: `${input.provider}:${SECRET_VERSION_PREFIX}${configId}`,
      apiKeyCiphertext: Buffer.from(ciphertext, 'utf8'),
      defaultMaxResults,
      status: 'untested',
      enabled: input.enabled === false ? 0 : 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  async findById(id: string): Promise<SearchProviderConfigRow | undefined> {
    return this.repo.findById(id);
  }

  async listByProvider(provider: string): Promise<SearchProviderConfigRow[]> {
    return this.repo.listByProvider(provider);
  }

  /** 启用中的配置（确定性 name 升序；v0.1 首个生效）。 */
  async listEnabled(): Promise<SearchProviderConfigRow[]> {
    return this.repo.listEnabled();
  }

  /** v0.1「首个 enabled 生效」（确定性：name 升序首个）；无 → undefined。 */
  async listEnabledFirst(): Promise<SearchProviderConfigRow | undefined> {
    const enabled = await this.repo.listEnabled();
    return enabled[0];
  }

  async update(id: string, patch: SearchProviderConfigUpdateInput): Promise<SearchProviderConfigRow | undefined> {
    const upd: Partial<{
      name: string;
      defaultMaxResults: number;
      status: SearchProviderStatus;
      enabled: number;
    }> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      upd.name = name;
    }
    if (patch.defaultMaxResults !== undefined) {
      const v = patch.defaultMaxResults;
      if (!Number.isInteger(v) || v < 1 || v > 20) {
        throw new AppError('validation_error', { message: 'default_max_results 需为 1..20 整数' });
      }
      upd.defaultMaxResults = v;
    }
    if (patch.status !== undefined) {
      if (!SEARCH_PROVIDER_STATUSES.includes(patch.status)) {
        throw new AppError('validation_error', { message: `status 非法：${patch.status}` });
      }
      upd.status = patch.status;
    }
    if (patch.enabled !== undefined) {
      upd.enabled = patch.enabled ? 1 : 0;
    }
    return this.repo.update(id, upd);
  }

  /** 解密 api_key_ciphertext → 明文（仅供 web_search 执行内部使用，不透出）。 */
  async getDecryptedApiKey(config: SearchProviderConfigRow): Promise<string> {
    return this.secretStore.decrypt(config.apiKeyCiphertext.toString('utf8'));
  }

  /**
   * 按 secret_ref 解析明文 Key（镜像 5.7 Review A + Final Review 撤销门禁）：
   * - 旧 ref 永远解析旧 Key（换 Key = 新建配置，旧配置密文不动）；
   * - enabled=0 → fail-closed undefined；
   * - ref 格式不符 / 配置不存在 / 已禁用 → undefined。
   */
  async resolveApiKeyByRef(ref: string): Promise<string | undefined> {
    const config = await this.findConfigByRef(ref);
    if (config === undefined) return undefined;
    if (config.enabled === 0) return undefined;
    return this.getDecryptedApiKey(config);
  }

  /** web_search 执行解析：ref → 不可变密文 → decrypt；失败（非法 / 不存在 / 已撤销）→ 抛 provider_unconfigured。 */
  async resolveApiKeyByRefOrThrow(ref: string): Promise<string> {
    const config = await this.findConfigByRef(ref);
    if (config === undefined) {
      throw new AppError('provider_unconfigured', {
        message: `无法解析 search provider secret_ref（非法或配置不存在）：${ref}`,
      });
    }
    if (config.enabled === 0) {
      throw new AppError('provider_unconfigured', {
        message: `search_provider_config ${config.id} 已禁用（凭证已撤销，fail-closed）`,
        userMessage: '搜索服务凭证已被撤销，请重新配置',
      });
    }
    return this.getDecryptedApiKey(config);
  }

  /** 按 ref 解析配置行（共用：非法格式 / 配置不存在 → undefined）。 */
  private async findConfigByRef(ref: string): Promise<SearchProviderConfigRow | undefined> {
    const parsed = parseKeyRef(ref);
    if (parsed === undefined) return undefined;
    return this.repo.findById(parsed.connectionId);
  }

  /**
   * 连接测试（方案 A，人工确认 3：**零真实搜索成本**）——只验证：
   * ① `api_key_ref` 格式可解析（tavily:sk_<id>，指向本行）；
   * ② `SecretStore.decrypt` 往返成功（密文可解，不泄漏 Key）；
   * ③ `enabled=1` 门禁（已撤销配置 fail-closed）。
   * 任一失败 → status='error' + detail（不含 Secret）；全部通过 → status='ok' 并落库。
   */
  async testConnection(id: string): Promise<{ config: SearchProviderConfigRow; result: SearchConnectionTestResult }> {
    const config = await this.repo.findById(id);
    if (config === undefined) {
      throw new AppError('not_found', { message: `search_provider_config not found: ${id}` });
    }
    let result: SearchConnectionTestResult;
    const parsed = parseKeyRef(config.apiKeyRef);
    if (parsed === undefined || parsed.connectionId !== config.id || parsed.provider !== config.provider) {
      result = { status: 'error', detail: 'api_key_ref 格式与配置不一致' };
    } else if (config.enabled === 0) {
      result = { status: 'error', detail: '配置已禁用（凭证已撤销）' };
    } else {
      try {
        await this.getDecryptedApiKey(config);
        result = { status: 'ok' };
      } catch {
        result = { status: 'error', detail: '存储的 api_key 解密失败' };
      }
    }
    const updated = ((await this.repo.update(id, { status: result.status })) ?? config);
    return { config: updated, result };
  }
}
