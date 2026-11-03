import { AppError } from '../errors/AppError.js';
import {
  ProviderConnectionRepository,
  type ProviderConnectionRow,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import type { SecretStore } from './SecretStore.js';
import {
  normalizeProviderBaseUrl,
  ProviderEndpointPolicyError,
  type ProviderEndpointPolicy,
} from '../provider-endpoint-policy.js';
import {
  testProviderConnection,
  type ConnectionTestResult,
  type ConnectionTesterDeps,
} from './connection-tester.js';

/** provider_connection 支持的真实 Provider（schema CHECK：openrouter / glm / deepseek）。 */
export const PROVIDER_CONNECTION_PROVIDERS = ['openrouter', 'glm', 'deepseek', 'openai-compatible', 'elevenlabs', 'fish-audio'] as const;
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
  baseUrl?: string;
  status?: ProviderConnectionStatus;
  enabled?: boolean;
}

/** Safe management projection. Invalid historical endpoints are never copied into `row.baseUrl`. */
export interface ManagedProviderConnection {
  row: ProviderConnectionRow;
  endpointValid: boolean;
}

/**
 * secret_ref 前缀：`<provider>:sk_<connection_id>`（5.7 Review A）——
 * **secret_ref 唯一 + 不可变**：连接 id 即不可变 Secret version id（该行 ciphertext 写后不改）。
 * 满足第二关 §3.10 `<provider>:<key>` 约定；`sk_` 前缀保证 key 段以字母开头（isSecretRef 正则）。
 */
export const SECRET_VERSION_PREFIX = 'sk_';

/**
 * 生成 secret_ref：`<provider>:sk_<connection_id>`。
 * 每个 ProviderConnection 一个唯一 ref（同 provider 多 connection 不碰撞；换 Key = 新建连接 → 新 ref）。
 */
export function keyRefFor(provider: ProviderConnectionProvider, connectionId: string): string {
  return `${provider}:${SECRET_VERSION_PREFIX}${connectionId}`;
}

/** 解析 secret_ref → `{ provider, connectionId }`；格式不符返回 undefined。 */
export function parseKeyRef(ref: string): { provider: string; connectionId: string } | undefined {
  const idx = ref.indexOf(':');
  if (idx <= 0) return undefined;
  const provider = ref.slice(0, idx);
  const key = ref.slice(idx + 1);
  if (!key.startsWith(SECRET_VERSION_PREFIX)) return undefined;
  const connectionId = key.slice(SECRET_VERSION_PREFIX.length);
  if (connectionId === '') return undefined;
  return { provider, connectionId };
}

/**
 * 5.7 通用 `provider_connection` Secret persistence adapter（首次落地，首个实际使用者 openrouter）。
 *
 * Secret 边界（§0.2 硬约束 14：业务层只拿 secret_ref；真实 Provider 凭证必须经 SecretStore persistence adapter）：
 * - 创建：`SecretStore.encrypt(明文 apiKey)` → `provider_connection.api_key_ciphertext`（BYTEA）落库；
 *   `key_ref` = `<provider>:sk_<connection_id>`（**唯一 + 指向本行的不可变 Secret version**，脱敏日志 / runtime 解析用）；
 *   **api_key 明文只在请求体内瞬时存在，绝不落库 / 日志 / 返回 / 审计**；
 * - 读取：`api_key_ciphertext` → `SecretStore.decrypt` 供 runtime / 连接测试；
 * - **Secret version 不可变（5.7 Review A）**：`api_key_ciphertext` 创建后**禁止覆盖**——
 *   **换 Key = 新建 ProviderConnection（新 key_ref）并保留旧连接**（旧连接密文不动，旧 Generation snapshot 的
 *   key_ref 仍解析旧 Key）；不得原地覆盖 ciphertext 后声称 snapshot immutable。本服务**不提供 updateApiKey**；
 * - **enabled=0 = 凭证已撤销（5.7 Final Review 授权门禁）**：`enabled` 是**实时撤销门禁**（不入 snapshot，
 *   快照仍只冻结 key_ref）——`resolveApiKeyByRef` 对 enabled=0 的连接 fail-closed 返回 undefined，
 *   `resolveApiKeyByRefOrThrow` 抛明确 `provider_unconfigured`；旧连接撤销后，其 ciphertext / key_ref
 *   历史**仍保留**（软撤销，不物理删除），新连接 KEY_B 不受影响；
 * - **adapter 本身不区分 provider（通用）**：5.7 实际接入 provider=openrouter，5.9 GLM 复用同一 adapter
 *   （仅 provider 参数不同）；不扩展到 mcp / tavily / external（各自接真实凭证时再实现，不设漂浮 TODO）。
 */
export class ProviderConnectionSecretService {
  constructor(
    private readonly repo: ProviderConnectionRepository,
    private readonly secretStore: SecretStore,
    private readonly testerDeps: ConnectionTesterDeps = {},
  ) {}

  private endpointPolicy(): ProviderEndpointPolicy | undefined {
    return this.testerDeps.endpointPolicy;
  }

  private normalizeConnection(row: ProviderConnectionRow): ProviderConnectionRow {
    try {
      return { ...row, baseUrl: normalizeProviderBaseUrl(row.provider, row.baseUrl, this.endpointPolicy()) };
    } catch (err) {
      if (!(err instanceof ProviderEndpointPolicyError)) throw err;
      throw new AppError('provider_unconfigured', {
        message: 'provider endpoint policy rejected stored configuration',
        userMessage: 'Provider 连接地址不受支持，请重新创建官方连接',
      });
    }
  }

  private managementView(row: ProviderConnectionRow): ManagedProviderConnection {
    try {
      return { row: this.normalizeConnection(row), endpointValid: true };
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'provider_unconfigured') throw err;
      return { row: { ...row, baseUrl: null }, endpointValid: false };
    }
  }

  private normalizeBaseUrl(provider: string, baseUrl: string): string {
    try {
      return normalizeProviderBaseUrl(provider, baseUrl, this.endpointPolicy());
    } catch (err) {
      if (!(err instanceof ProviderEndpointPolicyError)) throw err;
      throw new AppError('validation_error', {
        message: 'base_url 必须是该 Provider 的官方地址',
        userMessage: 'v0.2 仅支持 Provider 官方地址',
      });
    }
  }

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
    let baseUrl: string;
    try {
      baseUrl = normalizeProviderBaseUrl(input.provider, input.baseUrl, this.endpointPolicy());
    } catch (err) {
      if (!(err instanceof ProviderEndpointPolicyError)) throw err;
      throw new AppError('validation_error', {
        message: 'base_url 必须是该 Provider 的官方地址',
        userMessage: 'v0.2 仅支持 Provider 官方地址',
      });
    }
    const ciphertext = await this.secretStore.encrypt(apiKey);
    const now = new Date();
    // connection id 即不可变 Secret version id：key_ref 唯一（同 provider 多连接不碰撞）。
    const connectionId = ulid();
    return this.repo.create({
      id: connectionId,
      provider: input.provider,
      name,
      baseUrl,
      apiKeyCiphertext: Buffer.from(ciphertext, 'utf8'),
      keyRef: keyRefFor(input.provider, connectionId),
      status: 'untested',
      enabled: input.enabled === false ? 0 : 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  async findById(id: string): Promise<ProviderConnectionRow | undefined> {
    const row = await this.repo.findById(id);
    return row === undefined ? undefined : this.normalizeConnection(row);
  }

  async listAll(): Promise<ProviderConnectionRow[]> {
    return (await this.repo.listAll()).map((row) => this.normalizeConnection(row));
  }

  async findForManagement(id: string): Promise<ManagedProviderConnection | undefined> {
    const row = await this.repo.findById(id);
    return row === undefined ? undefined : this.managementView(row);
  }

  async listForManagement(): Promise<ManagedProviderConnection[]> {
    return (await this.repo.listAll()).map((row) => this.managementView(row));
  }

  async listByProvider(provider: string): Promise<ProviderConnectionRow[]> {
    return (await this.repo.listByProvider(provider)).map((row) => this.normalizeConnection(row));
  }

  async update(id: string, patch: ProviderConnectionUpdateInput): Promise<ProviderConnectionRow | undefined> {
    return (await this.updateForManagement(id, patch))?.row;
  }

  /** Invalid historical rows may only be repaired to an official endpoint or disabled. */
  async updateForManagement(
    id: string,
    patch: ProviderConnectionUpdateInput,
  ): Promise<ManagedProviderConnection | undefined> {
    const existingRaw = await this.repo.findById(id);
    if (existingRaw === undefined) return undefined;
    const existing = this.managementView(existingRaw);
    const upd: Partial<{
      name: string;
      status: ProviderConnectionStatus;
      enabled: number;
      baseUrl: string;
    }> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      upd.name = name;
    }
    if (patch.baseUrl !== undefined) {
      upd.baseUrl = this.normalizeBaseUrl(existingRaw.provider, patch.baseUrl);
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
    const repaired = upd.baseUrl !== undefined;
    const disabling = patch.enabled === false;
    if (patch.enabled === true && !existing.endpointValid && !repaired) {
      throw new AppError('validation_error', {
        message: '非法 Provider endpoint 不得重新启用',
        userMessage: '请先修复为官方 Provider 地址再启用',
      });
    }
    if (!existing.endpointValid && !repaired && !disabling) {
      throw new AppError('validation_error', {
        message: '历史 Provider endpoint 非法；仅允许修复为官方地址或禁用连接',
        userMessage: '该 Provider 地址需要先修复或停用',
      });
    }
    const updated = await this.repo.update(id, upd);
    return updated === undefined ? undefined : this.managementView(updated);
  }

  /** 解密 api_key_ciphertext → 明文（仅供 runtime / 连接测试内部使用，不透出）。 */
  async getDecryptedApiKey(connection: ProviderConnectionRow): Promise<string> {
    const safe = this.normalizeConnection(connection);
    return this.secretStore.decrypt(safe.apiKeyCiphertext.toString('utf8'));
  }

  /**
   * 按 secret_ref 解析明文 Key（5.7 Review A + Final Review 撤销门禁）：
   * ref → 连接 id → 该行**不可变** ciphertext → decrypt。
   * - **旧 ref 永远解析旧 Key**（换 Key = 新建连接，旧连接密文不动）；
   *   历史 Generation / retry 用其 snapshot 中原 key_ref，不会自动跟随当前 ProviderConnection 的新 Key；
   * - **enabled=0 = 凭证已撤销（Final Review 授权门禁）**：ref 指向的连接已禁用 → fail-closed 返回
   *   undefined，不得用于真实 Runtime 出站；snapshot 只冻结 key_ref，enabled 是**实时**撤销门禁（不入 snapshot）；
   * - ref 格式不符 / 连接不存在 / **连接已禁用** → undefined（fail-closed，不抛明文相关错误）。
   * 需要"明确配置错误"的 runtime 执行路径用 {@link resolveApiKeyByRefOrThrow}。
   */
  async resolveApiKeyByRef(ref: string): Promise<string | undefined> {
    const conn = await this.findConnectionByRef(ref);
    if (conn === undefined) return undefined;
    if (conn.enabled === 0) return undefined;
    return this.getDecryptedApiKey(conn);
  }

  /**
   * runtime 执行解析（5.8 OpenRouter factory 使用）：ref → 连接不可变密文 → decrypt。
   * 失败（非法 ref / 连接不存在 / **enabled=0 凭证已撤销**）→ 抛 `provider_unconfigured`（**明确配置错误**，
   * fail-closed）。调用方拿到 key 才允许构造 outbound；本方法抛错即不会产生网络请求。
   */
  async resolveApiKeyByRefOrThrow(ref: string): Promise<string> {
    const conn = await this.findConnectionByRef(ref);
    if (conn === undefined) {
      throw new AppError('provider_unconfigured', {
        message: `无法解析 secret_ref（非法或连接不存在）：${ref}`,
      });
    }
    if (conn.enabled === 0) {
      throw new AppError('provider_unconfigured', {
        message: `provider_connection ${conn.id} 已禁用（凭证已撤销，fail-closed）`,
        userMessage: '该 Agent 的运行环境凭证已被撤销，请重新绑定有效 Provider 连接',
      });
    }
    return this.getDecryptedApiKey(conn);
  }

  /** 按 ref 解析连接行（共用：非法格式 / 连接不存在 → undefined）。 */
  private async findConnectionByRef(ref: string): Promise<ProviderConnectionRow | undefined> {
    const parsed = parseKeyRef(ref);
    if (parsed === undefined) return undefined;
    const row = await this.repo.findById(parsed.connectionId);
    return row === undefined ? undefined : this.normalizeConnection(row);
  }

  /**
   * 连接测试：调 Provider 轻量端点（只读、无生成成本）→ 更新 status（ok | error）。
   * 失败统一映射错误（不泄漏 Key）；解密失败也落到 status='error'，不让异常外泄。
   */
  async testConnection(
    id: string,
  ): Promise<{ connection: ProviderConnectionRow; result: ConnectionTestResult }> {
    const conn = await this.findById(id);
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
    // 5.9 Review B：indeterminate（GLM /models capability probe 未确认，非凭据判定）→ **不覆盖 DB 状态**，
    // 不得把有效凭据标成 error；真实 Key 有效性由最小成本 chat completion 门禁证明。
    const updated =
      result.indeterminate === true ? conn : ((await this.repo.update(id, { status: result.status })) ?? conn);
    return { connection: this.normalizeConnection(updated), result };
  }
}
