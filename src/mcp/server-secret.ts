import { redactSensitiveText } from '../log/redact.js';
import { AppError } from '../errors/AppError.js';
import { isPgUniqueViolation } from '../db/pg-errors.js';
import { MCPServerRepository, type MCPServerRow } from '../repository/index.js';
import { parseKeyRef, SECRET_VERSION_PREFIX, type SecretStore } from '../secret/index.js';
import { ulid } from '../types/ulid.js';
import { mcpProbe, McpError, MCP_INITIALIZE_TIMEOUT_MS, type McpClientService, type McpProbeResult } from './client.js';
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

export interface McpServerCreateInput {
  name: string;
  description?: string | null;
  url: string;
  transport?: string;
  authType?: McpAuthType;
  authToken?: string;
  enabled?: boolean;
}

export interface McpServerUpdateInput {
  name?: string;
  description?: string | null;
  url?: string;
  transport?: string;
  status?: McpStatus;
  enabled?: boolean;
}

export interface McpConnectionTestResult {
  status: 'connected' | 'error';
  detail?: string;
  handshake?: {
    ok: boolean;
    protocol?: string;
    protocol_mode?: 'stateful' | 'stateless';
    server_info?: { name?: string; version?: string };
    detail?: string;
  };
  tools?: {
    ok: boolean;
    tool_count?: number;
    detail?: string;
  };
  enabled?: boolean;
}

export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export class McpServerSecretService {
  constructor(
    private readonly repo: MCPServerRepository,
    private readonly secretStore: SecretStore,
    private readonly clientDeps: {
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
      resolveHeaders?: (serverId: string) => Promise<Record<string, string>>;
      resolveHeadersForProbe?: (serverId: string) => Promise<Record<string, string>>;
      probeClient?: McpClientService;
    } = {},
    private readonly oauth?: McpOAuthService,
  ) {}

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
        await this.oauth?.invalidateServer(id);
        upd.authTokenRef = null;
        upd.authTokenCiphertext = null;
        upd.status = 'disconnected';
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

  async resolveAuthTokenByRef(ref: string): Promise<string | undefined> {
    const server = await this.findByRef(ref);
    if (server === undefined || server.enabled === 0) return undefined;
    return this.getDecryptedAuthToken(server);
  }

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

  private async findByRef(ref: string): Promise<MCPServerRow | undefined> {
    const parsed = parseKeyRef(ref);
    if (parsed === undefined) return undefined;
    return this.repo.findById(parsed.connectionId);
  }

  async delete(id: string): Promise<boolean> {
    return this.repo.delete(id);
  }

  /**
   * 连接测试（默认保持 enabled=0 fail-closed；显式 allowDisabledProbe 时执行只读握手与工具目录探测而不启用连接）。
   */
  async testConnection(
    id: string,
    opts?: { allowDisabledProbe?: boolean },
  ): Promise<{ server: MCPServerRow; result: McpConnectionTestResult }> {
    const server = await this.repo.findById(id);
    if (server === undefined) {
      throw new AppError('not_found', { message: `mcp_server not found: ${id}` });
    }
    const allowDisabledProbe = opts?.allowDisabledProbe === true;
    if (server.enabled === 0 && !allowDisabledProbe) {
      const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
      return { server: updated, result: { status: 'error', detail: '配置已禁用（凭证已撤销，fail-closed，未发起连接）' } };
    }

    let authToken: string | undefined;
    try {
      authToken = await this.getDecryptedAuthToken(server);
    } catch {
      const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
      const detail = server.authType === 'oauth'
        ? 'OAuth 尚未完成、已失效或地址已变更，请重新认证'
        : '存储的 auth_token 解密失败';
      return {
        server: updated,
        result: {
          status: 'error',
          detail,
          handshake: { ok: false, detail },
          enabled: server.enabled === 1,
        },
      };
    }

    const headers = server.enabled === 1
      ? await this.clientDeps.resolveHeaders?.(id)
      : await (this.clientDeps.resolveHeadersForProbe ?? this.clientDeps.resolveHeaders)?.(id);

    let probe: McpProbeResult;
    try {
      probe = await mcpProbe({
        headers,
        url: server.url,
        authToken: server.authType === 'none' ? undefined : authToken,
        timeoutMs: this.clientDeps.timeoutMs ?? MCP_INITIALIZE_TIMEOUT_MS,
        fetchImpl: this.clientDeps.fetchImpl,
      });
    } catch (err) {
      if (server.authType === 'oauth' && err instanceof McpError && [401, 403].includes(err.status ?? 0)) {
        try {
          authToken = await this.refreshOAuthAccessToken(server);
          probe = await mcpProbe({
            headers,
            url: server.url,
            authToken,
            timeoutMs: this.clientDeps.timeoutMs ?? MCP_INITIALIZE_TIMEOUT_MS,
            fetchImpl: this.clientDeps.fetchImpl,
          });
        } catch (retryErr) {
          const detail = retryErr instanceof McpError ? redactSensitiveText(retryErr.message) : 'OAuth 凭证已失效，请重新认证';
          const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
          return {
            server: updated,
            result: {
              status: 'error',
              detail,
              handshake: { ok: false, detail },
              enabled: server.enabled === 1,
            },
          };
        }
      } else {
        const detail = err instanceof McpError ? redactSensitiveText(err.message) : 'MCP 连接测试失败';
        const updated = (await this.repo.update(id, { status: 'error' })) ?? server;
        return {
          server: updated,
          result: {
            status: 'error',
            detail,
            handshake: { ok: false, detail },
            enabled: server.enabled === 1,
          },
        };
      }
    }

    const handshake = {
      ok: true,
      protocol: probe.protocolVersion,
      protocol_mode: probe.protocolMode,
      ...(probe.serverInfo ? { server_info: probe.serverInfo } : {}),
    };

    if (!allowDisabledProbe) {
      const updated = (await this.repo.update(id, { status: 'connected' })) ?? server;
      return { server: updated, result: { status: 'connected', handshake, enabled: server.enabled === 1 } };
    }

    // Controlled read-only probe of tools/list (does NOT enable a disabled server or alter cached_tools when disabled).
    let toolsProbe: McpConnectionTestResult['tools'];
    if (this.clientDeps.probeClient !== undefined) {
      try {
        this.clientDeps.probeClient.clearSession(id);
        const list = await this.clientDeps.probeClient.listTools(
          { id, url: server.url },
          server.authType === 'none' ? undefined : authToken,
        );
        toolsProbe = { ok: true, tool_count: list.length };
      } catch (err) {
        if (server.authType === 'oauth' && err instanceof McpError && [401, 403].includes(err.status ?? 0)) {
          try {
            this.clientDeps.probeClient.clearSession(id);
            authToken = await this.refreshOAuthAccessToken(server);
            const list = await this.clientDeps.probeClient.listTools({ id, url: server.url }, authToken);
            toolsProbe = { ok: true, tool_count: list.length };
          } catch (retryErr) {
            toolsProbe = {
              ok: false,
              detail: retryErr instanceof Error ? redactSensitiveText(retryErr.message) : '工具目录读取失败',
            };
          }
        } else {
          toolsProbe = {
            ok: false,
            detail: err instanceof Error ? redactSensitiveText(err.message) : '工具目录读取失败',
          };
        }
      }
    }

    const updated = (await this.repo.update(id, { status: 'connected' })) ?? server;
    return {
      server: updated,
      result: {
        status: 'connected',
        handshake,
        ...(toolsProbe !== undefined ? { tools: toolsProbe } : {}),
        enabled: server.enabled === 1,
      },
    };
  }
}
