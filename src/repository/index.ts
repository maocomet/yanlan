// 4.6 Repository / Data Access 基础层统一出口（第二关 §3.3）。
export { BaseRepository } from './base.js';
export type { Page, PageOptions, ListOptions } from './types.js';

// 4.6-A Core
export { ActorRepository } from './actor.js';
export type { ActorRow, ActorNew } from './actor.js';
export { AgentProfileRepository } from './agent-profile.js';
export type { AgentProfileRow, AgentProfileNew } from './agent-profile.js';
export {
  AvatarAssetRepository,
  encodeAvatarAssetCursor,
  decodeAvatarAssetCursor,
} from './avatar-asset.js';
export type { AvatarAssetRow, AvatarAssetNew, AvatarAssetCursor } from './avatar-asset.js';
export { AgentAvatarStateRepository } from './agent-avatar-state.js';
export type { AgentAvatarStateRow, AgentAvatarStateNew } from './agent-avatar-state.js';
export { AgentAvatarHistoryRepository } from './agent-avatar-history.js';
export type { AgentAvatarHistoryRow, AgentAvatarHistoryNew } from './agent-avatar-history.js';
export { ConversationRepository, decodeConversationCursor, encodeConversationCursor } from './conversation.js';
export type { ConversationRow, ConversationNew, ConversationCursor } from './conversation.js';
export { MessageRepository, decodeMessageCursor, encodeMessageCursor } from './message.js';
export type { MessageRow, MessageNew, MessageCursor, ListByConversationOptions } from './message.js';
export { MessageRevisionRepository } from './message-revision.js';
export type { MessageRevisionRow, MessageRevisionNew } from './message-revision.js';
export { GenerationRepository, ACTIVE_GENERATION_STATUSES, GENERATION_STATUSES } from './generation.js';
export type { GenerationRow, GenerationNew, GenerationStatus } from './generation.js';
export { GenerationMessageLinkRepository } from './generation-message-link.js';
export type { GenerationMessageLinkRow, GenerationMessageLinkNew, LinkDirection } from './generation-message-link.js';
export { GenerationUsageRepository } from './generation-usage.js';
export type { GenerationUsageRow, GenerationUsageNew } from './generation-usage.js';
export { GenerationEventRepository } from './generation-event.js';
export type { GenerationEventRow, GenerationEventAppendInput } from './generation-event.js';

// 4.6-B Infra
export { ToolCallRepository } from './tool-call.js';
export type { ToolCallRow, ToolCallNew, ToolCallStatus } from './tool-call.js';
export { ProviderConnectionRepository } from './provider-connection.js';
export type { ProviderConnectionRow, ProviderConnectionNew } from './provider-connection.js';
export { ProviderModelRepository } from './provider-model.js';
export type {
  ProviderModelRow,
  ProviderModelNew,
  ProviderModelUpsertInput,
} from './provider-model.js';
export { RuntimeConfigRepository } from './runtime-config.js';
export type { RuntimeConfigRow, RuntimeConfigNew } from './runtime-config.js';
export { MCPServerRepository } from './mcp-server.js';
export type { MCPServerRow, MCPServerNew } from './mcp-server.js';
export { AgentMCPLinkRepository } from './agent-mcp-link.js';
export type { AgentMCPLinkRow, AgentMCPLinkNew } from './agent-mcp-link.js';
export { SearchProviderConfigRepository } from './search-provider-config.js';
export type { SearchProviderConfigRow, SearchProviderConfigNew } from './search-provider-config.js';
export { ExternalRuntimeConfigRepository } from './external-runtime-config.js';
export type { ExternalRuntimeConfigRow, ExternalRuntimeConfigNew } from './external-runtime-config.js';
export { SettingsRepository } from './settings.js';
export type { SettingsRow } from './settings.js';
export { AuditLogRepository } from './audit-log.js';
export type { AuditLogRow, AuditLogCreateInput } from './audit-log.js';
export { IdempotencyRecordRepository } from './idempotency-record.js';
export type { IdempotencyRecordRow, IdempotencyRecordCreateInput } from './idempotency-record.js';

// 4.6-C v0.2 Gate 3 附件
export { AttachmentAssetRepository } from './attachment-asset.js';
export type { AttachmentAssetRow, AttachmentAssetNew, AttachmentAssetCreate } from './attachment-asset.js';
export { MessageAttachmentRepository } from './message-attachment.js';
export type { MessageAttachmentRow, MessageAttachmentNew } from './message-attachment.js';
export { AttachmentDerivativeRepository } from './attachment-derivative.js';
export type {
  AttachmentDerivativeRow,
  AttachmentDerivativeNew,
  AttachmentDerivativeCreate,
} from './attachment-derivative.js';
export { GenerationAttachmentLinkRepository } from './generation-attachment-link.js';
export type {
  GenerationAttachmentLinkRow,
  GenerationAttachmentLinkNew,
  AttachmentLinkDirection,
} from './generation-attachment-link.js';

// 4.6-D v0.2 Gate 6 账号 / 设备会话 / 共享偏好
export { UserAccountRepository } from './user-account.js';
export type { UserAccountRow, UserAccountNew } from './user-account.js';
export { DeviceSessionRepository } from './device-session.js';
export type { DeviceSessionRow, DeviceSessionNew } from './device-session.js';
export { UserPreferencesRepository } from './user-preferences.js';
export type { UserPreferencesRow, UserPreferencesNew } from './user-preferences.js';
export { SyncTombstoneRepository } from './sync-tombstone.js';
export type { SyncTombstoneRow, SyncTombstoneNew } from './sync-tombstone.js';

// 4.6-E v0.2 Gate 7 Claude Code session / run audit
export { CcSessionBindingRepository } from './cc-session-binding.js';
export type { CcSessionBindingRow, CcSessionBindingNew } from './cc-session-binding.js';
export { CcGenerationRunRepository } from './cc-generation-run.js';
export type { CcGenerationRunRow, CcGenerationRunNew } from './cc-generation-run.js';

// 4.6-F Kiro CLI P1 isolated session / run audit
export { KiroSessionBindingRepository, KiroGenerationRunRepository } from './kiro-session.js';
export type {
  KiroSessionBindingRow,
  KiroSessionBindingNew,
  KiroGenerationRunRow,
  KiroGenerationRunNew,
} from './kiro-session.js';
