import { redactSensitiveText } from '../log/redact.js';
import { AppError } from '../errors/AppError.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { MCPServerRepository, type MCPServerRow } from '../repository/index.js';
import { parseKeyRef, SECRET_VERSION_PREFIX, type SecretStore } from '../secret/index.js';
import { ulid } from '../types/ulid.js';
import { mcpInitialize, McpError, MCP_INITIALIZE_TIMEOUT_MS } from './client.js';
import type { McpOAuthService } from './oauth.js';

/** MCP auth_type 白名单；OAuth 凭证只能经 Backend start/callback 流程建立。 */
export const MCP_AUTH_TYPES = ['none', 'bearer', 'oauth'] as const;
export type McpAuthType = (typeof MCP_AUTH_TYPES)[number];

/** MCP transport 白名单（确认 5：仅 streamable-http；sse / stdio → 400，§11）。 */
export const MCP_TRANSPORTS = ['streamable-http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

const MCP_STATUSES = ['disconnected', 'connected', 'error'] as const;
type McpStatus = (typeof MCP_STATUSES)[number];

const MCP_SERVER_NAME_UQ = 'mcp_server_name_uq';

/** 创建 MCP server 的服务层输入（auth_token 仅写不返；auth_type=bearer 时必填）。 */
export interface McpServerCreateInput {
  name: string;
  description?: string | null;
  url: string;
  transport?: string;
  authType?: McpAuthType;
  authToken?: string;
  enabled?: boolean;
}

/** 更新 MCP server（管理操作；**不含 auth_token / auth_type**——Secret version 不可变，换 token=新建 server）。 */
export interface McpServerUpdateInput {
  name?: string;
  description?: string | null;
  url?: string;
  transport?: string;
  status?: McpStatus;
  enabled?: boolean;
}

/** 连接测试结果（MCP initialize 握手；无工具调用成本）。 */
export interface McpConnectionTestResult {
  status: 'connected' | 'error';
  detail?: string;
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 6.4 `mcp_server` auth token Secret persistence adapter（严格镜像 5.7/6.3 模式）：
 * - 创建：`auth_type=bearer` 时 `SecretStore.encrypt(authToken)` → `mcp_server.auth_token_ciphertext`（BYTEA）
 *   落库；`auth_token_ref = mcp:sk_<server_id>`（唯一 + 指向本行不可变 Secret version）；`auth_type=none` 时
 *   无 token（ref / ciphertext 为 null）；**auth_token 明文只在请求体内瞬时存在，绝不落库 / 日志 / 返回 / 审计**；
 * - 读取：`auth_token_ciphertext` → `SecretStore.decrypt` 供连接测试 / 6.5 工具调用；
 * - bearer Secret version 不可变；OAuth token bundle 只由 OAuth service 原子轮换，管理 PATCH 不接触凭证；
 * - **enabled=0 = 凭证已撤销（Final Review 授权门禁）**：`resolveAuthTokenByRef` 对 enabled=0 fail-closed，
 *   `resolveAuthTokenByRefOrThrow` 抛 provider_unconfigured；连接测试对 enabled=0 **不发连接**（fail-closed）；
 * - **连接测试**（确认 2）：MCP initialize 握手（只读、无工具调用成本）；fake 端点先行；真实端点人工门禁。
 */
export class McpServerSecretService {
  constructor(
    private readonly repo: MCPServerRepository,
    private readonly secretStore: SecretStore,
    private readonly clientDeps: { fetchImpl?: typeof fetch; timeoutMs?: number; resolveHeaders?: (serverId:string)=>Promise<Record<string,string>> } = {},
    private readonly oauth?: McpOAuthService,
  ) {}

  /** 创建 MCP server：加密落库（status='disconnected'，enabled 默认 1）；返回行（不含明文 token）。 */
  async create(input: McpServerCreateInput): Promise<MCPServerRow> {
    const name = input.name.trim();
    if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
    if (!isHttpUrl(input.url.trim())) {
      throw new AppError('validation_error', { message: 'url 非法（需 http(s) URL）' });
    }
    const transport = input.transport ?? 'streamable-http';
    if (!MCP_TRANSPORTS.includes(transport as McpTransport)) {
      throw new AppError('validation_error', { message: `transport 仅支持 ${MCP_TRANSPORTS.join(' / ')}（sse/stdio 属后续）` });
    }
    const authType = input.authType ?? 'none';
    if (!MCP_AUTH_TYPES.includes(authType)) {
      throw new AppError('validation_error', { message: `auth_type 仅支持 ${MCP_AUTH_TYPES.join(' / ')}` });
    }
    // name 唯一预检 + DB unique 兜底（409 conflict）
    if ((await this.repo.countByName(name)) > 0) {
      throw new AppError('conflict', { message: `MCP server name 已存在: ${name}` });
    }
    const serverId = ulid();
    const now = new Date();
    let authTokenRef: string | null = null;
    let authTokenCiphertext: Buffer | null = null;
    if (authType === 'bearer') {
      const authToken = (input.authToken ?? '').trim();
      if (authToken === '') throw new AppError('validation_error', { message: 'auth_type=bearer 时 auth_token 必填' });
      const ciphertext = await this.secretStore.encrypt(authToken);
      authTokenRef = `mcp:${SECRET_VERSION_PREFIX}${serverId}`;
      authTokenCiphertext = Buffer.from(ciphertext, 'utf8');
    } else if (authType === 'oauth' && input.authToken !== undefined) {
      throw new AppError('validation_error', { message: 'auth_type=oauth 不接受 auth_token；请使用 OAuth start/callback' });
    }
    try {
      return await this.repo.create({
        id: serverId,
        name,
        description: input.description ?? null,
        url: input.url.trim(),
        transport,
        authType,
        authTokenRef,
        authTokenCiphertext,
        status: 'disconnected',
        enabled: input.enabled === false ? 0 : 1,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      if (isPgUniqueViolation(err, MCP_SERVER_NAME_UQ)) {
        throw new AppError('conflict', { message: `MCP server name 已存在: ${name}` });
      }
      throw err;
    }
  }

  async findById(id: string): Promise<MCPServerRow | undefined> {
    return this.repo.findById(id);
  }

  async listAll(): Promise<MCPServerRow[]> {
    return this.repo.listAll();
  }

  async listEnabled(): Promise<MCPServerRow[]> {
    return this.repo.listEnabled();
  }

  async update(id: string, patch: McpServerUpdateInput): Promise<MCPServerRow | undefined> {
    const upd: Partial<{
      name: string;
      description: string | null;
      url: string;
      transport: string;
      status: McpStatus;
      enabled: number;
      authTokenRef: null;
      authTokenCiphertext: null;
    }> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') throw new AppError('validation_error', { message: 'name 不能为空' });
      upd.name = name;
    }
    if (patch.description !== undefined) upd.description = patch.description;
    if (patch.url !== undefined) {
      if (!isHttpUrl(patch.url.trim())) throw new AppError('validation_error', { message: 'url 非法（需 http(s) URL）' });
      upd.url = patch.url.trim();
      const existing = await this.repo.findById(id);
      if (existing?.authType === 'oauth' && new URL(existing.url).href !== new URL(upd.url).href) {
        this.oauth?.invalidateServer(id);
        upd.authTokenRef = null;upd.authTokenCiphertext = null;upd.status = 'disconnected';
      }
    }
    if (patch.transport !== undefined) {
      if (!MCP_TRANSPORTS.includes(patch.transport as McpTransport)) {
        throw new AppError('validation_error', { message: `transport 仅支持 ${MCP_TRANSPORTS.join(' / ')}` });
      }
      upd.transport = patch.transport;
    }
    if (patch.status !== undefined) {
      if (!MCP_STATUSES.includes(patch.status)) {
        throw new AppError('validation_error', { message: `status 非法：${patch.status}` });
      }
      upd.status = patch.status;
    }
    if (patch.enabled !== undefined) upd.enabled = patch.enabled ? 1 : 0;
    return this.repo.update(id, upd);
  }

  /** 解密 auth_token_ciphertext → 明文（仅供连接测试 / 6.5 工具调用内部使用，不透出）；无 token → undefined。 */
  async getDecryptedAuthToken(server: MCPServerRow): Promise<string | undefined> {
    if (server.authType === 'oauth') {
      if (this.oauth === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth 未配置' });
      return this.oauth.accessToken(server);
    }
    if (server.authTokenCiphertext === null) return undefined;
    return this.secretStore.decrypt(server.authTokenCiphertext.toString('utf8'));
  }
  async refreshOAuthAccessToken(server: MCPServerRow): Promise<string> {
    if (server.authType !== 'oauth' || this.oauth === undefined) {
      throw new AppError('provider_unconfigured', { message: 'MCP OAuth refresh 不可用' });
    }
    const token = await this.oauth.accessToken(server, true);
    if (token === undefined) throw new AppError('provider_unconfigured', { message: 'MCP OAuth access token 缺失' });
    return token;
  }

  /** 按 secret_ref 解析明文 token（镜像 5.7/6.3）：非法 / 不存在 / enabled=0 → undefined。 */
  async resolveAuthTokenByRef(ref: string): Promise<string | undefined> {
    const server = await this.findByRef(ref);
    if (server === undefined || server.enabled === 0) return undefined;
    return this.getDecryptedAuthToken(server);
  }

  /** 6.5 工具调用执行解析：ref → 不可变密文 → decrypt；失败（非法 / 不存在 / 已撤销）→ 抛 provider_unconfigured。 */
  async resolveAuthTokenByRefOrThrow(ref: string): Promise<string | undefined> {
    const server = await this.findByRef(ref);
    if (server === undefined) {
      throw new AppError('provider_unconfigured', { message: `无法解析 mcp auth_token_ref（非法或 server 不存在）：${ref}` });
    }
    if (server.enabled === 0) {
      throw new AppError('provider_unconfigured', {
        message: `mcp_server ${server.id} 已禁用（凭证已撤销，fail-closed）`,
        userMessage: 'MCP Server 已被停用，请重新启用或更换配置',
      });
    }
    return this.getDecryptedAuthToken(server);
  }

  /** 按 ref 解析 server 行（共用：非法格式 / 不存在 → undefined）。 */
  private async findByRef(ref: string): Promise<MCPServerRow | undefined> {
    const parsed = parseKeyRef(ref);
    if (parsed === undefined) return undefined;
    return this.repo.findById(parsed.connectionId);
  }

  /** 硬删除（确认 4：明确的配置清理操作，非 revoke 路径）：级联清 agent_mcp_link，tool_call.mcp_server_id SET NULL。 */
  async delete(id: string): Promise<boolean> {
    return this.repo.delete(id);
  }

  /**
   * 连接测试（确认 2：MCP initialize 握手，只读无工具成本）：
   * - enabled=0 → **fail-closed 不发连接**（返回 error，不发起任何出站）；
   * - auth_type=bearer → 解密 token（解密失败 → error，不外泄）；
   * - `mcpInitialize` 成功 → status 'connected'；失败 → status 'error' + detail（映射 McpError，不泄漏 token）。
   */
  async testConnection(id: string): Promise<{ server: MCPServerRow; result: McpConnectionTestResult }> {
    const server = await this.repo.findById(id);
    if (server === undefined) {
      throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
    }
    if (server.enabled === 0) {
      const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
      return { server: updated, result: { status: 'error', detail: '配置已禁用（凭证已撤销，fail-closed，未发起连接）' } };
    }
    let authToken: string | undefined;
    try {
      authToken = await this.getDecryptedAuthToken(server);
    } catch {
      const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
      return { server: updated, result: { status: 'error', detail: server.authType === 'oauth' ? 'OAuth 尚未完成、已失效或地址已变更，请重新认证' : '存储的 auth_token 解密失败' } };
    }
    try {
      await mcpInitialize({
        headers: await this.clientDeps.resolveHeaders?.(id),
        url: server.url,
        authToken: server.authType === 'none' ? undefined : authToken,
        timeoutMs: this.clientDeps.timeoutMs ?? MCP_INITIALIZE_TIMEOUT_MS,
        fetchImpl: this.clientDeps.fetchImpl,
      });
    } catch (err) {
      const detail = err instanceof McpError ? redactSensitiveText(err.message) : 'MCP 连接测试失败';
      const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
      return { server: updated, result: { status: 'error', detail } };
    }
    const updated = (await this.repo.update(id, { status: 'connected' })) ?? server;
    return { server: updated, result: { status: 'connected' } };
  }
}
