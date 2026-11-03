import { AppError } from '../errors/AppError.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import {
  ExternalRuntimeConfigRepository,
  type ExternalRuntimeConfigRow,
} from '../repository/index.js';
import { parseKeyRef, SECRET_VERSION_PREFIX, type SecretStore } from '../secret/index.js';
import { ulid } from '../types/ulid.js';

/**
 * external_runtime_config Secret persistence 前缀：`external:sk_<config_id>`（7.3）。
 * **secret_ref 唯一 + 不可变**：config id 即不可变 Secret version id（该行 ciphertext 写后不改）。
 */
export const EXTERNAL_RUNTIME_REF_PREFIX = 'external';

const EXTERNAL_RUNTIME_NAME_UQ = 'external_runtime_config_name_uq';

const EXTERNAL_RUNTIME_STATUSES = ['unknown', 'ok', 'error'] as const;
type ExternalRuntimeStatus = (typeof EXTERNAL_RUNTIME_STATUSES)[number];

/** 创建外部 Runtime 配置的服务层输入（auth_token 仅写不返，不落库明文）。 */
export interface ExternalRuntimeConfigCreateInput {
  name: string;
  baseUrl: string;
  authToken: string;
  /** 预留能力描述（jsonb 透传）。 */
  capabilities?: Record<string, unknown>;
  enabled?: boolean;
}

/** 更新外部 Runtime 配置（管理操作；**不含 auth_token**——Secret version 不可变，换 token=新建配置）。 */
export interface ExternalRuntimeConfigUpdateInput {
  name?: string;
  baseUrl?: string;
  capabilities?: Record<string, unknown>;
  status?: ExternalRuntimeStatus;
  enabled?: boolean;
}

/** 连接测试结果（7.3 方案 A：**零网络**——只验证 ref 格式 / decrypt 往返 / enabled 门禁）。 */
export interface ExternalConnectionTestResult {
  status: 'ok' | 'error';
  detail?: string;
}

function isHttpUrl(value: string): boolean {
  if (value.startsWith('http+unix://')) {
    const encoded = value.slice('http+unix://'.length);
    if (encoded === '' || encoded.includes('/') || encoded.includes('?') || encoded.includes('#')) return false;
    try {
      const decoded = decodeURIComponent(encoded);
      return decoded.startsWith('/') && !decoded.includes('\u0000');
    } catch {
      return false;
    }
  }
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 7.3 `external_runtime_config` Secret persistence adapter（严格镜像 5.7/6.3/6.4 模式）：
 * - 创建：`SecretStore.encrypt(明文 authToken)` → `external_runtime_config.auth_token_ciphertext`（BYTEA）
 *   落库；`auth_token_ref = external:sk_<config_id>`（**唯一 + 指向本行的不可变 Secret version**，脱敏日志 /
 *   执行解析用）；**auth_token 明文只在请求体内瞬时存在，绝不落库 / 日志 / 返回 / 审计**；
 * - 读取：`auth_token_ciphertext` → `SecretStore.decrypt` 供 runtime / 连接测试；
 * - **Secret version 不可变（5.7 Review A）**：`auth_token_ciphertext` 创建后**禁止覆盖**——
 *   换 token = 新建配置（新 auth_token_ref）并保留旧配置；本服务**不提供 updateAuthToken**；
 * - **enabled=0 = 凭证已撤销（5.7 Final Review 授权门禁）**：`resolveAuthTokenByRef` 对 enabled=0
 *   fail-closed 返回 undefined，`resolveAuthTokenByRefOrThrow` 抛明确 `provider_unconfigured`；
 * - **连接测试 = 方案 A（7.3，零网络）**：仅验证 ① `auth_token_ref` 格式可解析（external:sk_<id>，
 *   指向本行）② `SecretStore.decrypt` 往返成功 ③ `enabled=1` 门禁；真实连通性由 status 端点 /
 *   未来真实接入验证。
 */
export class ExternalRuntimeSecretService {
  constructor(
    private readonly repo: ExternalRuntimeConfigRepository,
    private readonly secretStore: SecretStore,
  ) {}

  /** 创建外部 Runtime 配置：加密落库（status='unknown'，enabled 默认 1）；返回行（不含明文 token）。 */
  async create(input: ExternalRuntimeConfigCreateInput): Promise<ExternalRuntimeConfigRow> {
    const name = input.name.trim();
    if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
    const baseUrl = input.baseUrl.trim();
    if (!isHttpUrl(baseUrl)) {
      throw new AppError('validation_error', { message: 'base_url 非法（需 http(s) 或严格 http+unix URL）' });
    }
    const authToken = input.authToken.trim();
    if (authToken === '') {
      throw new AppError('validation_error', { message: 'auth_token 不能为空' });
    }
    // name 唯一预检 + DB unique 兜底（409 conflict，镜像 6.4 mcp_server）
    if ((await this.repo.countByName(name)) > 0) {
      throw new AppError('conflict', { message: `external runtime name 已存在: ${name}` });
    }
    const ciphertext = await this.secretStore.encrypt(authToken);
    const now = new Date();
    const configId = ulid();
    // config id 即不可变 Secret version id：auth_token_ref 唯一（external:sk_<id>）。
    try {
      return await this.repo.create({
        id: configId,
        name,
        baseUrl,
        authTokenRef: `${EXTERNAL_RUNTIME_REF_PREFIX}:${SECRET_VERSION_PREFIX}${configId}`,
        authTokenCiphertext: Buffer.from(ciphertext, 'utf8'),
        capabilities: input.capabilities ?? {},
        status: 'unknown',
        enabled: input.enabled === false ? 0 : 1,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      if (isPgUniqueViolation(err, EXTERNAL_RUNTIME_NAME_UQ)) {
        throw new AppError('conflict', { message: `external runtime name 已存在: ${name}` });
      }
      throw err;
    }
  }

  async findById(id: string): Promise<ExternalRuntimeConfigRow | undefined> {
    return this.repo.findById(id);
  }

  async listAll(): Promise<ExternalRuntimeConfigRow[]> {
    return this.repo.listAll();
  }

  async update(id: string, patch: ExternalRuntimeConfigUpdateInput): Promise<ExternalRuntimeConfigRow | undefined> {
    const upd: Partial<{
      name: string;
      baseUrl: string;
      capabilities: Record<string, unknown>;
      status: ExternalRuntimeStatus;
      enabled: number;
    }> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      upd.name = name;
    }
    if (patch.baseUrl !== undefined) {
      const baseUrl = patch.baseUrl.trim();
      if (!isHttpUrl(baseUrl)) {
        throw new AppError('validation_error', { message: 'base_url 非法（需 http(s) 或严格 http+unix URL）' });
      }
      upd.baseUrl = baseUrl;
    }
    if (patch.capabilities !== undefined) {
      if (typeof patch.capabilities !== 'object' || patch.capabilities === null || Array.isArray(patch.capabilities)) {
        throw new AppError('validation_error', { message: 'capabilities 必须是对象' });
      }
      upd.capabilities = patch.capabilities;
    }
    if (patch.status !== undefined) {
      if (!EXTERNAL_RUNTIME_STATUSES.includes(patch.status)) {
        throw new AppError('validation_error', { message: `status 非法：${patch.status}` });
      }
      upd.status = patch.status;
    }
    if (patch.enabled !== undefined) {
      upd.enabled = patch.enabled ? 1 : 0;
    }
    return this.repo.update(id, upd);
  }

  /** 解密 auth_token_ciphertext → 明文（仅供 runtime / 连接测试内部使用，不透出）。 */
  async getDecryptedAuthToken(config: ExternalRuntimeConfigRow): Promise<string> {
    return this.secretStore.decrypt(config.authTokenCiphertext!.toString('utf8'));
  }

  /**
   * 按 secret_ref 解析明文 token（镜像 5.7 Review A + Final Review 撤销门禁）：
   * ref → 配置行 → 该行**不可变** ciphertext → decrypt。
   * - **旧 ref 永远解析旧 token**（换 token = 新建配置，旧配置密文不动）；
   * - **enabled=0 = 凭证已撤销** → fail-closed 返回 undefined；
   * - ref 格式不符 / 配置不存在 / **配置已禁用** → undefined（fail-closed，不抛明文相关错误）。
   */
  async resolveAuthTokenByRef(ref: string): Promise<string | undefined> {
    const config = await this.findConfigByRef(ref);
    if (config === undefined) return undefined;
    if (config.enabled === 0) return undefined;
    return this.getDecryptedAuthToken(config);
  }

  /**
   * runtime 执行解析：ref → 配置不可变密文 → decrypt。
   * 失败（非法 ref / 配置不存在 / **enabled=0 凭证已撤销**）→ 抛 `provider_unconfigured`
   * （**明确配置错误**，fail-closed）。调用方拿到 token 才允许构造 outbound；本方法抛错即无网络请求。
   */
  async resolveAuthTokenByRefOrThrow(ref: string): Promise<string> {
    const config = await this.findConfigByRef(ref);
    if (config === undefined) {
      throw new AppError('provider_unconfigured', {
        message: `无法解析 external auth_token_ref（非法或配置不存在）：${ref}`,
      });
    }
    if (config.enabled === 0) {
      throw new AppError('provider_unconfigured', {
        message: `external_runtime_config ${config.id} 已禁用（凭证已撤销，fail-closed）`,
        userMessage: '该外部运行环境凭证已被撤销，请重新启用或更换配置',
      });
    }
    return this.getDecryptedAuthToken(config);
  }

  /** 按 ref 解析配置行（共用：非法格式 / 配置不存在 → undefined）。 */
  private async findConfigByRef(ref: string): Promise<ExternalRuntimeConfigRow | undefined> {
    const parsed = parseKeyRef(ref);
    if (parsed === undefined || parsed.provider !== EXTERNAL_RUNTIME_REF_PREFIX) return undefined;
    return this.repo.findById(parsed.connectionId);
  }

  /**
   * 连接测试（方案 A：**零网络**，7.3）——只验证：
   * ① `auth_token_ref` 格式可解析（external:sk_<id>，指向本行）；
   * ② `SecretStore.decrypt` 往返成功（密文可解，不泄漏 token）；
   * ③ `enabled=1` 门禁（已撤销配置 fail-closed）。
   * 任一失败 → status='error' + detail（不含 Secret）；全部通过 → status='ok' 并落库。
   */
  async testConnection(
    id: string,
  ): Promise<{ config: ExternalRuntimeConfigRow; result: ExternalConnectionTestResult }> {
    const config = await this.repo.findById(id);
    if (config === undefined) {
      throw new AppError('not_found', { message: `external_runtime_config not found: ${id}` });
    }
    let result: ExternalConnectionTestResult;
    const parsed = parseKeyRef(config.authTokenRef);
    if (parsed === undefined || parsed.connectionId !== config.id || parsed.provider !== EXTERNAL_RUNTIME_REF_PREFIX) {
      result = { status: 'error', detail: 'auth_token_ref 格式与配置不一致' };
    } else if (config.enabled === 0) {
      result = { status: 'error', detail: '配置已禁用（凭证已撤销）' };
    } else {
      try {
        await this.getDecryptedAuthToken(config);
        result = { status: 'ok' };
      } catch {
        result = { status: 'error', detail: '存储的 auth_token 解密失败' };
      }
    }
    const updated = ((await this.repo.update(id, { status: result.status })) ?? config);
    return { config: updated, result };
  }
}
