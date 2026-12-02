import { describe, it, expect } from 'vitest';
import * as schema from '../src/db/schema/index.js';

const TABLE_COUNT = 85;
const KEY_TABLES = [
  'agent_voice_v1','voice_message_v1','voice_job_v1','voice_preferences_v1',
  'diagnostic_error_v1','wakeup_plan_v1','wakeup_revision_v1','wakeup_run_v1','wakeup_conversation_v1',
  'context_epoch_v1','rotation_config_v1','rotation_task_v1','rotation_part_v1','memory_review_v1',
  'skill_package_v1','skill_file_v1','agent_skill_v1','user_usage_daily','chat_turn_selection',
  'ai_actor', 'agent_profile', 'avatar_asset', 'agent_avatar_state', 'agent_avatar_history',
  'conversation', 'message', 'message_revision', 'generation', 'generation_message_link',
  'generation_usage', 'provider_connection', 'provider_model', 'runtime_config', 'tool_call',
  'mcp_server', 'agent_mcp_link', 'search_provider_config', 'external_runtime_config',
  'audit_log', 'settings', 'generation_event', 'idempotency_record',
  // Gate 3：附件四表
  'attachment_asset', 'message_attachment', 'attachment_derivative', 'generation_attachment_link',
  // Gate 6：单用户账号 + 设备会话 + 共享偏好 + 增量删除 tombstone
  'user_account', 'device_session', 'user_preferences', 'sync_tombstone',
  // Gate 7：Claude Code session mapping / generation audit
  'cc_session_binding', 'cc_generation_run',
  'agent_settings_v03','managed_memory','memory_append_v03','memory_revision_v03','memory_mutation_v03','social_person_v03','social_event_v03','mcp_headers_v03',
];

const DRIZZLE_NAME = Symbol.for('drizzle:Name');
const DRIZZLE_COLUMNS = Symbol.for('drizzle:Columns');

interface DrizzleTableLike {
  [DRIZZLE_NAME]: string;
  [DRIZZLE_COLUMNS]: Record<string, { name: string }>;
}

function listTables(): string[] {
  return Object.values(schema)
    .filter((v): v is DrizzleTableLike => typeof v === 'object' && v !== null && typeof v[DRIZZLE_NAME] === 'string')
    .map((v) => v[DRIZZLE_NAME]);
}

function tableColumns(tableName: string): string[] {
  const value = Object.values(schema).find(
    (v): v is DrizzleTableLike => typeof v === 'object' && v !== null && v[DRIZZLE_NAME] === tableName,
  );
  if (value === undefined) throw new Error(`schema 中不存在表 ${tableName}`);
  return Object.values(value[DRIZZLE_COLUMNS]).map((c) => c.name);
}

describe('4.5 Drizzle schema（第二关 23 张表）', () => {
  it(`导出 ${TABLE_COUNT} 张表`, () => {
    expect(listTables()).toHaveLength(TABLE_COUNT);
  });

  it('23 张表全部存在', () => {
    const tables = new Set(listTables());
    for (const name of KEY_TABLES) {
      expect(tables.has(name), `缺少表 ${name}`).toBe(true);
    }
  });

  it('关键列存在（snapshot / is_trigger / content_snapshot / 幂等字段）', () => {
    const gen = tableColumns('generation');
    expect(gen).toContain('runtime_snapshot');
    expect(gen).toContain('system_prompt_snapshot');

    const gml = tableColumns('generation_message_link');
    expect(gml).toContain('is_trigger');
    expect(gml).toContain('content_snapshot');

    const ir = tableColumns('idempotency_record');
    expect(ir).toContain('scope');
    expect(ir).toContain('idempotency_key');
    expect(ir).toContain('request_hash');
    expect(ir).toContain('response_status');
    expect(ir).toContain('response_snapshot');
    expect(ir).toContain('expires_at');

    const binding = tableColumns('cc_session_binding');
    expect(binding).toEqual(expect.arrayContaining(['conversation_id', 'cc_session_id', 'active_generation_id', 'config_hash', 'forked_from_session_id']));
    const run = tableColumns('cc_generation_run');
    expect(run).toEqual(expect.arrayContaining(['generation_id', 'session_mode', 'requested_session_id', 'captured_session_id', 'process_id', 'status']));
  });

  it('Gate 1 · provider_model 模型发现兼容列存在（display_name/context_length/modalities/parameters/pricing/raw/available/last_seen_at）', () => {
    const cols = tableColumns('provider_model');
    expect(cols).toContain('display_name');
    expect(cols).toContain('context_length');
    expect(cols).toContain('input_modalities');
    expect(cols).toContain('output_modalities');
    expect(cols).toContain('supported_parameters');
    expect(cols).toContain('pricing');
    expect(cols).toContain('raw_metadata');
    expect(cols).toContain('available');
    expect(cols).toContain('last_seen_at');
    // 既有列保持（兼容 v0.1）
    expect(cols).toContain('model_id');
    expect(cols).toContain('supports_streaming');
    expect(cols).toContain('supports_tools');
    expect(cols).toContain('fetched_at');
  });

  it('6.3 search_provider_config 密文列存在（api_key_ciphertext BYTEA，5.7 模式）', () => {
    const cols = tableColumns('search_provider_config');
    expect(cols).toContain('api_key_ref');
    expect(cols).toContain('api_key_ciphertext');
    expect(cols).toContain('default_max_results');
    expect(cols).toContain('enabled');
  });

  it('6.4 mcp_server 密文列存在（auth_token_ciphertext BYTEA nullable，5.7 模式）', () => {
    const cols = tableColumns('mcp_server');
    expect(cols).toContain('auth_token_ref');
    expect(cols).toContain('auth_token_ciphertext');
    expect(cols).toContain('transport');
    expect(cols).toContain('auth_type');
    expect(cols).toContain('enabled');
  });

  it('Gate 3 · 附件四表存在且关键列齐备（attachment_asset/message_attachment/attachment_derivative/generation_attachment_link）', () => {
    const asset = tableColumns('attachment_asset');
    expect(asset).toContain('storage_key');
    expect(asset).toContain('original_name');
    expect(asset).toContain('mime_type');
    expect(asset).toContain('size_bytes');
    expect(asset).toContain('sha256');
    expect(asset).toContain('kind');
    expect(asset).toContain('status');
    expect(asset).toContain('metadata');

    const ma = tableColumns('message_attachment');
    expect(ma).toContain('message_id');
    expect(ma).toContain('attachment_id');
    expect(ma).toContain('ordinal');
    expect(ma).toContain('role');

    const ad = tableColumns('attachment_derivative');
    expect(ad).toContain('attachment_id');
    expect(ad).toContain('kind');
    expect(ad).toContain('status');
    expect(ad).toContain('text_content');
    expect(ad).toContain('storage_key');
    expect(ad).toContain('error_code');

    const gal = tableColumns('generation_attachment_link');
    expect(gal).toContain('generation_id');
    expect(gal).toContain('attachment_id');
    expect(gal).toContain('direction');
    expect(gal).toContain('snapshot');
  });
});
