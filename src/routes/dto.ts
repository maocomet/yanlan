import { AppError } from '../errors/AppError.js';
import { readAgentConfigurationState } from '../agent/configuration-state.js';
import { detectOAuthProviderProfile, type McpOAuthClientRecord } from '../mcp/oauth-config.js';
import type {
  ActorRow,
  AgentAvatarStateRow,
  AgentMCPLinkRow,
  AgentProfileRow,
  AttachmentAssetRow,
  AttachmentDerivativeRow,
  AvatarAssetRow,
  ConversationRow,
  ExternalRuntimeConfigRow,
  MCPServerRow,
  MessageRevisionRow,
  MessageRow,
  ProviderConnectionRow,
  RuntimeConfigRow,
  SearchProviderConfigRow,
} from '../repository/index.js';

/**
 * 5.1 路由 DTO 序列化（snake_case 对外契约，第三关 §2.5）与 query 解析辅助。
 * 时间一律 ISO 8601；可空时间字段为 null（不做空串兜底）。
 */

export function toConversationDto(row: ConversationRow) {
  return {
    id: row.id,
    agent_id: row.agentId,
    title: row.title,
    status: row.status,
    pinned: row.pinned,
    last_message_at: row.lastMessageAt?.toISOString() ?? null,
    deleted_at: row.deletedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toMessageDto(row: MessageRow, attachments: AttachmentAssetRow[] = []) {
  return {
    id: row.id,
    conversation_id: row.conversationId,
    conversation_seq: row.conversationSeq,
    author_kind: row.authorKind,
    ...(row.sourceEvent?{source_event:row.sourceEvent}:{}),
    agent_id: row.agentId,
    role: row.role,
    content_type: row.contentType,
    content: row.content,
    reasoning: row.reasoning ?? '',
    status: row.status,
    // v0.2 Gate 3b：消息附件元数据数组（不含字节；无附件 → []）。旧字段全部保留（向后兼容加法）。
    attachments: attachments.map(toAttachmentSummaryDto),
    edited_at: row.editedAt?.toISOString() ?? null,
    created_at: row.createdAt.toISOString(),
    deleted_at: row.deletedAt?.toISOString() ?? null,
  };
}

/**
 * 附件 DTO（v0.2 Gate 3b §4.3）：
 * **永不返回 storage_key / 磁盘绝对路径**；content_url 是受控 API 相对端点（非静态 URL）。
 * `toAttachmentSummaryDto` 用于消息 DTO attachments（轻量：不含派生明细）；
 * `toAttachmentDto` 用于 GET /attachments/:id 与上传响应（元数据 + 处理状态 + 可用派生物）。
 */
export function toAttachmentSummaryDto(row: AttachmentAssetRow) {
  return {
    id: row.id,
    original_name: row.originalName,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    kind: row.kind,
    ...(row.kind==='audio'&&typeof (row.metadata as Record<string,unknown>)?.duration_seconds==='number'?{duration_seconds:(row.metadata as Record<string,unknown>).duration_seconds}:{}),
    status: row.status,
    content_url: row.status === 'ready' ? `/api/v1/attachments/${row.id}/content` : null,
    created_at: row.createdAt.toISOString(),
  };
}

export function toDerivativeDto(row: AttachmentDerivativeRow) {
  return {
    kind: row.kind,
    status: row.status,
    error_code: row.errorCode ?? null,
    metadata: row.metadata,
  };
}

/** 派生状态 → 附件「处理状态」聚合（pending < processing < failed < ready 的加权）。 */
export function computeAttachmentProcessingStatus(
  derivatives: AttachmentDerivativeRow[],
  assetStatus: AttachmentAssetRow['status'],
): string {
  if (assetStatus === 'deleted') return 'deleted';
  if (assetStatus === 'failed') return 'failed';
  if (derivatives.length === 0) return 'ready';
  if (derivatives.some((d) => d.status === 'processing')) return 'processing';
  if (derivatives.some((d) => d.status === 'pending')) return 'pending';
  if (derivatives.some((d) => d.status === 'failed')) return 'failed';
  return 'ready';
}

export function toAttachmentDto(row: AttachmentAssetRow, derivatives: AttachmentDerivativeRow[] = []) {
  const thumbnail = derivatives.find((d) => d.kind === 'thumbnail' && d.status === 'ready' && d.storageKey !== null);
  return {
    id: row.id,
    original_name: row.originalName,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    kind: row.kind,
    status: row.status,
    metadata: row.metadata,
    processing_status: computeAttachmentProcessingStatus(derivatives, row.status),
    derivatives: derivatives.map(toDerivativeDto),
    content_url: row.status === 'ready' ? `/api/v1/attachments/${row.id}/content` : null,
    thumbnail_url: row.status === 'ready' && thumbnail !== undefined ? `/api/v1/attachments/${row.id}/thumbnail` : null,
    created_at: row.createdAt.toISOString(),
  };
}

export function toRevisionDto(row: MessageRevisionRow) {
  return {
    id: row.id,
    message_id: row.messageId,
    revision_seq: row.revisionSeq,
    content_before: row.contentBefore,
    edited_at: row.editedAt.toISOString(),
    edited_by: row.editedBy,
  };
}

/** Agent（ai_actor）DTO（5.7 Agent API 最小集）。 */
export function toAgentDto(row: ActorRow, profile?: AgentProfileRow) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    status: row.status,
    configuration_state: readAgentConfigurationState(profile?.userManaged),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * AgentProfile DTO（5.7 PATCH /agents/:id/profile 返回）。
 * 7.0 加法：`ai_managed` / `user_managed`（jsonb 预留字段原样透传，不解释内部结构，§13 #1）。
 */
export function toAgentProfileDto(row: AgentProfileRow) {
  return {
    agent_id: row.agentId,
    tagline: row.tagline,
    about: row.about,
    avatar_emoji: row.avatarEmoji,
    system_prompt: row.systemPrompt,
    ai_managed: row.aiManaged,
    user_managed: row.userManaged,
    last_edited_by: row.lastEditedBy,
    updated_at: row.updatedAt.toISOString(),
  };
}

/** RuntimeConfig DTO（5.7 PUT /agents/:id/runtime 返回；不含任何 Secret）。 */
export function toRuntimeConfigDto(row: RuntimeConfigRow) {
  return {
    id: row.id,
    agent_id: row.agentId,
    runtime_type: row.runtimeType,
    provider_connection_id: row.providerConnectionId ?? null,
    external_runtime_config_id: row.externalRuntimeConfigId ?? null,
    model: row.model,
    params: row.params,
    capabilities: row.capabilities,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * ProviderConnection DTO（5.7；**永不包含 api_key / ciphertext**，key_ref 仅为脱敏日志用引用）。
 */
export function toProviderConnectionDto(row: ProviderConnectionRow, endpointValid = true) {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    base_url: endpointValid ? (row.baseUrl ?? null) : null,
    endpoint_valid: endpointValid,
    key_ref: row.keyRef ?? null,
    status: row.status,
    enabled: row.enabled,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * MCPServer DTO（6.4；**永不包含 auth_token / auth_token_ref / auth_token_ciphertext**）。
 */
export function toMcpServerDto(row: MCPServerRow, oauthClient?: McpOAuthClientRecord) {
  const cachedTools = typeof row.cachedTools === 'object' && row.cachedTools !== null && !Array.isArray(row.cachedTools)
    && Array.isArray((row.cachedTools as { tools?: unknown }).tools)
    ? (row.cachedTools as { tools: unknown[] }).tools
    : [];
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    url: row.url,
    transport: row.transport,
    auth_type: row.authType,
    needs_authorization: row.authType === 'oauth' && row.authTokenRef === null,
    credential_available: row.authType === 'none' || row.authTokenRef !== null,
    oauth_configured: oauthClient !== undefined,
    oauth_mode: oauthClient?.mode ?? (row.authType === 'oauth' ? 'dcr' : null),
    oauth_provider_profile: oauthClient?.providerProfile ?? detectOAuthProviderProfile(row.url),
    oauth_client_id: oauthClient?.clientId ?? null,
    oauth_has_client_secret: oauthClient?.hasClientSecret ?? false,
    oauth_scopes: oauthClient?.scopes ?? [],
    // Gate 7.5 only exposes an aggregate capability. Tool names and cached schemas stay server-side.
    read_only: cachedTools.length > 0 && cachedTools.every((tool) => {
      if (typeof tool !== 'object' || tool === null || Array.isArray(tool)) return false;
      return (tool as { read_only_hint?: unknown }).read_only_hint === true;
    }),
    status: row.status,
    enabled: row.enabled,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** AgentMCPLink DTO（6.4；无 Secret）。 */
export function toAgentMcpLinkDto(row: AgentMCPLinkRow) {
  return {
    agent_id: row.agentId,
    mcp_server_id: row.mcpServerId,
    enabled: row.enabled,
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * ExternalRuntimeConfig DTO（7.3；**永不包含 auth_token / auth_token_ciphertext**，
 * auth_token_ref 仅为脱敏日志用引用——镜像 6.4 mcp_server DTO 形态）。
 */
export function toExternalRuntimeConfigDto(row: ExternalRuntimeConfigRow) {
  return {
    id: row.id,
    name: row.name,
    base_url: row.baseUrl,
    auth_token_ref: row.authTokenRef,
    capabilities: row.capabilities,
    status: row.status,
    enabled: row.enabled,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * SearchProviderConfig DTO（6.3；**永不包含 api_key / api_key_ciphertext**，key_ref 仅为脱敏日志用引用）。
 */
export function toSearchProviderConfigDto(row: SearchProviderConfigRow) {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    key_ref: row.apiKeyRef,
    default_max_results: row.defaultMaxResults,
    status: row.status,
    enabled: row.enabled,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * AvatarAsset DTO（7.1；**不含 storage_key**——磁盘布局细节不暴露给客户端；content 经
 * `GET /avatar-assets/:id/content` 取）。width / height 由 8.0（8-1）上传校验链解析后填充。
 */
export function toAvatarAssetDto(row: AvatarAssetRow) {
  return {
    id: row.id,
    original_name: row.originalName,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    width: row.width,
    height: row.height,
    checksum_sha256: row.checksumSha256,
    status: row.status,
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * 当前头像 DTO（7.1 `GET /agents/:id/avatar`）：agent_avatar_state（avatar_asset_id /
 * changed_by / changed_at）+ 关联资源元数据；asset 可空（state 存在但 avatarAssetId 为 null）。
 */
export function toCurrentAvatarDto(state: {
  agentId: string;
  avatarAssetId: string | null;
  changedBy: AgentAvatarStateRow['changedBy'];
  changedAt: Date;
  asset?: AvatarAssetRow;
}) {
  return {
    agent_id: state.agentId,
    avatar_asset_id: state.avatarAssetId,
    changed_by: state.changedBy,
    changed_at: state.changedAt.toISOString(),
    asset: state.asset !== undefined ? toAvatarAssetDto(state.asset) : null,
  };
}

/** 解析正整数 query 参数；缺失用 fallback，非法 → 400 validation_error。 */
export function parseIntQuery(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new AppError('validation_error', { message: 'limit 必须为非负整数' });
  }
  return n;
}

/** 游标格式预检（4.6 仓储 decode 对畸形输入抛普通 Error，这里先拦成 400）。 */
export function guardCursor(cursor: string | undefined, kind: 'seq' | 'conv'): void {
  if (cursor === undefined) return;
  if (kind === 'seq') {
    if (!/^\d+$/.test(cursor)) {
      throw new AppError('validation_error', { message: 'cursor 非法' });
    }
    return;
  }
  const idx = cursor.indexOf('|');
  if (idx <= 0 || Number.isNaN(new Date(cursor.slice(0, idx)).getTime())) {
    throw new AppError('validation_error', { message: 'cursor 非法' });
  }
}
