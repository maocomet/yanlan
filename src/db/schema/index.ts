import {
  type AnyPgColumn,
  boolean,
  date,
  doublePrecision,
  primaryKey,
  bigint,
  foreignKey,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  unique,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * drizzle-orm 0.45 的 pg-core 无内置 bytea 列类型；用 customType 定义
 * BYTEA（Buffer 往返）。用于 `provider_connection.api_key_ciphertext`（第二关 §5.12）。
 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

/**
 * 第四关 4.5 唯一 schema 真相源（第二关最终版 23 张表，第三关语义已并入）。
 * 约定（第二关 §5）：
 * - id 全 TEXT ULID；时间一律 TIMESTAMPTZ；状态一律 TEXT + CHECK；JSON 语义列 → JSONB；密钥列 → BYTEA / secret_ref。
 * - 本文件是 Drizzle 的唯一 schema；migration 由 drizzle-kit 生成（PG 方言，进入 Git）。
 * 禁止自行新增/删除表、改字段、改 FK / ON DELETE（4.5 硬约束）。
 */

// ── 1. ai_actor ────────────────────────────────────────────────
export const aiActor = pgTable(
  'ai_actor',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull().default('ai'),
    status: text('status').notNull().default('active'),
    fuxiaActorId: text('fuxia_actor_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('ai_actor_slug_uq').on(t.slug),
    uniqueIndex('ai_actor_fuxia_actor_id_uq').on(t.fuxiaActorId),
    check('ai_actor_kind_check', sql`${t.kind} in ('ai')`),
    check('ai_actor_status_check', sql`${t.status} in ('active','disabled','archived')`),
  ],
);

// ── 2. agent_profile ───────────────────────────────────────────
export const agentProfile = pgTable(
  'agent_profile',
  {
    agentId: text('agent_id').primaryKey().references(() => aiActor.id, { onDelete: 'cascade' }),
    tagline: text('tagline'),
    about: text('about'),
    avatarEmoji: text('avatar_emoji'),
    systemPrompt: text('system_prompt').notNull().default(''),
    aiManaged: jsonb('ai_managed').notNull().default(sql`'{}'::jsonb`),
    userManaged: jsonb('user_managed').notNull().default(sql`'{}'::jsonb`),
    lastEditedBy: text('last_edited_by').notNull().default('system'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('agent_profile_last_edited_by_check', sql`${t.lastEditedBy} in ('user','ai','system')`),
  ],
);

// ── 3. avatar_asset ────────────────────────────────────────────
export const avatarAsset = pgTable(
  'avatar_asset',
  {
    id: text('id').primaryKey(),
    storageKey: text('storage_key').notNull(),
    originalName: text('original_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    checksumSha256: text('checksum_sha256').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('avatar_asset_storage_key_uq').on(t.storageKey),
    uniqueIndex('avatar_asset_checksum_sha256_uq').on(t.checksumSha256),
    index('avatar_asset_status_idx').on(t.status),
    check('avatar_asset_size_bytes_check', sql`${t.sizeBytes} > 0`),
    check('avatar_asset_status_check', sql`${t.status} in ('active','deleted')`),
  ],
);

// ── 4. agent_avatar_state ──────────────────────────────────────
export const agentAvatarState = pgTable(
  'agent_avatar_state',
  {
    agentId: text('agent_id').primaryKey().references(() => aiActor.id, { onDelete: 'cascade' }),
    avatarAssetId: text('avatar_asset_id').references(() => avatarAsset.id, { onDelete: 'restrict' }),
    changedBy: text('changed_by').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('agent_avatar_state_changed_by_check', sql`${t.changedBy} in ('ai','system')`),
  ],
);

// ── 5. agent_avatar_history ────────────────────────────────────
export const agentAvatarHistory = pgTable(
  'agent_avatar_history',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id').notNull().references(() => aiActor.id, { onDelete: 'cascade' }),
    avatarAssetId: text('avatar_asset_id').notNull().references(() => avatarAsset.id, { onDelete: 'restrict' }),
    changedBy: text('changed_by').notNull(),
    reason: text('reason'),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('agent_avatar_history_agent_changed_at_idx').on(t.agentId, t.changedAt),
    check('agent_avatar_history_changed_by_check', sql`${t.changedBy} in ('ai','system')`),
  ],
);

// ── 6. conversation ────────────────────────────────────────────
export const conversation = pgTable(
  'conversation',
  {
    internalTaskId: text('internal_task_id'),
    currentEpochId: text('current_epoch_id'),
    memoryInitialization: jsonb('memory_initialization'),
    id: text('id').primaryKey(),
    agentId: text('agent_id').notNull().references(() => aiActor.id, { onDelete: 'restrict' }),
    title: text('title'),
    status: text('status').notNull().default('active'),
    pinned: integer('pinned').notNull().default(0),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('conversation_agent_id_idx').on(t.agentId),
    index('conversation_last_message_at_idx').on(t.lastMessageAt),
    check('conversation_status_check', sql`${t.status} in ('active','archived')`),
    check('conversation_pinned_check', sql`${t.pinned} in (0,1)`),
  ],
);

// ── 7. message ─────────────────────────────────────────────────
export const message = pgTable(
  'message',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull().references(() => conversation.id, { onDelete: 'cascade' }),
    conversationSeq: integer('conversation_seq').notNull(),
    authorKind: text('author_kind').notNull(),
    agentId: text('agent_id').references(() => aiActor.id, { onDelete: 'set null' }),
    role: text('role').notNull().default('user'),
    contentType: text('content_type').notNull().default('text'),
    content: text('content').notNull().default(''),
    reasoning: text('reasoning').notNull().default(''),
    hidden: boolean('hidden').notNull().default(false),
    sourceEvent: jsonb('source_event'),
    timeContextV1: jsonb('time_context_v1'),
    status: text('status').notNull().default('complete'),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('message_conversation_seq_uq').on(t.conversationId, t.conversationSeq),
    index('message_conversation_created_at_idx').on(t.conversationId, t.createdAt),
    index('message_time_user_predecessor_idx').on(t.conversationId, t.conversationSeq)
      .where(sql`${t.authorKind} = 'user' AND ${t.role} = 'user' AND NOT ${t.hidden}`),
    index('message_time_assistant_predecessor_idx').on(t.conversationId, t.conversationSeq)
      .where(sql`${t.authorKind} = 'ai' AND ${t.role} = 'assistant' AND ${t.status} = 'complete' AND NOT ${t.hidden}`),
    index('message_agent_id_idx').on(t.agentId),
    check('message_author_kind_check', sql`${t.authorKind} in ('user','ai')`),
    check('message_role_check', sql`${t.role} in ('user','assistant')`),
    check('message_content_type_check', sql`${t.contentType} in ('text')`),
    check('message_status_check', sql`${t.status} in ('pending','streaming','complete','error')`),
  ],
);

// ── 8. message_revision ────────────────────────────────────────
export const messageRevision = pgTable(
  'message_revision',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id').notNull().references(() => message.id, { onDelete: 'cascade' }),
    revisionSeq: integer('revision_seq').notNull(),
    contentBefore: text('content_before').notNull(),
    editedAt: timestamp('edited_at', { withTimezone: true }).notNull(),
    editedBy: text('edited_by').notNull().default('user'),
  },
  (t) => [
    uniqueIndex('message_revision_uq').on(t.messageId, t.revisionSeq),
    check('message_revision_edited_by_check', sql`${t.editedBy} in ('user','ai')`),
  ],
);

// ── 9. generation ──────────────────────────────────────────────
export const generation = pgTable(
  'generation',
  {
    contextTranscript: jsonb('context_transcript'),
    contextIndexed: boolean('context_indexed').notNull().default(false),
    contextEpochId: text('context_epoch_id'),
    contextIsWakeup: boolean('context_is_wakeup').notNull().default(false),
    contextIsSharedReading: boolean('context_is_shared_reading').notNull().default(false),
    contextIsMaintenance: boolean('context_is_maintenance').notNull().default(false),
    contextHasRecall: boolean('context_has_recall').notNull().default(false),
    contextCompacted: boolean('context_compacted').notNull().default(false),
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull().references(() => conversation.id, { onDelete: 'cascade' }),
    agentId: text('agent_id').references(() => aiActor.id, { onDelete: 'set null' }),
    runtimeConfigId: text('runtime_config_id').references(() => runtimeConfig.id, { onDelete: 'set null' }),
    runtimeSnapshot: jsonb('runtime_snapshot').notNull(),
    systemPromptSnapshot: text('system_prompt_snapshot').notNull(),
    status: text('status').notNull().default('pending'),
    parentGenerationId: text('parent_generation_id').references((): AnyPgColumn => generation.id, { onDelete: 'set null' }),
    errorCode: text('error_code'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('generation_conversation_created_at_idx').on(t.conversationId, t.createdAt),
    index('generation_context_epoch_idx').on(t.conversationId, t.contextEpochId, t.createdAt, t.id)
      .where(sql`${t.contextIndexed}`),
    index('generation_context_unindexed_idx').on(t.conversationId, t.id).where(sql`NOT ${t.contextIndexed}`),
    index('generation_context_backfill_idx').on(t.id).where(sql`NOT ${t.contextIndexed}`),
    index('generation_context_compacted_idx')
      .on(t.conversationId, sql`coalesce(nullif(btrim(${t.contextEpochId}), ''), '__initial__')`, t.createdAt, t.id)
      .where(sql`${t.contextIndexed} AND ${t.contextCompacted}`),
    index('generation_context_recall_idx')
      .on(t.conversationId, sql`coalesce(nullif(btrim(${t.contextEpochId}), ''), '__initial__')`, t.createdAt, t.id)
      .where(sql`${t.contextIndexed} AND ${t.contextHasRecall} AND NOT ${t.contextIsMaintenance} AND ${t.status} = 'completed'`),
    index('generation_context_synthetic_idx')
      .on(t.conversationId, sql`coalesce(${t.contextEpochId}, '')`, t.id)
      .where(sql`${t.contextIndexed} AND (${t.contextIsWakeup} OR ${t.contextIsSharedReading})`),
    index('generation_status_idx').on(t.status),
    index('generation_agent_id_idx').on(t.agentId),
    index('generation_runtime_config_id_idx').on(t.runtimeConfigId),
    // 数据库级 single active Generation 防线：唯一约束冲突映射 409（第二关 §7.1 / 第三关 §6.1）
    uniqueIndex('generation_single_active_idx').on(t.conversationId).where(
      sql`${t.status} in ('pending','running','streaming')`,
    ),
    check('generation_status_check', sql`${t.status} in ('pending','running','streaming','completed','failed','aborted')`),
  ],
);

// ── 10. generation_message_link ────────────────────────────────
export const generationMessageLink = pgTable(
  'generation_message_link',
  {
    id: text('id').primaryKey(),
    generationId: text('generation_id').notNull().references(() => generation.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull().references(() => message.id, { onDelete: 'cascade' }),
    direction: text('direction').notNull(),
    seqInGeneration: integer('seq_in_generation').notNull(),
    isTrigger: boolean('is_trigger').notNull().default(false),
    roleSnapshot: text('role_snapshot').notNull(),
    contentSnapshot: text('content_snapshot').notNull(),
  },
  (t) => [
    uniqueIndex('generation_message_link_message_uq').on(t.generationId, t.messageId),
    uniqueIndex('generation_message_link_seq_uq').on(t.generationId, t.direction, t.seqInGeneration),
    index('generation_message_link_message_id_idx').on(t.messageId),
    index('generation_message_trigger_message_idx').on(t.messageId, t.generationId).where(sql`${t.isTrigger}`),
    index('generation_message_trigger_generation_idx').on(t.generationId, t.messageId).where(sql`${t.isTrigger}`),
    check('generation_message_link_direction_check', sql`${t.direction} in ('input','output')`),
  ],
);

// ── 11. generation_usage ───────────────────────────────────────
export const generationUsage = pgTable(
  'generation_usage',
  {
    generationId: text('generation_id').primaryKey().references(() => generation.id, { onDelete: 'cascade' }),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    totalTokens: integer('total_tokens'),
    reasoningTokens: integer('reasoning_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheCreationTokens: integer('cache_creation_tokens'),
    costAmount: text('cost_amount'),
    costCurrency: text('cost_currency').default('USD'),
    provider: text('provider'),
    credits: text('credits'),
    runtimeElapsedMs: integer('runtime_elapsed_ms'),
    contextUsagePercent: doublePrecision('context_usage_percent'),
    usageProvenance: jsonb('usage_provenance'),
    accuracy: text('accuracy').notNull().default('official'),
    derivedFields: jsonb('derived_fields').notNull().default(sql`'[]'::jsonb`),
    estimatedFields: jsonb('estimated_fields').notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('generation_usage_accuracy_check', sql`${t.accuracy} in ('official','estimated','unavailable')`),
  ],
);

// ── 12. provider_connection ────────────────────────────────────
export const providerConnection = pgTable(
  'provider_connection',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    name: text('name').notNull(),
    baseUrl: text('base_url'),
    apiKeyCiphertext: bytea('api_key_ciphertext').notNull(),
    keyRef: text('key_ref'),
    status: text('status').notNull().default('untested'),
    enabled: integer('enabled').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('provider_connection_provider_check', sql`${t.provider} in ('openrouter','glm','deepseek','openai-compatible','elevenlabs','fish-audio')`),
    check('provider_connection_status_check', sql`${t.status} in ('untested','ok','error')`),
    check('provider_connection_enabled_check', sql`${t.enabled} in (0,1)`),
  ],
);

// ── 13. provider_model ─────────────────────────────────────────
export const providerModel = pgTable(
  'provider_model',
  {
    id: text('id').primaryKey(),
    providerConnectionId: text('provider_connection_id').notNull().references(() => providerConnection.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    /**
     * Gate 1（v0.2）：模型发现兼容字段。字段可空 / 空数组 = "未声明" → 按不支持处理；
     * **不猜测**——Provider 未提供的能力字段一律 NULL / []，不得伪造（任务书 §2.1 / Gate 0 D1）。
     * model_id 必须原样保存，display_name 仅用于展示（不得用显示名代替上游 ID）。
     */
    displayName: text('display_name'),
    contextLength: integer('context_length'),
    inputModalities: jsonb('input_modalities').notNull().default(sql`'[]'::jsonb`),
    outputModalities: jsonb('output_modalities').notNull().default(sql`'[]'::jsonb`),
    supportedParameters: jsonb('supported_parameters').notNull().default(sql`'[]'::jsonb`),
    pricing: jsonb('pricing'),
    rawMetadata: jsonb('raw_metadata'),
    /** 可用性（软标记，不硬删）：上游某次刷新不再返回 → available=0；被 runtime_config 引用的 model_id 也不得 DELETE。 */
    available: integer('available').notNull().default(1),
    /** 上次在成功刷新中观测到该模型的时间（Gate 0 D1：空库/旧库升级回填 = fetched_at）。 */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    supportsStreaming: integer('supports_streaming').notNull().default(1),
    supportsTools: integer('supports_tools').notNull().default(0),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('provider_model_uq').on(t.providerConnectionId, t.modelId),
    index('provider_model_connection_available_idx').on(t.providerConnectionId, t.available),
    check('provider_model_supports_streaming_check', sql`${t.supportsStreaming} in (0,1)`),
    check('provider_model_supports_tools_check', sql`${t.supportsTools} in (0,1)`),
    check('provider_model_available_check', sql`${t.available} in (0,1)`),
  ],
);

// ── 14. runtime_config ─────────────────────────────────────────
export const runtimeConfig = pgTable(
  'runtime_config',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id').notNull().references(() => aiActor.id, { onDelete: 'cascade' }),
    runtimeType: text('runtime_type').notNull(),
    providerConnectionId: text('provider_connection_id').references(() => providerConnection.id, { onDelete: 'set null' }),
    externalRuntimeConfigId: text('external_runtime_config_id').references(() => externalRuntimeConfig.id, { onDelete: 'set null' }),
    model: text('model').notNull(),
    params: jsonb('params').notNull().default(sql`'{}'::jsonb`),
    capabilities: jsonb('capabilities').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('runtime_config_agent_id_uq').on(t.agentId),
    check('runtime_config_runtime_type_check', sql`${t.runtimeType} in ('openrouter','glm','external','deepseek','openai-compatible','elevenlabs','fish-audio','kiro-cli')`),
  ],
);

// ── 15. tool_call ──────────────────────────────────────────────
export const toolCall = pgTable(
  'tool_call',
  {
    modelResult: text('model_result'),
    id: text('id').primaryKey(),
    generationId: text('generation_id').notNull().references(() => generation.id, { onDelete: 'cascade' }),
    callSeq: integer('call_seq').notNull(),
    toolName: text('tool_name').notNull(),
    toolKind: text('tool_kind').notNull(),
    mcpServerId: text('mcp_server_id').references(() => mcpServer.id, { onDelete: 'set null' }),
    arguments: jsonb('arguments').notNull().default(sql`'{}'::jsonb`),
    result: jsonb('result'),
    errorCode: text('error_code'),
    errorDetail: jsonb('error_detail'),
    status: text('status').notNull().default('pending'),
    idempotencyKey: text('idempotency_key'),
    parentCallId: text('parent_call_id').references((): AnyPgColumn => toolCall.id, { onDelete: 'set null' }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('tool_call_generation_seq_uq').on(t.generationId, t.callSeq),
    index('tool_call_mcp_server_id_idx').on(t.mcpServerId),
    index('tool_call_status_idx').on(t.status),
    check('tool_call_tool_kind_check', sql`${t.toolKind} in ('mcp','builtin','external')`),
    check('tool_call_status_check', sql`${t.status} in ('pending','running','completed','failed','cancelled')`),
  ],
);

// ── 16. mcp_server ─────────────────────────────────────────────
export const mcpServer = pgTable(
  'mcp_server',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    url: text('url').notNull(),
    transport: text('transport').notNull().default('streamable-http'),
    authType: text('auth_type').notNull().default('none'),
    authTokenRef: text('auth_token_ref'),
    /** 6.4：真实 MCP auth token 密文（BYTEA，5.7/6.3 同模式；auth_type=none 时为 NULL）；key_ref 指向本行不可变版本。 */
    authTokenCiphertext: bytea('auth_token_ciphertext'),
    cachedTools: jsonb('cached_tools'),
    status: text('status').notNull().default('disconnected'),
    enabled: integer('enabled').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('mcp_server_name_uq').on(t.name),
    check('mcp_server_transport_check', sql`${t.transport} in ('streamable-http','sse','stdio')`),
    check('mcp_server_auth_type_check', sql`${t.authType} in ('none','bearer','oauth')`),
    check('mcp_server_status_check', sql`${t.status} in ('disconnected','connected','error')`),
    check('mcp_server_enabled_check', sql`${t.enabled} in (0,1)`),
  ],
);

// ── 17. agent_mcp_link ─────────────────────────────────────────
export const agentMcpLink = pgTable(
  'agent_mcp_link',
  {
    agentId: text('agent_id').notNull().references(() => aiActor.id, { onDelete: 'cascade' }),
    mcpServerId: text('mcp_server_id').notNull().references(() => mcpServer.id, { onDelete: 'cascade' }),
    enabled: integer('enabled').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('agent_mcp_link_uq').on(t.agentId, t.mcpServerId),
    check('agent_mcp_link_enabled_check', sql`${t.enabled} in (0,1)`),
  ],
);

// ── 18. search_provider_config ─────────────────────────────────
export const searchProviderConfig = pgTable(
  'search_provider_config',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    name: text('name').notNull(),
    apiKeyRef: text('api_key_ref').notNull(),
    /** 6.3：真实 Key 密文（BYTEA，5.7 provider_connection 同模式）；key_ref 指向本行不可变版本。 */
    apiKeyCiphertext: bytea('api_key_ciphertext').notNull(),
    defaultMaxResults: integer('default_max_results').notNull().default(5),
    status: text('status').notNull().default('untested'),
    enabled: integer('enabled').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('search_provider_config_provider_check', sql`${t.provider} in ('tavily')`),
    check('search_provider_config_status_check', sql`${t.status} in ('untested','ok','error')`),
    check('search_provider_config_enabled_check', sql`${t.enabled} in (0,1)`),
  ],
);

// ── 19. external_runtime_config ────────────────────────────────
export const externalRuntimeConfig = pgTable(
  'external_runtime_config',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    baseUrl: text('base_url').notNull(),
    authTokenRef: text('auth_token_ref').notNull(),
    /** 7.3：真实 external auth token 密文（BYTEA，5.7/6.3/6.4 同模式；auth_token_ref 指向本行不可变版本）。 */
    authTokenCiphertext: bytea('auth_token_ciphertext'),
    capabilities: jsonb('capabilities').notNull().default(sql`'{}'::jsonb`),
    status: text('status').notNull().default('unknown'),
    enabled: integer('enabled').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('external_runtime_config_name_uq').on(t.name),
    check('external_runtime_config_status_check', sql`${t.status} in ('unknown','ok','error')`),
    check('external_runtime_config_enabled_check', sql`${t.enabled} in (0,1)`),
  ],
);

// ── 20. audit_log ──────────────────────────────────────────────
export const auditLog = pgTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    actor: text('actor').notNull(),
    actorAgentId: text('actor_agent_id').references(() => aiActor.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    requestId: text('request_id'),
    ip: text('ip'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('audit_log_created_at_idx').on(t.createdAt),
    index('audit_log_target_idx').on(t.targetType, t.targetId),
    index('audit_log_actor_idx').on(t.actor),
    check('audit_log_actor_check', sql`${t.actor} in ('user','ai','system')`),
  ],
);

// ── 21. settings ───────────────────────────────────────────────
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  description: text('description'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

// ── 22. generation_event ───────────────────────────────────────
export const generationEvent = pgTable(
  'generation_event',
  {
    id: text('id').primaryKey(),
    generationId: text('generation_id').notNull().references(() => generation.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    // UNIQUE(generation_id, seq) 即断线重放所需索引（第二关 §7.1）
    uniqueIndex('generation_event_seq_uq').on(t.generationId, t.seq),
  ],
);

// ── 23. idempotency_record ─────────────────────────────────────
export const idempotencyRecord = pgTable(
  'idempotency_record',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseSnapshot: jsonb('response_snapshot'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('idempotency_record_scope_key_uq').on(t.scope, t.idempotencyKey),
    index('idempotency_record_expires_at_idx').on(t.expiresAt),
  ],
);

// ── 24. attachment_asset（v0.2 Gate 3）──────────────────────────
// 可复用、可鉴权的二进制资源。storage_key 服务端随机不可预测；original_name 仅展示；
// sha256 非唯一（不同用户/权限域不得因去重泄漏「文件已存在」，Gate 0 D3）。
export const attachmentAsset = pgTable(
  'attachment_asset',
  {
    id: text('id').primaryKey(),
    /** Gate 8：附件所有权；历史无账号数据可为 null，但所有正式读写均 fail-closed。 */
    ownerUserId: text('owner_user_id').references((): AnyPgColumn => userAccount.id, { onDelete: 'restrict' }),
    storageKey: text('storage_key').notNull(),
    originalName: text('original_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('uploaded'),
    metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('attachment_asset_storage_key_uq').on(t.storageKey),
    index('attachment_asset_owner_user_id_idx').on(t.ownerUserId),
    index('attachment_asset_status_idx').on(t.status),
    index('attachment_asset_sha256_idx').on(t.sha256),
    check('attachment_asset_size_bytes_check', sql`${t.sizeBytes} > 0`),
    check(
      'attachment_asset_kind_check',
      sql`${t.kind} in ('image','audio','pdf','document','other')`,
    ),
    check(
      'attachment_asset_status_check',
      sql`${t.status} in ('uploaded','processing','pending_publish','ready','delete_pending','failed','deleted')`,
    ),
  ],
);

// ── 25. message_attachment（v0.2 Gate 3）────────────────────────
// 消息与附件多对多/顺序。删消息 → CASCADE；被消息引用的附件 → RESTRICT（只能软删）。
export const messageAttachment = pgTable(
  'message_attachment',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id').notNull().references(() => message.id, { onDelete: 'cascade' }),
    attachmentId: text('attachment_id').notNull().references(() => attachmentAsset.id, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    role: text('role').notNull().default('user'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('message_attachment_message_attachment_uq').on(t.messageId, t.attachmentId),
    uniqueIndex('message_attachment_message_ordinal_uq').on(t.messageId, t.ordinal),
    index('message_attachment_attachment_id_idx').on(t.attachmentId),
    check('message_attachment_role_check', sql`${t.role} in ('user','assistant')`),
  ],
);

// ── 26. attachment_derivative（v0.2 Gate 3）─────────────────────
// PDF 提取文本 / 缩略图 / 音频转写等派生物；每种派生每附件至多一条（uq）。
// 解析失败不影响原文件可下载：status='failed' + error_code。
export const attachmentDerivative = pgTable(
  'attachment_derivative',
  {
    id: text('id').primaryKey(),
    attachmentId: text('attachment_id').notNull().references(() => attachmentAsset.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('pending'),
    textContent: text('text_content'),
    storageKey: text('storage_key'),
    metadata: jsonb('metadata').notNull().default(sql`'{}'::jsonb`),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('attachment_derivative_uq').on(t.attachmentId, t.kind),
    index('attachment_derivative_status_idx').on(t.status),
    check(
      'attachment_derivative_kind_check',
      sql`${t.kind} in ('pdf_text','thumbnail','audio_transcript','audio_meta','image_meta')`,
    ),
    check(
      'attachment_derivative_status_check',
      sql`${t.status} in ('pending','processing','ready','failed')`,
    ),
  ],
);

// ── 27. generation_attachment_link（v0.2 Gate 3）────────────────
// 冻结本代实际使用的附件与校验和（同级快照，与 generation_message_link 语义对齐）。
// 被 Generation 引用（FK restrict）→ 附件不可物理删除，只可软删（历史可审计）。
export const generationAttachmentLink = pgTable(
  'generation_attachment_link',
  {
    id: text('id').primaryKey(),
    generationId: text('generation_id').notNull().references(() => generation.id, { onDelete: 'cascade' }),
    attachmentId: text('attachment_id').notNull().references(() => attachmentAsset.id, { onDelete: 'restrict' }),
    direction: text('direction').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('generation_attachment_link_uq').on(t.generationId, t.attachmentId, t.direction),
    index('generation_attachment_link_attachment_id_idx').on(t.attachmentId),
    check('generation_attachment_link_direction_check', sql`${t.direction} in ('input','output')`),
  ],
);

// ── 28. user_account（v0.2 Gate 6 §8.3 单用户账号）──────────────
// 单用户系统：只保留一个云端账号，不开放注册/邀请/团队。密码经抗暴力哈希
// （Node crypto.scrypt，带随机 salt）；恢复码只保存哈希（一次性）。新设备登录无需重设密码。
export const userAccount = pgTable(
  'user_account',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    /** 密码哈希（scrypt 派生；格式 `scrypt$N$r$p$salthex$hashhex`，见 src/auth/password.ts）。 */
    passwordHash: text('password_hash').notNull(),
    /** scrypt 派生参数（算法版本控制；未来升级算法用）。 */
    passwordAlgorithm: text('password_algorithm').notNull().default('scrypt'),
    /** 一次性恢复码哈希（SHA-256）；使用后清空 → 不可复用。 */
    recoveryCodeHash: text('recovery_code_hash'),
    recoveryCreatedAt: timestamp('recovery_created_at', { withTimezone: true }),
    /** Gate 7.5：本人头像仅引用既有 avatar_asset，不复制图片字节。 */
    avatarAssetId: text('avatar_asset_id').references(() => avatarAsset.id, { onDelete: 'restrict' }),
    avatarUpdatedAt: timestamp('avatar_updated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('user_account_username_uq').on(t.username),
    // 单用户 DB 级 singleton：常量表达式 partial unique index → 最多一行（防公开 setup 并发抢占；
    // 第二行 INSERT 触发 23505，路由映射 409 account_already_exists）。
    uniqueIndex('user_account_singleton_idx').on(sql`(true)`),
    index('user_account_avatar_asset_id_idx').on(t.avatarAssetId),
  ],
);

// ── 29. device_session（v0.2 Gate 6 §8.3 长期设备会话）────────────
// 登录签发随机 token（仅下发一次），服务端只保存 SHA-256 哈希。HttpOnly cookie 持有 token，
// 不进入 localStorage。撤销 = 软删（revoked_at tombstone），使已撤销设备下一次 API/refresh 立即 401。
export const deviceSession = pgTable(
  'device_session',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => userAccount.id, { onDelete: 'cascade' }),
    /** SHA-256(token)（hex）。token 本身只出现在下发时的 Set-Cookie，不落库/日志/SSE。 */
    tokenHash: text('token_hash').notNull(),
    label: text('label').notNull().default(''),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** 撤销时间（tombstone）。NULL = 未撤销。 */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('device_session_token_hash_uq').on(t.tokenHash),
    index('device_session_user_id_idx').on(t.userId),
    index('device_session_expires_idx').on(t.expiresAt),
  ],
);

// ── 30. user_preferences（v0.2 Gate 6 §8.4 共享偏好）──────────────
// 跨设备同步的主题/背景/字体/可见模型/Spark 开关等。version 单调递增 + ETag
// 防覆盖（If-Match 冲突 → 409 version_conflict）。后端 DB 为唯一真相源。
export const userPreferences = pgTable(
  'user_preferences',
  {
    userId: text('user_id').primaryKey().references(() => userAccount.id, { onDelete: 'cascade' }),
    data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('user_preferences_version_check', sql`${t.version} > 0`),
  ],
);

// ── 31. sync_tombstone（v0.2 Gate 6 §8.4 增量删除 tombstone）─────
// 硬删除的同步实体（MCP / Provider / External Runtime / Search 等）行已消失，sync/changes
// 无法再查询到 → 删除时写一行 tombstone，增量协议返回 deleted IDs，另一设备据此收敛本地删除。
// Codex 复审 P1-2：replace-by-id + deletion 必须正确收敛。
export const syncTombstone = pgTable(
  'sync_tombstone',
  {
    id: text('id').primaryKey(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('sync_tombstone_deleted_at_idx').on(t.deletedAt),
    index('sync_tombstone_entity_idx').on(t.entityType, t.entityId),
    // 幂等 record（ON CONFLICT target）：同实体重复删除记录更新 deleted_at，不重复。
    uniqueIndex('sync_tombstone_entity_uq').on(t.entityType, t.entityId),
  ],
);

// ── 32. cc_session_binding（v0.2 Gate 7）────────────────────────
// Yanlan conversation 当前 Claude Code session 映射。session id 仅由官方 system/init 捕获；
// processId 是 worker opaque run id，不信任为 OS PID。Yanlan DB 仍是聊天历史事实源。
export const ccSessionBinding = pgTable(
  'cc_session_binding',
  {
    contextEpochId: text('context_epoch_id'),
    conversationId: text('conversation_id').primaryKey().references(() => conversation.id, { onDelete: 'cascade' }),
    ccSessionId: text('cc_session_id'),
    processId: text('process_id'),
    configHash: text('config_hash').notNull(),
    status: text('status').notNull().default('new'),
    activeGenerationId: text('active_generation_id').references(() => generation.id, { onDelete: 'set null' }),
    forkedFromConversationId: text('forked_from_conversation_id').references(() => conversation.id, { onDelete: 'set null' }),
    forkedFromSessionId: text('forked_from_session_id'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('cc_session_binding_session_uq').on(t.ccSessionId),
    uniqueIndex('cc_session_binding_active_generation_uq').on(t.activeGenerationId),
    check('cc_session_binding_status_check', sql`${t.status} in ('new','idle','running','rotating','interrupted','error')`),
  ],
);

// ── 33. cc_generation_run（v0.2 Gate 7）─────────────────────────
// 每 Generation 的 requested/captured session 与 worker run 审计。绝不读取/拼接 Claude JSONL/parentUuid。
export const ccGenerationRun = pgTable(
  'cc_generation_run',
  {
    generationId: text('generation_id').primaryKey().references(() => generation.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull().references(() => conversation.id, { onDelete: 'cascade' }),
    sessionMode: text('session_mode').notNull(),
    requestedSessionId: text('requested_session_id'),
    capturedSessionId: text('captured_session_id'),
    forkedFromSessionId: text('forked_from_session_id'),
    processId: text('process_id'),
    configHash: text('config_hash').notNull(),
    status: text('status').notNull().default('planned'),
    errorCode: text('error_code'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('cc_generation_run_conversation_created_idx').on(t.conversationId, t.createdAt),
    index('cc_generation_run_captured_session_idx').on(t.capturedSessionId),
    index('cc_generation_run_requested_resume_idx').on(t.requestedSessionId, t.generationId)
      .where(sql`${t.sessionMode} = 'resume'`),
    index('cc_generation_run_active_conversation_idx').on(t.conversationId, t.generationId)
      .where(sql`${t.status} IN ('planned','running')`),
    check('cc_generation_run_session_mode_check', sql`${t.sessionMode} in ('new','resume','fork')`),
    check('cc_generation_run_status_check', sql`${t.status} in ('planned','running','completed','failed','aborted','interrupted')`),
  ],
);

// ── 34. kiro_session_binding（P1：与 cc_session_binding 严格隔离）──────
export const kiroSessionBinding = pgTable(
  'kiro_session_binding',
  {
    conversationId: text('conversation_id').primaryKey().references(() => conversation.id, { onDelete: 'cascade' }),
    kiroSessionId: text('kiro_session_id'),
    cwd: text('cwd').notNull(),
    configHash: text('config_hash').notNull(),
    contextEpochId: text('context_epoch_id'),
    lastMessageId: text('last_message_id'),
    status: text('status').notNull().default('new'),
    activeGenerationId: text('active_generation_id').references(() => generation.id, { onDelete: 'set null' }),
    processId: integer('process_id'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('kiro_session_binding_session_uq').on(t.kiroSessionId).where(sql`${t.kiroSessionId} IS NOT NULL`),
    uniqueIndex('kiro_session_binding_active_generation_uq').on(t.activeGenerationId).where(sql`${t.activeGenerationId} IS NOT NULL`),
    check('kiro_session_binding_status_check', sql`${t.status} in ('new','idle','busy','invalidated','failed')`),
  ],
);

// ── 35. kiro_generation_run（P1：与 cc_generation_run 严格隔离）────────
export const kiroGenerationRun = pgTable(
  'kiro_generation_run',
  {
    generationId: text('generation_id').primaryKey().references(() => generation.id, { onDelete: 'cascade' }),
    conversationId: text('conversation_id').notNull().references(() => conversation.id, { onDelete: 'cascade' }),
    sessionMode: text('session_mode').notNull(),
    requestedSessionId: text('requested_session_id'),
    resolvedSessionId: text('resolved_session_id'),
    configHash: text('config_hash').notNull(),
    status: text('status').notNull().default('planned'),
    errorCode: text('error_code'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('kiro_generation_run_conversation_created_idx').on(t.conversationId, t.createdAt),
    index('kiro_generation_run_resolved_session_idx').on(t.resolvedSessionId, t.generationId)
      .where(sql`${t.resolvedSessionId} IS NOT NULL`),
    check('kiro_generation_run_session_mode_check', sql`${t.sessionMode} in ('new','load','reuse')`),
    check('kiro_generation_run_status_check', sql`${t.status} in ('planned','running','completed','failed','aborted')`),
  ],
);

// v0.3: additive managed memory tables. Raw SQL migrations preserve historical bytes.
export const agentSettingsV03 = pgTable('agent_settings_v03', {
  agentId: text('agent_id').primaryKey(),
  config: jsonb('config').notNull().default(sql`'{"memory":"off","tools":{}}'::jsonb`),
  updatedAt: timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[foreignKey({name:'agent_settings_v03_agent_id_fkey',columns:[t.agentId],foreignColumns:[aiActor.id]}).onDelete('cascade')]);
export const managedMemory = pgTable('managed_memory', {
  id:text('id').primaryKey(),agentId:text('agent_id').notNull(),
  lifecycleState:text('lifecycle_state').notNull().default('active'),
  version:integer('version').notNull().default(1),appendEpoch:integer('append_epoch').notNull().default(0),
  space:text('space').notNull(),section:text('section').notNull(),type:text('type').notNull(),title:text('title').notNull(),content:text('content').notNull().default(''),keywords:jsonb('keywords').notNull().default(sql`'[]'::jsonb`),readPolicy:text('read_policy').notNull(),fixedSlot:text('fixed_slot'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),deletedAt:timestamp('deleted_at',{withTimezone:true}),
},t=>[foreignKey({name:'managed_memory_agent_id_fkey',columns:[t.agentId],foreignColumns:[aiActor.id]}).onDelete('restrict'),unique('managed_memory_agent_id_fixed_slot_key').on(t.agentId,t.fixedSlot),unique('managed_memory_id_agent_id_key').on(t.id,t.agentId),index('managed_memory_agent').on(t.agentId,t.updatedAt),check('managed_memory_lifecycle_state_check',sql`${t.lifecycleState} in ('active','superseded')`),check('memory_important_lifecycle_check',sql`${t.lifecycleState}='active' OR (${t.fixedSlot} IS NULL AND NOT(${t.section}='INTIMACY' AND ${t.keywords} @> '["__yanlan_intimacy_preferences"]'::jsonb))`),check('managed_memory_space_check',sql`${t.space} in ('LINK','EXISTENCE','DAILY')`),check('managed_memory_section_check',sql`${t.section} in ('AI_PROFILE','USER_PROFILE','ANNIVERSARIES','AGREEMENTS','INTIMACY','AI_OPINIONS','USER_OPINIONS','DAILY')`),check('managed_memory_type_check',sql`${t.type} in ('NORMAL','OPINION')`),check('managed_memory_read_policy_check',sql`${t.readPolicy} in ('ALWAYS','RECALL','MANUAL')`),check('managed_memory_check',sql`${t.fixedSlot} is null or (${t.fixedSlot}=${t.section} and ${t.readPolicy}='ALWAYS' and ${t.type}='NORMAL')`),check('managed_memory_check1',sql`${t.readPolicy}<>'RECALL' or jsonb_array_length(${t.keywords})>0`)]);
export const memoryAppendV03=pgTable('memory_append_v03',{appendEpoch:integer('append_epoch').notNull().default(0),id:text('id').primaryKey(),memoryId:text('memory_id').notNull(),content:text('content').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),deletedAt:timestamp('deleted_at',{withTimezone:true}),supersededBy:text('superseded_by'),originalAppendId:text('original_append_id')},t=>[foreignKey({name:'memory_append_v03_memory_id_fkey',columns:[t.memoryId],foreignColumns:[managedMemory.id]}).onDelete('restrict'),index('memory_append_live_idx').on(t.memoryId,t.appendEpoch,t.createdAt,t.id).where(sql`${t.deletedAt} IS NULL`)]);
export const memoryToolReadBasisV1=pgTable('memory_tool_read_basis_v1',{
  scopeKey:text('scope_key').notNull(),
  generationId:text('generation_id').notNull(),
  conversationId:text('conversation_id').notNull(),
  agentId:text('agent_id').notNull(),
  entityKind:text('entity_kind').notNull(),
  entityId:text('entity_id').notNull(),
  readVersion:integer('read_version').notNull(),
  appendEpoch:integer('append_epoch').notNull().default(0),
  contentHash:text('content_hash').notNull(),
  snapshot:jsonb('snapshot').notNull(),
  complete:boolean('complete').notNull().default(true),
  sourceToolCallId:text('source_tool_call_id'),
  updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[primaryKey({columns:[t.scopeKey,t.entityKind,t.entityId]}),index('memory_tool_read_basis_gen_idx').on(t.generationId),index('memory_tool_read_basis_updated_idx').on(t.updatedAt),check('memory_tool_read_basis_v1_entity_kind_check',sql`${t.entityKind} in ('memory','social_person','social_event','memory_todo')`)]);
export const memoryToolIdempotencyV1=pgTable('memory_tool_idempotency_v1',{
  agentId:text('agent_id').notNull(),
  operationKey:text('operation_key').notNull(),
  requestHash:text('request_hash').notNull(),
  toolName:text('tool_name').notNull(),
  response:jsonb('response').notNull(),
  createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[primaryKey({columns:[t.agentId,t.operationKey]}),index('memory_tool_idempotency_created_idx').on(t.createdAt)]);
export const memoryRevisionV03=pgTable('memory_revision_v03',{id:text('id').primaryKey(),memoryId:text('memory_id').notNull(),oldContent:text('old_content').notNull(),newContent:text('new_content').notNull(),reason:text('reason').notNull(),source:text('source').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()},t=>[foreignKey({name:'memory_revision_v03_memory_id_fkey',columns:[t.memoryId],foreignColumns:[managedMemory.id]}).onDelete('restrict'),check('memory_revision_v03_reason_check',sql`length(trim(${t.reason}))>0`)]);
export const memoryMutationV03=pgTable('memory_mutation_v03',{id:text('id').primaryKey(),agentId:text('agent_id').notNull(),memoryId:text('memory_id').notNull(),action:text('action').notNull(),beforeState:jsonb('before_state').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()},t=>[foreignKey({name:'memory_mutation_v03_agent_id_fkey',columns:[t.agentId],foreignColumns:[aiActor.id]}).onDelete('restrict')]);
export const socialPersonV03=pgTable('social_person_v03',{version:integer('version').notNull().default(1),id:text('id').primaryKey(),agentId:text('agent_id').notNull(),owner:text('owner').notNull(),data:jsonb('data').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),deletedAt:timestamp('deleted_at',{withTimezone:true})},t=>[foreignKey({name:'social_person_v03_agent_id_fkey',columns:[t.agentId],foreignColumns:[aiActor.id]}).onDelete('restrict'),unique('social_person_v03_id_agent_id_key').on(t.id,t.agentId),check('social_person_v03_owner_check',sql`${t.owner} in ('ASSISTANT','USER')`)]);
export const socialEventV03=pgTable('social_event_v03',{version:integer('version').notNull().default(1),id:text('id').primaryKey(),agentId:text('agent_id').notNull(),personId:text('person_id').notNull(),title:text('title').notNull(),content:text('content').notNull(),keywords:jsonb('keywords').notNull().default(sql`'[]'::jsonb`),occurredAt:bigint('occurred_at',{mode:'number'}),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),deletedAt:timestamp('deleted_at',{withTimezone:true})},t=>[foreignKey({name:'social_event_v03_agent_id_fkey',columns:[t.agentId],foreignColumns:[aiActor.id]}).onDelete('restrict'),foreignKey({name:'social_event_v03_person_id_agent_id_fkey',columns:[t.personId,t.agentId],foreignColumns:[socialPersonV03.id,socialPersonV03.agentId]}).onDelete('restrict')]);
export const mcpHeadersV03=pgTable('mcp_headers_v03',{serverId:text('server_id').primaryKey(),ciphertext:text('ciphertext').notNull(),names:jsonb('names').notNull(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()},t=>[foreignKey({name:'mcp_headers_v03_server_id_fkey',columns:[t.serverId],foreignColumns:[mcpServer.id]}).onDelete('cascade')]);
export const mcpOauthClientV1=pgTable('mcp_oauth_client_v1',{
  serverId:text('server_id').primaryKey().references(()=>mcpServer.id,{onDelete:'cascade'}),
  mode:text('mode').notNull(),
  providerProfile:text('provider_profile').notNull().default('generic'),
  clientId:text('client_id').notNull(),
  clientSecretCiphertext:text('client_secret_ciphertext'),
  scopes:jsonb('scopes').notNull().default(sql`'[]'::jsonb`),
  updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[
  check('mcp_oauth_client_v1_mode_check',sql`${t.mode} in ('dcr','preregistered_public','preregistered_confidential')`),
  check('mcp_oauth_client_v1_provider_profile_check',sql`${t.providerProfile} in ('generic','google_workspace')`),
]);
export const mcpOauthStateV1=pgTable('mcp_oauth_state_v1',{
  stateHash:text('state_hash').primaryKey(),
  serverId:text('server_id').notNull().references(()=>mcpServer.id,{onDelete:'cascade'}),
  userKey:text('user_key').notNull(),
  redirectUri:text('redirect_uri').notNull(),
  verifierCiphertext:text('verifier_ciphertext'),
  clientId:text('client_id').notNull(),
  authMode:text('auth_mode').notNull(),
  providerProfile:text('provider_profile').notNull().default('generic'),
  tokenEndpointAuthMethod:text('token_endpoint_auth_method').notNull().default('none'),
  tokenEndpoint:text('token_endpoint').notNull(),
  revocationEndpoint:text('revocation_endpoint'),
  issuer:text('issuer').notNull(),
  resource:text('resource').notNull(),
  scope:text('scope'),
  enabledAtStart:integer('enabled_at_start').notNull(),
  status:text('status').notNull().default('pending'),
  codeHash:text('code_hash'),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),
  consumedAt:timestamp('consumed_at',{withTimezone:true}),
  completedAt:timestamp('completed_at',{withTimezone:true}),
  createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[
  index('mcp_oauth_state_v1_server_idx').on(t.serverId),
  index('mcp_oauth_state_v1_expires_idx').on(t.expiresAt),
  check('mcp_oauth_state_v1_auth_mode_check',sql`${t.authMode} IN ('dcr','preregistered_public','preregistered_confidential')`),
  check('mcp_oauth_state_v1_provider_profile_check',sql`${t.providerProfile} IN ('generic','google_workspace')`),
  check('mcp_oauth_state_v1_auth_method_check',sql`${t.tokenEndpointAuthMethod} IN ('none','client_secret_post','client_secret_basic')`),
  check('mcp_oauth_state_v1_status_check',sql`${t.status} IN ('pending','processing','completed','failed')`),
]);

// Account-scoped foreground usage; range union prevents duplicate device/tab counting.
const usageRanges = customType<{data:string}>({dataType:()=> 'int8multirange'});
export const userUsageDaily = pgTable('user_usage_daily',{
 userId:text('user_id').notNull().references(()=>userAccount.id,{onDelete:'cascade'}),
 utcDay:date('utc_day').notNull(), activeSeconds:usageRanges('active_seconds').notNull(),
},t=>[primaryKey({columns:[t.userId,t.utcDay]})]);

// Active response pointer only; revision and generation history remain immutable.
export const chatTurnSelection = pgTable('chat_turn_selection',{
 messageId:text('message_id').primaryKey().references(()=>message.id,{onDelete:'cascade'}),
 generationId:text('generation_id').notNull().references(()=>generation.id,{onDelete:'restrict'}),
 version:integer('version').notNull().default(1),
},t=>[check('chat_turn_selection_version_check',sql`${t.version}>0`)]);

// Unified Skills: immutable versioned documents, never executable filesystem paths.
export const skillPackageV1=pgTable('skill_package_v1',{
 id:text('id').primaryKey(),ownerUserId:text('owner_user_id').notNull().references(()=>userAccount.id,{onDelete:'restrict'}),
 name:text('name').notNull(),description:text('description').notNull(),version:text('version').notNull(),source:jsonb('source').notNull(),manifest:jsonb('manifest').notNull(),sizeBytes:integer('size_bytes').notNull(),
 enabled:boolean('enabled').notNull().default(true),deletedAt:timestamp('deleted_at',{withTimezone:true}),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[uniqueIndex('skill_package_live_name_uq').on(t.ownerUserId,t.name).where(sql`${t.deletedAt} IS NULL`),uniqueIndex('skill_package_live_hash_uq').on(t.ownerUserId,t.version).where(sql`${t.deletedAt} IS NULL`)]);
export const skillFileV1=pgTable('skill_file_v1',{
 skillId:text('skill_id').notNull().references(()=>skillPackageV1.id,{onDelete:'restrict'}),path:text('path').notNull(),bytes:bytea('bytes').notNull(),sha256:text('sha256').notNull(),readable:boolean('readable').notNull(),
},t=>[primaryKey({columns:[t.skillId,t.path]})]);
export const agentSkillV1=pgTable('agent_skill_v1',{
 agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),skillId:text('skill_id').notNull().references(()=>skillPackageV1.id,{onDelete:'restrict'}),enabled:boolean('enabled').notNull().default(false),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[primaryKey({columns:[t.agentId,t.skillId]})]);

// Internal maintenance data never forms a second user-visible conversation/history store.
export const contextEpochV1=pgTable('context_epoch_v1',{id:text('id').primaryKey(),conversationId:text('conversation_id').notNull().references(()=>conversation.id,{onDelete:'cascade'}),ordinal:integer('ordinal').notNull(),boundaryUserSeq:integer('boundary_user_seq').notNull(),basisGenerationIds:jsonb('basis_generation_ids').notNull(),basisMessageIds:jsonb('basis_message_ids').notNull(),memoryInitialization:jsonb('memory_initialization'),taskId:text('task_id').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()},t=>[unique('context_epoch_v1_conversation_id_ordinal_key').on(t.conversationId,t.ordinal),check('context_epoch_v1_ordinal_check',sql`${t.ordinal}>0`),check('context_epoch_v1_boundary_user_seq_check',sql`${t.boundaryUserSeq}>=0`)]);
export const rotationConfigV1=pgTable('rotation_config_v1',{messageInterval:integer('message_interval').notNull().default(130),agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'restrict'}),conversationId:text('conversation_id').references(()=>conversation.id,{onDelete:'set null'}),skillId:text('skill_id').references(()=>skillPackageV1.id,{onDelete:'restrict'}),enabled:boolean('enabled').notNull().default(false),autoEnabled:boolean('auto_enabled').notNull().default(false),autoObservation:jsonb('auto_observation'),bindingRevision:integer('binding_revision').notNull().default(1),midnightPrompt:text('midnight_prompt').notNull(),manualPrompt:text('manual_prompt').notNull(),nextTargetDay:date('next_target_day'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const rotationTaskV1=pgTable('rotation_task_v1',{id:text('id').primaryKey(),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'restrict'}),conversationId:text('conversation_id').notNull(),mode:text('mode').notNull(),triggerEpochKey:text('trigger_epoch_key'),targetDay:date('target_day'),status:text('status').notNull().default('queued'),stage:text('stage').notNull().default('queued'),attempts:integer('attempts').notNull().default(0),retryCount:integer('retry_count').notNull().default(0),leaseToken:text('lease_token'),snapshot:jsonb('snapshot').notNull(),rangeSnapshot:jsonb('range_snapshot'),finishSnapshot:jsonb('finish_snapshot'),cancelRequested:boolean('cancel_requested').notNull().default(false),retryAt:timestamp('retry_at',{withTimezone:true}),leaseUntil:timestamp('lease_until',{withTimezone:true}),epochId:text('epoch_id'),proposalSaved:boolean('proposal_saved').notNull().default(false),rotationSaved:boolean('rotation_saved').notNull().default(false),errorCode:text('error_code'),events:jsonb('events').notNull().default(sql`'[]'`),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),finishedAt:timestamp('finished_at',{withTimezone:true})},t=>[uniqueIndex('rotation_midnight_once_uq').on(t.agentId,t.conversationId,t.targetDay).where(sql`${t.mode}='midnight'`),uniqueIndex('rotation_running_conversation_uq').on(t.conversationId).where(sql`${t.status}='running'`),index('rotation_task_pending_idx').on(t.status,t.retryAt,t.createdAt),uniqueIndex('rotation_auto_epoch_once_uq').on(t.conversationId,t.triggerEpochKey).where(sql`${t.mode}='auto'`),check('rotation_auto_epoch_key_check',sql`${t.mode}<>'auto' or ${t.triggerEpochKey} is not null`),check('rotation_task_v1_mode_check',sql`${t.mode} in ('midnight','manual','auto')`),check('rotation_task_v1_status_check',sql`${t.status} in ('queued','waiting','running','retry_wait','completed','no_new_chat','failed','cancelled')`),check('rotation_task_v1_attempts_check',sql`${t.attempts} between 0 and 3`),check('rotation_task_v1_retry_count_check',sql`${t.retryCount} between 0 and 3`)]);
export const rotationPartV1=pgTable('rotation_part_v1',{id:text('id').primaryKey(),taskId:text('task_id').notNull().references(()=>rotationTaskV1.id,{onDelete:'restrict'}),ordinal:integer('ordinal').notNull(),phase:text('phase').notNull(),inputSnapshot:jsonb('input_snapshot').notNull(),sourceIds:jsonb('source_ids').notNull(),generationId:text('generation_id').references(()=>generation.id,{onDelete:'set null'}),result:jsonb('result'),status:text('status').notNull().default('queued'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()},t=>[unique('rotation_part_v1_task_id_ordinal_key').on(t.taskId,t.ordinal),check('rotation_part_v1_phase_check',sql`${t.phase} in ('chunk','final')`),check('rotation_part_v1_status_check',sql`${t.status} in ('queued','running','completed','failed')`)]);
export const memoryReviewV1=pgTable('memory_review_v1',{id:text('id').primaryKey(),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'restrict'}),conversationId:text('conversation_id').notNull(),taskId:text('task_id').notNull().references(()=>rotationTaskV1.id,{onDelete:'restrict'}),kind:text('kind').notNull(),targetId:text('target_id'),targetVersion:integer('target_version'),baseSnapshot:jsonb('base_snapshot'),payload:jsonb('payload').notNull(),sourceIds:jsonb('source_ids').notNull(),dedupeHash:text('dedupe_hash').notNull(),status:text('status').notNull().default('draft'),version:integer('version').notNull().default(1),appliedMemoryId:text('applied_memory_id'),audit:jsonb('audit').notNull().default(sql`'[]'`),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),reviewedAt:timestamp('reviewed_at',{withTimezone:true})},t=>[unique('memory_review_v1_agent_id_dedupe_hash_key').on(t.agentId,t.dedupeHash),index('memory_review_pending_idx').on(t.agentId,t.status,t.createdAt),check('memory_review_v1_kind_check',sql`${t.kind} in ('create','append','modify','delete')`),check('memory_review_v1_status_check',sql`${t.status} in ('draft','pending','approved','rejected')`),check('memory_review_v1_dedupe_hash_check',sql`${t.dedupeHash} ~ '^[a-f0-9]{64}$'`)]);

// Metadata-only, bounded diagnostics; independent of chat and memory history.
export const diagnosticErrorV1=pgTable('diagnostic_error_v1',{
 id:text('id').primaryKey(),ownerId:text('owner_id').notNull().references(()=>userAccount.id,{onDelete:'cascade'}),
 createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),event:jsonb('event').notNull(),
},t=>[index('diagnostic_error_owner_time_idx').on(t.ownerId,t.createdAt.desc()),check('diagnostic_error_event_check',sql`jsonb_typeof(${t.event})='object' AND octet_length(${t.event}::text)<=16384`)]);

// Wakeup plans remain soft-deleted; execution provenance survives conversation deletion.
export const wakeupPlanV1=pgTable('wakeup_plan_v1',{id:text('id').primaryKey(),ownerId:text('owner_id').notNull().references(()=>userAccount.id,{onDelete:'cascade'}),agentId:text('agent_id').notNull(),conversationId:text('conversation_id').notNull(),version:integer('version').notNull().default(1),config:jsonb('config').notNull(),enabled:boolean('enabled').notNull().default(false),deletedAt:timestamp('deleted_at',{withTimezone:true}),nextAt:timestamp('next_at',{withTimezone:true}),idleAnchor:timestamp('idle_anchor',{withTimezone:true}),idleUserSeq:integer('idle_user_seq').notNull().default(0),idleStopped:boolean('idle_stopped').notNull().default(false),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const wakeupRevisionV1=pgTable('wakeup_revision_v1',{planId:text('plan_id').notNull().references(()=>wakeupPlanV1.id),version:integer('version').notNull(),config:jsonb('config').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()},t=>[primaryKey({columns:[t.planId,t.version]})]);
export const wakeupRunV1=pgTable('wakeup_run_v1',{id:text('id').primaryKey(),planId:text('plan_id').notNull().references(()=>wakeupPlanV1.id),planVersion:integer('plan_version').notNull(),ownerId:text('owner_id').notNull().references(()=>userAccount.id,{onDelete:'cascade'}),agentId:text('agent_id').notNull(),conversationId:text('conversation_id').notNull(),source:text('source').notNull(),scheduledAt:timestamp('scheduled_at',{withTimezone:true}).notNull(),availableAt:timestamp('available_at',{withTimezone:true}).notNull(),deadline:timestamp('deadline',{withTimezone:true}).notNull(),config:jsonb('config').notNull(),status:text('status').notNull().default('queued'),cancelRequested:boolean('cancel_requested').notNull().default(false),testKey:text('test_key'),decision:text('decision'),reason:text('reason'),anchorUserSeq:integer('anchor_user_seq').notNull().default(0),generationId:text('generation_id').references(()=>generation.id,{onDelete:'set null'}),epochId:text('epoch_id'),leaseToken:text('lease_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),outboundStartedAt:timestamp('outbound_started_at',{withTimezone:true}),startedAt:timestamp('started_at',{withTimezone:true}),finishedAt:timestamp('finished_at',{withTimezone:true}),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow()}, t => [
  index('wakeup_run_time_predecessor_idx').on(t.conversationId, t.startedAt)
    .where(sql`${t.startedAt} IS NOT NULL AND ${t.status} IN ('running','sent','silent','failed','cancelled')`),
]);
export const wakeupConversationV1=pgTable('wakeup_conversation_v1',{conversationId:text('conversation_id').primaryKey(),pauseUntil:timestamp('pause_until',{withTimezone:true}),lastStartedAt:timestamp('last_started_at',{withTimezone:true})});

// TTS annotates existing assistant messages, never a second conversation/message store.
export const agentVoiceV1=pgTable('agent_voice_v1',{
 agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'cascade'}),connectionId:text('connection_id').references(()=>providerConnection.id),voiceId:text('voice_id').notNull().default(''),version:integer('version').notNull().default(1),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
});
export const voiceMessageV1=pgTable('voice_message_v1',{
 messageId:text('message_id').primaryKey().references(()=>message.id,{onDelete:'cascade'}),generationId:text('generation_id').notNull().references(()=>generation.id),rawText:text('raw_text').notNull().default(''),plainText:text('plain_text').notNull().default(''),segments:jsonb('segments').notNull().default([]),config:jsonb('config'),final:boolean('final').notNull().default(false),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
});
export const voiceJobV1=pgTable('voice_job_v1',{
 id:text('id').primaryKey(),messageId:text('message_id').notNull().references(()=>voiceMessageV1.messageId,{onDelete:'cascade'}),segmentIndex:integer('segment_index').notNull(),sourceText:text('source_text').notNull(),config:jsonb('config').notNull(),status:text('status').notNull().default('pending'),errorCode:text('error_code'),durationMs:integer('duration_ms'),sizeBytes:integer('size_bytes'),claimedAt:timestamp('claimed_at',{withTimezone:true}),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),finishedAt:timestamp('finished_at',{withTimezone:true}),
},t=>[check('voice_job_v1_status_check',sql`${t.status} IN ('pending','processing','ready','failed')`),index('voice_job_pending_idx').on(t.status,t.createdAt)]);
export const voicePreferencesV1=pgTable('voice_preferences_v1',{
 ownerId:text('owner_id').primaryKey().references(()=>userAccount.id,{onDelete:'cascade'}),selection:jsonb('selection'),version:integer('version').notNull().default(0),
});

// Smart memory v2 phase 2: optional derived state, not another memory/history store.
export const memoryFunctionModelV2=pgTable('memory_function_model_v2',{purpose:text('purpose').primaryKey(),selection:jsonb('selection'),version:integer('version').notNull().default(1),verifiedFingerprint:text('verified_fingerprint'),verifiedDimensions:integer('verified_dimensions'),verifiedAt:timestamp('verified_at',{withTimezone:true}),verifyStartedAt:timestamp('verify_started_at',{withTimezone:true}),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const memoryRetrievalConfigV2=pgTable('memory_retrieval_config_v2',{agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'cascade'}),version:integer('version').notNull().default(1),mode:text('mode').notNull().default('off'),consents:jsonb('consents').notNull().default(sql`'{}'`),dailyTokens:integer('daily_tokens').notNull().default(100000),dailyRequests:integer('daily_requests').notNull().default(100),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const memoryEmbeddingIndexV2=pgTable('memory_embedding_index_v2',{agentId:text('agent_id').notNull(),memoryId:text('memory_id').notNull(),memoryVersion:integer('memory_version').notNull(),appendEpoch:integer('append_epoch').notNull(),contentHash:text('content_hash').notNull(),fingerprint:text('fingerprint').notNull(),dimensions:integer('dimensions').notNull(),state:text('state').notNull(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()},t=>[primaryKey({columns:[t.agentId,t.memoryId]}),foreignKey({columns:[t.memoryId,t.agentId],foreignColumns:[managedMemory.id,managedMemory.agentId]}).onDelete('cascade')]);
export const memoryEmbeddingJobV2=pgTable('memory_embedding_job_v2',{agentId:text('agent_id').notNull(),memoryId:text('memory_id').notNull(),revision:integer('revision').notNull().default(1),status:text('status').notNull().default('queued'),attempts:integer('attempts').notNull().default(0),leaseToken:text('lease_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),outboundStartedAt:timestamp('outbound_started_at',{withTimezone:true}),errorCode:text('error_code'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()},t=>[primaryKey({columns:[t.agentId,t.memoryId]}),foreignKey({columns:[t.memoryId,t.agentId],foreignColumns:[managedMemory.id,managedMemory.agentId]}).onDelete('cascade')]);
export const memoryEmbeddingUsageV2=pgTable('memory_embedding_usage_v2',{agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),day:date('day').notNull(),requests:integer('requests').notNull().default(0),reservedTokens:integer('reserved_tokens').notNull().default(0),actualTokens:bigint('actual_tokens',{mode:'number'}).notNull().default(0),inflightToken:text('inflight_token'),inflightUntil:timestamp('inflight_until',{withTimezone:true})},t=>[primaryKey({columns:[t.agentId,t.day]})]);
export const memoryShadowRunV2=pgTable('memory_shadow_run_v2',{generationId:text('generation_id').primaryKey().references(()=>generation.id,{onDelete:'cascade'}),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),status:text('status').notNull(),leaseToken:text('lease_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),outboundStartedAt:timestamp('outbound_started_at',{withTimezone:true}),metrics:jsonb('metrics').notNull().default(sql`'{}'`),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});


export const memoryRelationV2=pgTable('memory_relation_v2',{
 id:text('id').primaryKey(),agentId:text('agent_id').notNull(),fromMemoryId:text('from_memory_id').notNull(),toMemoryId:text('to_memory_id').notNull(),kind:text('kind').notNull(),version:integer('version').notNull().default(1),fromVersion:integer('from_version').notNull(),toVersion:integer('to_version').notNull(),source:text('source').notNull(),reason:text('reason').notNull(),groupId:text('group_id'),position:integer('position'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),removedAt:timestamp('removed_at',{withTimezone:true})
},t=>[check('memory_relation_v2_kind_check',sql`${t.kind} in ('same_topic','continues','revises','split_from')`),check('memory_relation_v2_version_check',sql`${t.version}>0`),check('memory_relation_v2_from_version_check',sql`${t.fromVersion}>0`),check('memory_relation_v2_to_version_check',sql`${t.toVersion}>0`),check('memory_relation_v2_position_check',sql`${t.position} between 0 and 10000`),check('memory_relation_v2_check',sql`${t.fromMemoryId}<>${t.toMemoryId}`),check('memory_relation_v2_check1',sql`${t.kind}<>'same_topic' OR ${t.fromMemoryId}<${t.toMemoryId}`),foreignKey({name:'memory_relation_v2_from_memory_id_agent_id_fkey',columns:[t.fromMemoryId,t.agentId],foreignColumns:[managedMemory.id,managedMemory.agentId]}).onDelete('restrict'),foreignKey({name:'memory_relation_v2_to_memory_id_agent_id_fkey',columns:[t.toMemoryId,t.agentId],foreignColumns:[managedMemory.id,managedMemory.agentId]}).onDelete('restrict'),index('memory_relation_agent_to_idx').on(t.agentId,t.toMemoryId),uniqueIndex('memory_relation_live_uq').on(t.agentId,t.fromMemoryId,t.toMemoryId,t.kind).where(sql`${t.removedAt} IS NULL`)]);

// Smart memory v2 phase 5: separate checkup/todo domain; never a chat Generation.
export const memoryCheckConfigV2=pgTable('memory_check_config_v2',{
 agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'cascade'}),version:integer('version').notNull().default(1),enabled:boolean('enabled').notNull().default(false),timezone:text('timezone').notNull().default('Asia/Shanghai'),
 oldQuota:integer('old_quota').notNull().default(5),longQuota:integer('long_quota').notNull().default(5),pairQuota:integer('pair_quota').notNull().default(2),dailyCap:integer('daily_cap').notNull().default(10),activeCap:integer('active_cap').notNull().default(10),requestLimit:integer('request_limit').notNull().default(1),tokenLimit:integer('token_limit').notNull().default(12000),outputLimit:integer('output_limit').notNull().default(2000),nextDueAt:timestamp('next_due_at',{withTimezone:true}),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[check('memory_check_config_v2_version_check',sql`${t.version}>0`),check('memory_check_config_v2_old_quota_check',sql`${t.oldQuota} between 0 and 5`),check('memory_check_config_v2_long_quota_check',sql`${t.longQuota} between 0 and 5`),check('memory_check_config_v2_pair_quota_check',sql`${t.pairQuota} between 0 and 2`),check('memory_check_config_v2_daily_cap_check',sql`${t.dailyCap} between 1 and 10`),check('memory_check_config_v2_active_cap_check',sql`${t.activeCap} between 1 and 10`),check('memory_check_config_v2_request_limit_check',sql`${t.requestLimit} between 1 and 3`),check('memory_check_config_v2_token_limit_check',sql`${t.tokenLimit} between 1000 and 12000`),check('memory_check_config_v2_output_limit_check',sql`${t.outputLimit} between 256 and 4000`),index('memory_check_due_v2').on(t.nextDueAt).where(sql`${t.enabled}`)]);
export const memoryCheckRunV2=pgTable('memory_check_run_v2',{
 id:text('id').primaryKey(),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),targetDay:date('target_day').notNull(),timezone:text('timezone').notNull(),configVersion:integer('config_version').notNull(),status:text('status').notNull().default('queued'),snapshot:jsonb('snapshot').notNull().default(sql`'{}'`),candidates:jsonb('candidates').notNull().default(sql`'[]'`),cursor:integer('cursor').notNull().default(0),attempts:integer('attempts').notNull().default(0),requests:integer('requests').notNull().default(0),reservedTokens:integer('reserved_tokens').notNull().default(0),leaseToken:text('lease_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),retryAt:timestamp('retry_at',{withTimezone:true}),outboundStartedAt:timestamp('outbound_started_at',{withTimezone:true}),semanticResult:jsonb('semantic_result'),metrics:jsonb('metrics').notNull().default(sql`'{}'`),errorCode:text('error_code'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),finishedAt:timestamp('finished_at',{withTimezone:true}),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[unique('memory_check_run_v2_agent_id_target_day_key').on(t.agentId,t.targetDay),unique('memory_check_run_v2_id_agent_id_key').on(t.id,t.agentId),check('memory_check_run_v2_status_check',sql`${t.status} in ('queued','running','retry_wait','paused','completed','partial','failed','skipped','cancelled','uncertain')`),check('memory_check_run_v2_cursor_check',sql`${t.cursor}>=0`),check('memory_check_run_v2_requests_check',sql`${t.requests} between 0 and 3`),index('memory_check_pending_v2').on(t.status,t.retryAt,t.createdAt)]);
export const memoryCheckItemV2=pgTable('memory_check_item_v2',{
 agentId:text('agent_id').notNull(),memoryId:text('memory_id').notNull(),kind:text('kind').notNull(),memoryVersion:integer('memory_version').notNull(),contentHash:text('content_hash').notNull(),lastReviewedAt:timestamp('last_reviewed_at',{withTimezone:true}).notNull(),runId:text('run_id').notNull(),
},t=>[primaryKey({columns:[t.agentId,t.memoryId,t.kind]}),foreignKey({columns:[t.memoryId,t.agentId],foreignColumns:[managedMemory.id,managedMemory.agentId]}).onDelete('cascade'),foreignKey({columns:[t.runId,t.agentId],foreignColumns:[memoryCheckRunV2.id,memoryCheckRunV2.agentId]}).onDelete('cascade'),check('memory_check_item_v2_kind_check',sql`${t.kind} in ('stale_review','too_long','semantic')`)]);
export const memoryTodoV2=pgTable('memory_todo_v2',{
 id:text('id').primaryKey(),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),runId:text('run_id').notNull(),issueKey:text('issue_key').notNull(),kinds:jsonb('kinds').notNull(),memoryRefs:jsonb('memory_refs').notNull(),evidence:jsonb('evidence').notNull(),status:text('status').notNull().default('pending'),version:integer('version').notNull().default(1),fingerprint:text('fingerprint').notNull(),createdDay:date('created_day').notNull(),deferUntil:timestamp('defer_until',{withTimezone:true}),resolution:jsonb('resolution'),previousId:text('previous_id'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),checkedAt:timestamp('checked_at',{withTimezone:true}).notNull().defaultNow(),resolvedAt:timestamp('resolved_at',{withTimezone:true}),
},t=>[unique('memory_todo_v2_id_agent_id_key').on(t.id,t.agentId),foreignKey({columns:[t.runId,t.agentId],foreignColumns:[memoryCheckRunV2.id,memoryCheckRunV2.agentId]}).onDelete('cascade'),check('memory_todo_v2_status_check',sql`${t.status} in ('pending','deferred','handled','kept','expired')`),check('memory_todo_v2_version_check',sql`${t.version}>0`),check('memory_todo_v2_check',sql`jsonb_array_length(${t.memoryRefs}) between 1 and 4`),check('memory_todo_v2_check1',sql`jsonb_array_length(${t.kinds}) between 1 and 4`),uniqueIndex('memory_todo_active_issue_v2').on(t.agentId,t.issueKey).where(sql`${t.status} in ('pending','deferred')`),index('memory_todo_agent_status_v2').on(t.agentId,t.status,t.id),index('memory_todo_daily_v2').on(t.agentId,t.createdDay)]);
export const memoryTodoEventV2=pgTable('memory_todo_event_v2',{
 id:text('id').primaryKey(),agentId:text('agent_id').notNull(),todoId:text('todo_id').notNull(),eventKey:text('event_key').notNull(),requestHash:text('request_hash').notNull(),action:text('action').notNull(),actor:text('actor').notNull(),beforeState:jsonb('before_state'),afterState:jsonb('after_state').notNull(),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[unique('memory_todo_event_v2_agent_id_event_key_key').on(t.agentId,t.eventKey),foreignKey({columns:[t.todoId,t.agentId],foreignColumns:[memoryTodoV2.id,memoryTodoV2.agentId]}).onDelete('cascade')]);

// Explicit opt-in artifact group; new tables only (0041), no change to upload MIME policy.
export const artifactGrantV1=pgTable('artifact_grant_v1',{
  agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'cascade'}),
  enabled:boolean('enabled').notNull().default(false),version:integer('version').notNull().default(1),
  updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[check('artifact_grant_v1_version_check',sql`${t.version}>0`)]);
export const artifactDraftV1=pgTable('artifact_draft_v1',{
  id:text('id').primaryKey(),generationId:text('generation_id').notNull().references(()=>generation.id,{onDelete:'cascade'}),
  agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),
  ownerUserId:text('owner_user_id').notNull().references(()=>userAccount.id,{onDelete:'restrict'}),
  grantVersion:integer('grant_version').notNull(),format:text('format').notNull(),filename:text('filename').notNull(),
  title:text('title').notNull().default(''),pageSize:text('page_size').notNull().default('A4'),status:text('status').notNull().default('draft'),
  nextSequence:integer('next_sequence').notNull().default(0),sourceBytes:integer('source_bytes').notNull().default(0),
  assetId:text('asset_id').references(()=>attachmentAsset.id,{onDelete:'set null'}),storageKey:text('storage_key').notNull().unique(),
  finalizeToken:text('finalize_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),cleanedAt:timestamp('cleaned_at',{withTimezone:true}),
  createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),expiresAt:timestamp('expires_at',{withTimezone:true}).notNull().default(sql`now()+interval '24 hours'`),
},t=>[
  unique().on(t.generationId,t.filename),index('artifact_draft_expiry_v1').on(t.expiresAt).where(sql`${t.status}<>'ready'`),index('artifact_draft_agent_v1').on(t.agentId,t.status),
  check('artifact_draft_v1_format_check',sql`${t.format} IN ('pdf','md','txt')`),check('artifact_draft_v1_page_size_check',sql`${t.pageSize} IN ('A4','A5','Letter')`),check('artifact_draft_v1_status_check',sql`${t.status} IN ('draft','rendering','ready','aborted','failed')`),check('artifact_draft_v1_next_sequence_check',sql`${t.nextSequence}>=0`),check('artifact_draft_v1_source_bytes_check',sql`${t.sourceBytes} BETWEEN 0 AND 524288`),
]);
export const artifactChunkV1=pgTable('artifact_chunk_v1',{
  draftId:text('draft_id').notNull().references(()=>artifactDraftV1.id,{onDelete:'cascade'}),sequence:integer('sequence').notNull(),content:text('content').notNull(),sha256:text('sha256').notNull(),
},t=>[primaryKey({columns:[t.draftId,t.sequence]}),check('artifact_chunk_v1_sequence_check',sql`${t.sequence} BETWEEN 0 AND 255`),check('artifact_chunk_v1_content_check',sql`octet_length(${t.content})<=8192`)]);

// Reviewer-only derived shadow state. No active/injection mode is representable.
export const memoryReviewerConfigV1=pgTable('memory_reviewer_config_v1',{agentId:text('agent_id').primaryKey().references(()=>aiActor.id,{onDelete:'cascade'}),version:integer('version').notNull().default(1),mode:text('mode').notNull().default('off'),consent:boolean('consent').notNull().default(false),fingerprint:text('fingerprint'),dailyRequests:integer('daily_requests').notNull().default(20),dailyTokens:integer('daily_tokens').notNull().default(40000),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const memoryReviewerRunV1=pgTable('memory_reviewer_run_v1',{generationId:text('generation_id').primaryKey().references(()=>generation.id,{onDelete:'cascade'}),agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),configVersion:integer('config_version').notNull(),fingerprint:text('fingerprint'),status:text('status').notNull().default('queued'),leaseToken:text('lease_token'),leaseUntil:timestamp('lease_until',{withTimezone:true}),outboundStartedAt:timestamp('outbound_started_at',{withTimezone:true}),metrics:jsonb('metrics').notNull().default(sql`'{}'`),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow()});
export const memoryReviewerUsageV1=pgTable('memory_reviewer_usage_v1',{agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),day:date('day').notNull(),requests:integer('requests').notNull().default(0),reservedTokens:integer('reserved_tokens').notNull().default(0),reservedOutput:integer('reserved_output').notNull().default(0),knownInputTokens:bigint('known_input_tokens',{mode:'number'}).notNull().default(0),knownOutputTokens:bigint('known_output_tokens',{mode:'number'}).notNull().default(0)},t=>[primaryKey({columns:[t.agentId,t.day]})]);
export const memoryRecallEpochDeliveryV1=pgTable('memory_recall_epoch_delivery_v1',{
  agentId:text('agent_id').notNull().references(()=>aiActor.id,{onDelete:'cascade'}),
  conversationId:text('conversation_id').notNull().references(()=>conversation.id,{onDelete:'cascade'}),
  epochKey:text('epoch_key').notNull(),
  memoryKind:text('memory_kind').notNull(),
  memoryId:text('memory_id').notNull(),
  generationId:text('generation_id').notNull().references(()=>generation.id,{onDelete:'cascade'}),
  deliveredAt:timestamp('delivered_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[
  primaryKey({columns:[t.agentId,t.conversationId,t.epochKey,t.memoryKind,t.memoryId]}),
  index('memory_recall_epoch_delivery_lookup_v1').on(t.agentId,t.conversationId,t.epochKey),
  index('memory_recall_epoch_delivery_gen_v1').on(t.generationId),
  check('memory_recall_epoch_delivery_v1_memory_kind_check',sql`${t.memoryKind} IN ('managed_memory','social_person','social_event')`),
]);
