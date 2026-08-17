import { AppError } from '../errors/AppError.js';
import {
  ProviderConnectionRepository,
  type ProviderConnectionRow,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import type { SecretStore } from './SecretStore.js';
import {
  testProviderConnection,
  type ConnectionTestResult,
  type ConnectionTesterDeps,
} from './connection-tester.js';

/** provider_connection 支持的真实 Provider（schema CHECK：openrouter / glm）。 */
export const PROVIDER_CONNECTION_PROVIDERS = ['openrouter', 'glm'] as const;
export type ProviderConnectionProvider = (typeof PROVIDER_CONNECTION_PROVIDERS)[number];

const PROVIDER_CONNECTION_STATUSES = ['untested', 'ok', 'error'] as const;
type ProviderConnectionStatus = (typeof PROVIDER_CONNECTION_STATUSES)[number];

/** 创建 provider 连接的服务层输入（api_key 仅写不返，不落库明文）。 */
export interface ProviderConnectionCreateInput {
  provider: ProviderConnectionProvider;
  name: string;
  baseUrl?: string;
  apiKey: string;
  enabled?: boolean;
}

/** 更新 provider 连接（管理操作：name / status / enabled，软下 enabled=0）。 */
export interface ProviderConnectionUpdateInput {
  name?: string;
  status?: ProviderConnectionStatus;
  enabled?: boolean;
}

/** secret_ref：`<provider>:key`（第二关 §3.10；脱敏日志 / runtime 解析用）。 */
export function keyRefFor(provider: ProviderConnectionProvider): string {
  return `${provider}:key`;
}

/**
 * 5.7 通用 `provider_connection` Secret persistence adapter（首次落地，首个实际使用者 openrouter）。
 *
 * Secret 边界（§0.2 硬约束 14：业务层只拿 secret_ref；真实 Provider 凭证必须经 SecretStore persistence adapter）：
 * - 创建：`SecretStore.encrypt(明文 apiKey)` → `provider_connection.api_key_ciphertext`（BYTEA）落库；
 *   `key_ref` 记 secret_ref（脱敏日志用）；**api_key 明文只在请求体内瞬时存在，绝不落库 / 日志 / 返回 / 审计**；
 * - 读取：`api_key_ciphertext` → `SecretStore.decrypt` 供 runtime / 连接测试；
 * - **adapter 本身不区分 provider（通用）**：5.7 实际接入 provider=openrouter，5.9 GLM 复用同一 adapter
 *   （仅 provider 参数不同）；不扩展到 mcp / tavily / external（各自接真实凭证时再实现，不设漂浮 TODO）。
 */
export class ProviderConnectionSecretService {
  constructor(
    private readonly repo: ProviderConnectionRepository,
    private readonly secretStore: SecretStore,
    private readonly testerDeps: ConnectionTesterDeps = {},
  ) {}

  /** 创建连接：加密落库（status='untested'，enabled 默认 1）；返回行（不含明文 Key）。 */
  async create(input: ProviderConnectionCreateInput): Promise<ProviderConnectionRow> {
    if (!PROVIDER_CONNECTION_PROVIDERS.includes(input.provider)) {
      throw new AppError('validation_error', { message: `unsupported provider: ${input.provider}` });
    }
    const apiKey = input.apiKey.trim();
    if (apiKey === '') {
      throw new AppError('validation_error', { message: 'api_key 不能为空' });
    }
    const name = input.name.trim();
    if (name === '') {
      throw new AppError('validation_error', { message: 'name 不能为空' });
    }
    const baseUrl = input.baseUrl?.trim() ?? '';
    if (baseUrl !== '') {
      try {
        const u = new URL(baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          throw new Error('protocol');
        }
      } catch {
        throw new AppError('validation_error', { message: 'base_url 非法（需 http(s) URL）' });
      }
    }
    const ciphertext = await this.secretStore.encrypt(apiKey);
    const now = new Date();
    return this.repo.create({
      id: ulid(),
      provider: input.provider,
      name,
      baseUrl: baseUrl === '' ? null : baseUrl,
      apiKeyCiphertext: Buffer.from(ciphertext, 'utf8'),
      keyRef: keyRefFor(input.provider),
      status: 'untested',
      enabled: input.enabled === false ? 0 : 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  async findById(id: string): Promise<ProviderConnectionRow | undefined> {
    return this.repo.findById(id);
  }

  async listAll(): Promise<ProviderConnectionRow[]> {
    return this.repo.listAll();
  }

  async listByProvider(provider: string): Promise<ProviderConnectionRow[]> {
    return this.repo.listByProvider(provider);
  }

  async update(id: string, patch: ProviderConnectionUpdateInput): Promise<ProviderConnectionRow | undefined> {
    const upd: Partial<{
      name: string;
      status: ProviderConnectionStatus;
      enabled: number;
    }> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      upd.name = name;
    }
    if (patch.status !== undefined) {
      if (!PROVIDER_CONNECTION_STATUSES.includes(patch.status)) {
        throw new AppError('validation_error', { message: `status 非法：${patch.status}` });
      }
      upd.status = patch.status;
    }
    if (patch.enabled !== undefined) {
      upd.enabled = patch.enabled ? 1 : 0;
    }
    return this.repo.update(id, upd);
  }

  /** 解密 api_key_ciphertext → 明文（仅供 runtime / 连接测试内部使用，不透出）。 */
  async getDecryptedApiKey(connection: ProviderConnectionRow): Promise<string> {
    return this.secretStore.decrypt(connection.apiKeyCiphertext.toString('utf8'));
  }

  /** 更换 Key：重新加密落库（旧 Generation 快照只存 key_ref，不存明文，天然不受影响）。 */
  async updateApiKey(id: string, apiKey: string): Promise<ProviderConnectionRow | undefined> {
    const key = apiKey.trim();
    if (key === '') throw new AppError('validation_error', { message: 'api_key 不能为空' });
    const ciphertext = await this.secretStore.encrypt(key);
    return this.repo.update(id, { apiKeyCiphertext: Buffer.from(ciphertext, 'utf8') });
  }

  /**
   * 连接测试：调 Provider 轻量端点（只读、无生成成本）→ 更新 status（ok | error）。
   * 失败统一映射错误（不泄漏 Key）；解密失败也落到 status='error'，不让异常外泄。
   */
  async testConnection(
    id: string,
  ): Promise<{ connection: ProviderConnectionRow; result: ConnectionTestResult }> {
    const conn = await this.repo.findById(id);
    if (conn === undefined) {
      throw new AppError('not_found', { message: `provider_connection not found: ${id}` });
    }
    let result: ConnectionTestResult;
    try {
      const apiKey = await this.getDecryptedApiKey(conn);
      result = await testProviderConnection(conn, apiKey, this.testerDeps);
    } catch {
      result = { status: 'error', detail: '存储的 api_key 解密失败' };
    }
    const updated = await this.repo.update(id, { status: result.status });
    return { connection: updated!, result };
  }
}
