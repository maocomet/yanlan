import { eq } from 'drizzle-orm';
import type { Database, DbClient } from '../db/db.js';
import { mcpOauthClientV1 } from '../db/schema/index.js';
import { AppError } from '../errors/AppError.js';
import type { SecretStore } from '../secret/SecretStore.js';

export type OAuthClientMode = 'dcr' | 'preregistered_public' | 'preregistered_confidential';
export type OAuthProviderProfile = 'generic' | 'google_workspace';

export const GOOGLE_WORKSPACE_MCP_HOSTS = new Set([
  'gmailmcp.googleapis.com',
  'calendarmcp.googleapis.com',
  'drivemcp.googleapis.com',
  'docsmcp.googleapis.com',
  'sheetsmcp.googleapis.com',
  'slidesmcp.googleapis.com',
  'chatmcp.googleapis.com',
  'tasksmcp.googleapis.com',
  'people.googleapis.com',
  'workspacemcp.googleapis.com',
]);

export const GOOGLE_GMAIL_DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
] as const;

export const GOOGLE_GMAIL_OPTIONAL_SCOPES = [
  { scope: 'https://www.googleapis.com/auth/gmail.readonly', label: '只读邮件 (gmail.readonly)' },
  { scope: 'https://www.googleapis.com/auth/gmail.compose', label: '草稿与撰写 (gmail.compose)' },
  { scope: 'https://www.googleapis.com/auth/gmail.modify', label: '阅读与修改标签 (gmail.modify)' },
  { scope: 'https://www.googleapis.com/auth/gmail.send', label: '发送邮件 (gmail.send)' },
  { scope: 'https://www.googleapis.com/auth/gmail.settings.basic', label: '基础邮箱设置 (gmail.settings.basic)' },
] as const;

export function detectOAuthProviderProfile(serverUrl: string): OAuthProviderProfile {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol === 'https:' && GOOGLE_WORKSPACE_MCP_HOSTS.has(parsed.hostname.toLowerCase())) {
      return 'google_workspace';
    }
  } catch {
    // Ignore invalid URL here; validation happens elsewhere.
  }
  return 'generic';
}

export function isGmailMcpUrl(serverUrl: string): boolean {
  try {
    const parsed = new URL(serverUrl);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'gmailmcp.googleapis.com';
  } catch {
    return false;
  }
}

export function normalizeOAuthScopes(raw: unknown): string[] {
  let parts: string[];
  if (raw === undefined || raw === null) {
    return [];
  }
  if (typeof raw === 'string') {
    parts = raw.split(/[\s,]+/);
  } else if (Array.isArray(raw)) {
    if (!raw.every((item) => typeof item === 'string')) {
      throw new AppError('validation_error', { message: 'OAuth scopes 必须为字符串列表' });
    }
    parts = raw;
  } else {
    throw new AppError('validation_error', { message: 'OAuth scopes 格式非法' });
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const scope = part.trim();
    if (scope === '') continue;
    if (!/^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/.test(scope)) {
      throw new AppError('validation_error', { message: `OAuth scope 非法: ${scope.slice(0, 32)}` });
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope);
    }
    if (deduped.length > 32) {
      throw new AppError('validation_error', { message: 'OAuth scopes 最多支持 32 项' });
    }
  }
  return deduped;
}

export interface McpOAuthClientRecord {
  serverId: string;
  mode: OAuthClientMode;
  providerProfile: OAuthProviderProfile;
  clientId: string;
  hasClientSecret: boolean;
  clientSecretCiphertext: string | null;
  scopes: string[];
  updatedAt: Date;
}

export interface McpOAuthClientDto {
  configured: boolean;
  mode: OAuthClientMode;
  provider_profile: OAuthProviderProfile;
  client_id: string | null;
  has_client_secret: boolean;
  scopes: string[];
  redirect_uri: string | null;
  callback_configured: boolean;
}

export interface McpOAuthClientSaveInput {
  clear?: boolean;
  client_id?: string;
  client_secret?: string;
  clear_client_secret?: boolean;
  scopes?: string[] | string;
}

export class McpOAuthClientConfigService {
  constructor(
    private readonly db: Database,
    private readonly secrets: SecretStore,
  ) {}

  async get(serverId: string, client: DbClient = this.db): Promise<McpOAuthClientRecord | undefined> {
    const rows = await client
      .select()
      .from(mcpOauthClientV1)
      .where(eq(mcpOauthClientV1.serverId, serverId))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return undefined;
    return {
      serverId: row.serverId,
      mode: row.mode as OAuthClientMode,
      providerProfile: row.providerProfile as OAuthProviderProfile,
      clientId: row.clientId,
      hasClientSecret: row.clientSecretCiphertext !== null && row.clientSecretCiphertext !== '',
      clientSecretCiphertext: row.clientSecretCiphertext ?? null,
      scopes: Array.isArray(row.scopes) ? row.scopes.filter((s): s is string => typeof s === 'string') : [],
      updatedAt: row.updatedAt,
    };
  }

  async listAllMap(client: DbClient = this.db): Promise<Map<string, McpOAuthClientRecord>> {
    const rows = await client.select().from(mcpOauthClientV1);
    const out = new Map<string, McpOAuthClientRecord>();
    for (const row of rows) {
      out.set(row.serverId, {
        serverId: row.serverId,
        mode: row.mode as OAuthClientMode,
        providerProfile: row.providerProfile as OAuthProviderProfile,
        clientId: row.clientId,
        hasClientSecret: row.clientSecretCiphertext !== null && row.clientSecretCiphertext !== '',
        clientSecretCiphertext: row.clientSecretCiphertext ?? null,
        scopes: Array.isArray(row.scopes) ? row.scopes.filter((s): s is string => typeof s === 'string') : [],
        updatedAt: row.updatedAt,
      });
    }
    return out;
  }

  async getDecryptedSecret(record: McpOAuthClientRecord): Promise<string | undefined> {
    if (!record.clientSecretCiphertext) return undefined;
    return this.secrets.decrypt(record.clientSecretCiphertext);
  }

  toDto(
    record: McpOAuthClientRecord | undefined,
    serverUrl: string,
    redirectUri: string | undefined,
  ): McpOAuthClientDto {
    const profile = record?.providerProfile ?? detectOAuthProviderProfile(serverUrl);
    return {
      configured: record !== undefined,
      mode: record?.mode ?? 'dcr',
      provider_profile: profile,
      client_id: record?.clientId ?? null,
      has_client_secret: record?.hasClientSecret ?? false,
      scopes: record?.scopes ?? [],
      redirect_uri: redirectUri ?? null,
      callback_configured: Boolean(redirectUri),
    };
  }

  async save(
    client: DbClient,
    serverId: string,
    serverUrl: string,
    input: McpOAuthClientSaveInput,
  ): Promise<{ record: McpOAuthClientRecord | undefined; changed: boolean; authInvalidated: boolean }> {
    const existing = await this.get(serverId, client);
    if (input.clear === true) {
      if (existing !== undefined) {
        await client.delete(mcpOauthClientV1).where(eq(mcpOauthClientV1.serverId, serverId));
      }
      return { record: undefined, changed: existing !== undefined, authInvalidated: existing !== undefined };
    }

    const clientId = (input.client_id ?? existing?.clientId ?? '').trim();
    if (clientId === '' || clientId.length > 512 || !/^[\x21-\x7E]+$/.test(clientId)) {
      throw new AppError('validation_error', {
        message: 'OAuth Client ID 非法或为空',
        userMessage: '请填写合法的 OAuth Client ID（不可含空格或控制字符）',
      });
    }

    let nextCiphertext = existing?.clientSecretCiphertext ?? null;
    let secretChanged = false;
    if (input.clear_client_secret === true) {
      if (nextCiphertext !== null) secretChanged = true;
      nextCiphertext = null;
    } else if (typeof input.client_secret === 'string' && input.client_secret !== '') {
      const secret = input.client_secret;
      if (secret.length > 2048 || /[\x00-\x1F\x7F]/.test(secret)) {
        throw new AppError('validation_error', {
          message: 'OAuth Client Secret 格式非法',
          userMessage: 'Client Secret 长度超限或包含非法字符',
        });
      }
      nextCiphertext = await this.secrets.encrypt(secret);
      secretChanged = true;
    }

    const mode: OAuthClientMode = nextCiphertext !== null ? 'preregistered_confidential' : 'preregistered_public';
    const providerProfile = detectOAuthProviderProfile(serverUrl);
    const scopes = input.scopes !== undefined ? normalizeOAuthScopes(input.scopes) : (existing?.scopes ?? []);
    const now = new Date();

    const scopesChanged = existing === undefined
      ? scopes.length > 0
      : JSON.stringify(existing.scopes) !== JSON.stringify(scopes);
    const changed =
      existing === undefined ||
      existing.clientId !== clientId ||
      existing.mode !== mode ||
      existing.providerProfile !== providerProfile ||
      secretChanged ||
      scopesChanged;
    const authInvalidated =
      existing === undefined ||
      existing.clientId !== clientId ||
      existing.mode !== mode ||
      existing.providerProfile !== providerProfile ||
      secretChanged ||
      scopesChanged;

    await client
      .insert(mcpOauthClientV1)
      .values({
        serverId,
        mode,
        providerProfile,
        clientId,
        clientSecretCiphertext: nextCiphertext,
        scopes,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: mcpOauthClientV1.serverId,
        set: {
          mode,
          providerProfile,
          clientId,
          clientSecretCiphertext: nextCiphertext,
          scopes,
          updatedAt: now,
        },
      });

    const record: McpOAuthClientRecord = {
      serverId,
      mode,
      providerProfile,
      clientId,
      hasClientSecret: nextCiphertext !== null,
      clientSecretCiphertext: nextCiphertext,
      scopes,
      updatedAt: now,
    };
    return { record, changed, authInvalidated };
  }
}
