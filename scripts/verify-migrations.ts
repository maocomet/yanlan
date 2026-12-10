import { copyFileSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { runMigrations } from './migrate.js';

/**
 * 9.1 · Migration 空库 / 旧库升级验证脚本（第九关顺序书 §13 ② 决策）。
 *
 * 功能（零 schema / migration 变更）：
 *  ① 空库全量执行：CREATE `chat_backend_test_verify_<suffix>` → `runMigrations`（drizzle 全量 0000~0054）
 *     → 断言 86 表（含智能记忆阶段5五张新增表）+ 关键索引 + CHECK 约束 → **再执行一次确认幂等**
 *     （重复执行不报重复对象错误）→ 清理临时库。
 *  ② Gate 7 升级：CREATE `chat_backend_test_upgrade0010_<suffix>` → 临时迁移目录只含 0000~0010
 *     → 写入一条无敏感 settings 哨兵 → `runMigrations(drizzle 全量)` 应用 0011~0054 → 断言 Gate 7/7.5/8
 *     两表、索引、CHECK、哨兵数据保留与二次 migrate 幂等 → 清理临时库。
 *  ③ v0.1 升级：从 release 内置、逐文件校验的权威 v0.1 fixture 读取 0000~0003 journal/SQL
 *     → 构造核心 FK/非空哨兵图 → 用当前标准入口升级 0004~0013 → 验证 schema、数据保留与幂等。
 *  ④ 0012 升级：构造唯一账号与历史附件哨兵 → 应用 0013 → 验证 owner 回填、状态机/FK/索引与幂等。
 *
 * 受控环境可预先创建四个 `_test` 数据库，再通过 `MIGRATION_VERIFY_EMPTY_DB`、
 * `MIGRATION_VERIFY_UPGRADE_DB`、`MIGRATION_VERIFY_V01_DB` 与 `MIGRATION_VERIFY_0012_DB` 交给本脚本验证；此模式不创建或
 * 删除数据库，适用于业务 role 没有 CREATEDB、由 postgres peer auth 在脚本外管理测试库生命周期的场景。
 *
 * 权限：CREATE / DROP DATABASE 需 postgres superuser 或 `chat_backend` role 的 CREATEDB 权限；
 *  VPS 由父进程以 postgres peer auth（或 DATABASE_URL 指定有 CREATEDB 的 role）执行。
 *  管理库名可用 `PG_ADMIN_DB` 覆盖（缺省 `postgres`；unix socket 场景 DATABASE_URL 带 `?host=` 时保留）。
 * 任意失败 → finally 清理已创建的临时库与临时迁移目录；fail 清晰（不静默）。
 *
 * 用法：`npm run verify:migrations`（编译后 `node dist/scripts/verify-migrations.js`，需 DATABASE_URL）
 */

// ── 断言基准（原有 56 表清单加三张通知表；索引 / CHECK 为关键抽查） ──────────
const TABLE_COUNT = 94;
const KEY_TABLES = [
  'kiro_session_binding',
  'kiro_generation_run',
  'mcp_oauth_state_v1',
  'mcp_oauth_client_v1',
  'memory_tool_read_basis_v1','memory_tool_idempotency_v1',
  'screen_usage_device_v1','screen_usage_daily_v1',
  'artifact_grant_v1','artifact_draft_v1','artifact_chunk_v1',
  'memory_reviewer_config_v1','memory_reviewer_run_v1','memory_reviewer_usage_v1','memory_recall_legacy_settings_v1',
  'memory_reviewer_batch_v1','memory_reviewer_candidate_v1','memory_recall_embedding_v3',
  'sticker_asset_v1','sticker_function_model_v1','message_sticker_v1',
  'call_session_v1','call_turn_v1','memory_recall_epoch_delivery_v1',
  'memory_check_config_v2','memory_check_run_v2','memory_check_item_v2','memory_todo_v2','memory_todo_event_v2',
  'memory_relation_v2',
  'memory_function_model_v2','memory_retrieval_config_v2','memory_embedding_index_v2','memory_embedding_job_v2','memory_embedding_usage_v2','memory_shadow_run_v2',
  'agent_voice_v1','voice_message_v1','voice_job_v1','voice_preferences_v1',
  'reading_book_v1','reading_binding_v1','reading_grant_v1','reading_progress_v1','reading_room_v1',
  'reading_task_v1','reading_annotation_v1','reading_event_v1','reading_work_v1','reading_summary_delivery_v1',
  'conversation_read_v1','android_push_device_v1','android_notification_v1','android_push_outbox_v1',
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
  // Gate 7：CC conversation/session mapping + per-generation audit
  'cc_session_binding', 'cc_generation_run',
  'agent_settings_v03', 'managed_memory', 'memory_append_v03', 'memory_revision_v03', 'memory_mutation_v03', 'social_person_v03', 'social_event_v03', 'mcp_headers_v03',
];
const KEY_INDEXES = [
  'mcp_oauth_state_v1_server_idx',
  'mcp_oauth_state_v1_expires_idx',
  'memory_append_live_idx','memory_tool_read_basis_gen_idx','memory_tool_idempotency_created_idx',
  'memory_relation_live_uq','memory_relation_agent_to_idx','memory_relation_operation_uq',
  'memory_embedding_job_pending_v2','memory_shadow_pending_v2',
  'reading_work_task_active_v1','reading_work_due_v1','reading_room_expiry_v1','reading_events_room_v1',
  'diagnostic_error_owner_time_idx','wakeup_due_idx','wakeup_running_conversation_idx','wakeup_running_agent_idx','wakeup_test_key_idx',
  'ai_actor_slug_uq',
  'agent_mcp_link_uq',
  'avatar_asset_checksum_sha256_uq',
  'external_runtime_config_name_uq',
  'generation_event_seq_uq',
  'generation_single_active_idx', // 单会话单 active（partial unique）
  'cc_generation_run_active_conversation_idx',
  'generation_context_epoch_idx',
  'generation_context_unindexed_idx',
  'generation_context_backfill_idx',
  'generation_context_compacted_idx',
  'generation_context_recall_idx',
  'generation_context_synthetic_idx',
  'generation_message_trigger_message_idx',
  'generation_message_trigger_generation_idx',
  'cc_generation_run_requested_resume_idx',
  'kiro_generation_run_resolved_session_idx',
  'message_time_user_predecessor_idx',
  'message_time_assistant_predecessor_idx',
  'wakeup_run_time_predecessor_idx',
  'idempotency_record_scope_key_uq',
  'message_conversation_seq_uq',
  'provider_model_connection_available_idx', // Gate 1：按连接列出可用模型（provider_connection_id, available）
  'runtime_config_agent_id_uq',
  'tool_call_generation_seq_uq',
  // Gate 3：附件索引抽查
  'attachment_asset_storage_key_uq',
  'attachment_asset_owner_user_id_idx',
  'message_attachment_message_attachment_uq',
  'message_attachment_message_ordinal_uq',
  'attachment_derivative_uq',
  'generation_attachment_link_uq',
  // Gate 6：账号 / 设备会话索引抽查
  'user_account_username_uq',
  'user_account_singleton_idx', // DB 级单用户 singleton（partial unique on (true)）
  'user_account_avatar_asset_id_idx', // Gate 7.5：本人头像资源引用
  'device_session_token_hash_uq',
  'device_session_user_id_idx',
  'sync_tombstone_deleted_at_idx',
  // Gate 7：session/run lifecycle
  'cc_session_binding_session_uq',
  'cc_session_binding_active_generation_uq',
  'cc_generation_run_conversation_created_idx',
  // P1：Kiro CLI session/run lifecycle（与 Claude Code 严格隔离）
  'kiro_session_binding_session_uq',
  'kiro_session_binding_active_generation_uq',
  'kiro_generation_run_conversation_created_idx',
];
const KEY_CHECKS = [
  'mcp_oauth_state_v1.mcp_oauth_state_v1_auth_mode_check',
  'mcp_oauth_state_v1.mcp_oauth_state_v1_provider_profile_check',
  'mcp_oauth_state_v1.mcp_oauth_state_v1_auth_method_check',
  'mcp_oauth_state_v1.mcp_oauth_state_v1_status_check',
  'mcp_oauth_client_v1.mcp_oauth_client_v1_mode_check',
  'mcp_oauth_client_v1.mcp_oauth_client_v1_provider_profile_check',
  'managed_memory.managed_memory_lifecycle_state_check','managed_memory.memory_important_lifecycle_check','memory_relation_v2.memory_relation_v2_kind_check','memory_relation_v2.memory_relation_v2_check',
  'managed_memory.managed_memory_space_check',
  'managed_memory.managed_memory_read_policy_check',
  'memory_revision_v03.memory_revision_v03_reason_check',
  'social_person_v03.social_person_v03_owner_check',
  'ai_actor.ai_actor_kind_check',
  'agent_profile.agent_profile_last_edited_by_check',
  'avatar_asset.avatar_asset_status_check',
  'external_runtime_config.external_runtime_config_status_check',
  'external_runtime_config.external_runtime_config_enabled_check',
  'generation.generation_status_check',
  'generation_usage.generation_usage_accuracy_check',
  'message.message_role_check',
  'message.message_author_kind_check',
  'message_revision.message_revision_edited_by_check',
  'provider_connection.provider_connection_provider_check',
  'provider_model.provider_model_available_check', // Gate 1：available in (0,1)
  'runtime_config.runtime_config_runtime_type_check',
  'search_provider_config.search_provider_config_provider_check',
  'tool_call.tool_call_tool_kind_check',
  // Gate 3：附件 CHECK 抽查
  'attachment_asset.attachment_asset_kind_check',
  'attachment_asset.attachment_asset_status_check',
  'attachment_derivative.attachment_derivative_status_check',
  'message_attachment.message_attachment_role_check',
  'generation_attachment_link.generation_attachment_link_direction_check',
  // Gate 6：偏好版本 CHECK
  'user_preferences.user_preferences_version_check',
  // Gate 7：session mode/status
  'cc_session_binding.cc_session_binding_status_check',
  'cc_generation_run.cc_generation_run_session_mode_check',
  'cc_generation_run.cc_generation_run_status_check',
  // P1：Kiro CLI session mode/status
  'kiro_session_binding.kiro_session_binding_status_check',
  'kiro_generation_run.kiro_generation_run_session_mode_check',
  'kiro_generation_run.kiro_generation_run_status_check',
];

const DRIZZLE_DIR = 'drizzle';
const V01_TAG = 'v0.1-backend';
const V01_TAG_OBJECT = 'e39282546b83900446aa5a539ec9089e0dc99099';
const V01_COMMIT = 'dce2192247928336ec0629bafe8c4f7315f58b60';
const V01_BASELINE_RELATIVE_DIR = join(DRIZZLE_DIR, 'baselines', 'v0.1');
const V01_FIXTURE_FILES = [
  'drizzle/0000_steady_the_hunter.sql',
  'drizzle/0001_closed_deadpool.sql',
  'drizzle/0002_smiling_captain_britain.sql',
  'drizzle/0003_empty_sharon_carter.sql',
  'drizzle/meta/_journal.json',
] as const;
const ADMIN_DB = (process.env.PG_ADMIN_DB ?? '').trim() || 'postgres';

interface V01FixtureManifest {
  format_version: number;
  source: { tag: string; tag_object: string; commit: string };
  files: Record<string, string>;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── URL 工具（保留 unix socket / ssl 等 query 参数） ──────────────────────────────────────
function adminUrl(databaseUrl: string): string {
  const u = new URL(databaseUrl);
  u.pathname = `/${ADMIN_DB}`;
  return u.toString();
}

function dbUrl(databaseUrl: string, dbName: string): string {
  const u = new URL(databaseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

function withSuffix(): string {
  // 同进程内唯一；避免与历史遗留同名库冲突（DROP IF EXISTS 兜底在 finally）。
  return `${process.pid}_${Date.now().toString(36)}_${Math.floor(Math.random() * 0xffff).toString(36)}`;
}

function assertTestDatabaseName(name: string, label: string): void {
  if (!/^[a-z0-9_]+$/u.test(name) || !name.includes('_test')) {
    throw new Error(`${label} 必须是仅含小写字母/数字/下划线且明确包含 _test 的数据库名`);
  }
}

function readJournal(): {
  version: string;
  dialect: string;
  entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
} {
  return JSON.parse(readFileSync(join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };
}

function listFiles(root: string, relative = ''): string[] {
  const dir = join(root, relative);
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) result.push(...listFiles(root, child));
    else if (entry.isFile()) result.push(child);
    else throw new Error(`v0.1 fixture 不允许符号链接或特殊文件: ${child}`);
  }
  return result.sort();
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function assertV01Fixture(projectRoot = process.cwd()): string {
  const baselineRoot = join(projectRoot, V01_BASELINE_RELATIVE_DIR);
  const manifestPath = join(baselineRoot, 'manifest.json');
  if (!lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('v0.1 fixture manifest 缺失');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as V01FixtureManifest;
  if (manifest.format_version !== 1
      || manifest.source?.tag !== V01_TAG
      || manifest.source?.tag_object !== V01_TAG_OBJECT
      || manifest.source?.commit !== V01_COMMIT) {
    throw new Error('v0.1 fixture provenance 不匹配');
  }
  const declared = Object.keys(manifest.files ?? {}).sort();
  const expected = [...V01_FIXTURE_FILES].sort();
  if (JSON.stringify(declared) !== JSON.stringify(expected)) {
    throw new Error('v0.1 fixture manifest 文件集不匹配');
  }
  const actual = listFiles(baselineRoot);
  const expectedOnDisk = ['manifest.json', ...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expectedOnDisk)) {
    throw new Error('v0.1 fixture 实际文件集不匹配');
  }
  for (const relative of expected) {
    const expectedHash = manifest.files[relative];
    if (!/^[a-f0-9]{64}$/u.test(expectedHash ?? '') || sha256(join(baselineRoot, ...relative.split('/'))) !== expectedHash) {
      throw new Error(`v0.1 fixture SHA-256 不匹配: ${relative}`);
    }
  }
  const fixtureRoot = join(baselineRoot, 'drizzle');
  const journal = JSON.parse(readFileSync(join(fixtureRoot, 'meta', '_journal.json'), 'utf8')) as ReturnType<typeof readJournal>;
  const expectedTags = V01_FIXTURE_FILES.filter((file) => file.endsWith('.sql')).map((file) => file.slice('drizzle/'.length, -'.sql'.length));
  if (journal.entries.length !== 4 || journal.entries.some((entry, index) => entry.idx !== index || entry.tag !== expectedTags[index])) {
    throw new Error('v0.1 fixture migration journal 必须精确为 0000~0003');
  }
  return fixtureRoot;
}

/** Validate and materialize the release-vendored authoritative v0.1 migration fixture. */
export function buildV01MigrationsFolder(projectRoot = process.cwd()): string {
  const fixtureRoot = assertV01Fixture(projectRoot);
  const journalText = readFileSync(join(fixtureRoot, 'meta', '_journal.json'), 'utf8');
  const journal = JSON.parse(journalText) as ReturnType<typeof readJournal>;
  const dir = mkdtempSync(join(tmpdir(), 'drizzle-v01-fixture-'));
  const metaDir = join(dir, 'meta');
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(join(metaDir, '_journal.json'), journalText);
  for (const entry of journal.entries) {
    copyFileSync(join(fixtureRoot, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
  }
  return dir;
}

export function assertMigrationJournal(): void {
  const entries = readJournal().entries;
  if (entries.length !== 55) throw new Error(`migration journal 应有 55 项（0000~0054），实际 ${entries.length}`);
  entries.forEach((entry, index) => {
    const prefix = index.toString().padStart(4, '0');
    if (entry.idx !== index || !entry.tag.startsWith(`${prefix}_`)) {
      throw new Error(`migration journal 在 idx=${index} 不连续或 tag 不匹配`);
    }
    readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
  });
  if (!entries[54]?.tag.startsWith('0054_')) throw new Error('migration journal 最后一项必须是 0054');
  console.log('[journal] 0000~0054 连续，SQL 文件均存在');
}

// ── 临时库生命周期 ───────────────────────────────────────────────────────────────────────
async function createDatabase(databaseUrl: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl(databaseUrl) });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
  } catch (err) {
    throw new Error(
      `创建临时库 ${name} 失败——需 postgres superuser 或 chat_backend role 的 CREATEDB 权限` +
        `（VPS 建议以 postgres peer auth 执行）。原始错误: ${describe(err)}`,
    );
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

async function dropDatabase(databaseUrl: string, name: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl(databaseUrl) });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)}`);
  } catch (err) {
    // 清理失败不阻塞主流程（残留仅临时库，可手动 DROP）。
    console.error(`[verify-migrations] 清理临时库 ${name} 失败（可手动 DROP DATABASE IF EXISTS ${name}）：${describe(err)}`);
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

// ── 查询辅助 ─────────────────────────────────────────────────────────────────────────────
async function query(databaseUrl: string, sql: string): Promise<Array<Record<string, unknown>>> {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const res = await pool.query(sql);
    return res.rows;
  } finally {
    await pool.end();
  }
}

async function listPublicTables(databaseUrl: string): Promise<Set<string>> {
  const rows = await query(
    databaseUrl,
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  return new Set(rows.map((r) => r.name as string));
}

async function listPublicIndexes(databaseUrl: string): Promise<Set<string>> {
  const rows = await query(databaseUrl, `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public'`);
  return new Set(rows.map((r) => r.name as string));
}

async function listCheckConstraints(databaseUrl: string): Promise<Set<string>> {
  const rows = await query(
    databaseUrl,
    `SELECT c.conname AS name, r.relname AS table_name
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype = 'c' AND n.nspname = 'public'`,
  );
  return new Set(rows.map((r) => `${r.table_name as string}.${r.name as string}`));
}

/** 断言当前业务表 + 关键索引 + 关键 CHECK；多余业务表也视为失败（防漂移）。 */
async function assertFullSchema(databaseUrl: string, label: string): Promise<void> {
  const tables = await listPublicTables(databaseUrl);
  const missing = KEY_TABLES.filter((t) => !tables.has(t));
  if (missing.length > 0) {
    throw new Error(`[${label}] 表断言失败：缺失 ${missing.join(', ')}（期望 ${TABLE_COUNT} 表全存在）`);
  }
  const unexpected = [...tables].filter((t) => !KEY_TABLES.includes(t) && t !== '__drizzle_migrations');
  if (unexpected.length > 0) {
    throw new Error(`[${label}] 表断言失败：出现未预期表 ${unexpected.join(', ')}`);
  }

  const indexes = await listPublicIndexes(databaseUrl);
  const missingIdx = KEY_INDEXES.filter((i) => !indexes.has(i));
  if (missingIdx.length > 0) {
    throw new Error(`[${label}] 索引断言失败：缺失 ${missingIdx.join(', ')}`);
  }

  const checks = await listCheckConstraints(databaseUrl);
  const missingChecks = KEY_CHECKS.filter((c) => !checks.has(c));
  if (missingChecks.length > 0) {
    throw new Error(`[${label}] CHECK 约束断言失败：缺失 ${missingChecks.join(', ')}`);
  }

  const attachmentContract = await query(databaseUrl, `
    SELECT
      (SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attachment_asset' AND column_name = 'owner_user_id') AS owner_nullable,
      (SELECT pg_get_constraintdef(c.oid)
         FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
        WHERE r.relname = 'attachment_asset' AND c.conname = 'attachment_asset_owner_user_id_user_account_id_fk') AS owner_fk,
      (SELECT pg_get_constraintdef(c.oid)
         FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
        WHERE r.relname = 'attachment_asset' AND c.conname = 'attachment_asset_status_check') AS status_check`);
  const contract = attachmentContract[0];
  if (contract?.owner_nullable !== 'YES'
      || !String(contract.owner_fk ?? '').includes('ON DELETE RESTRICT')
      || !String(contract.status_check ?? '').includes('pending_publish')
      || !String(contract.status_check ?? '').includes('delete_pending')) {
    throw new Error(`[${label}] Gate 8 attachment owner/status/FK 契约不匹配`);
  }

  console.log(
    `[${label}] 断言通过：${KEY_TABLES.length} 表（+ __drizzle_migrations）+ ${KEY_INDEXES.length} 关键索引 + ${KEY_CHECKS.length} 关键 CHECK`,
  );
}

// ── 历史基线升级 ─────────────────────────────────────────────────────────────────────────
/** 构造只含 0000~lastIndex 的临时迁移目录（复制 SQL + 精简 _journal.json）。 */
function buildMigrationsFolderThrough(lastIndex: number): string {
  const dir = mkdtempSync(join(tmpdir(), `drizzle-through-${lastIndex}-`));
  const metaDir = join(dir, 'meta');
  mkdirSync(metaDir, { recursive: true });
  const journal = readJournal();
  const partialJournal = {
    version: journal.version,
    dialect: journal.dialect,
    entries: journal.entries.slice(0, lastIndex + 1),
  };
  writeFileSync(join(metaDir, '_journal.json'), `${JSON.stringify(partialJournal, null, 2)}\n`);
  for (const entry of partialJournal.entries) {
    const sql = readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
    writeFileSync(join(dir, `${entry.tag}.sql`), sql);
  }
  return dir;
}

async function verify0010Upgrade(databaseUrl: string, upgradeDb: string): Promise<void> {
  const url = dbUrl(databaseUrl, upgradeDb);
  const through0010Dir = buildMigrationsFolderThrough(10);
  try {
    await runMigrations(url, through0010Dir);
    console.log('[upgrade0010] 0000~0010 应用完成（Gate 6 基线构造成功）');

    const gate7TablesBefore = await query(
      url,
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('cc_session_binding', 'cc_generation_run')`,
    );
    if (gate7TablesBefore.length !== 0) {
      throw new Error('[upgrade0010] 前置断言失败：0010 基线不应存在 Gate 7 表');
    }

    await query(
      url,
      `INSERT INTO settings (key, value, description, updated_at)
       VALUES ('gate7-migration-sentinel', '{"safe":true}'::jsonb, 'non-secret migration sentinel', now())`,
    );

    await runMigrations(url, DRIZZLE_DIR);
    console.log('[upgrade0010] 0011~0054 应用完成');
    await assertFullSchema(url, 'upgrade0010');

    const rows = await query(url, `SELECT value FROM settings WHERE key = 'gate7-migration-sentinel'`);
    if (rows.length !== 1 || (rows[0]?.value as { safe?: boolean } | undefined)?.safe !== true) {
      throw new Error('[upgrade0010] 断言失败：0010 基线哨兵数据未保留');
    }

    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade0010-recheck');
    console.log('[upgrade0010] 0010 → 0054、数据保留与二次 migrate 幂等通过');
  } finally {
    rmSync(through0010Dir, { recursive: true, force: true });
  }
}

async function verifyV01Upgrade(databaseUrl: string, upgradeDb: string): Promise<void> {
  const url = dbUrl(databaseUrl, upgradeDb);
  const v01Dir = buildV01MigrationsFolder();
  try {
    await runMigrations(url, v01Dir);
    console.log('[upgrade-v01] authoritative tag migrations 0000~0003 applied');
    await query(url, `
      INSERT INTO ai_actor (id, slug, name, kind, status, created_at, updated_at)
      VALUES ('v01_actor', 'v01-sentinel', 'v0.1 sentinel', 'ai', 'active', now(), now());
      INSERT INTO agent_profile (agent_id, system_prompt, ai_managed, user_managed, last_edited_by, updated_at)
      VALUES ('v01_actor', 'sentinel prompt', '{}'::jsonb, '{}'::jsonb, 'system', now());
      INSERT INTO conversation (id, agent_id, title, status, pinned, created_at, updated_at)
      VALUES ('v01_conversation', 'v01_actor', 'sentinel', 'active', 0, now(), now());
      INSERT INTO message (id, conversation_id, conversation_seq, author_kind, role, content_type, content, status, created_at)
      VALUES ('v01_message', 'v01_conversation', 1, 'user', 'user', 'text', 'sentinel', 'complete', now());
      INSERT INTO provider_connection (id, provider, name, base_url, api_key_ciphertext, key_ref, status, enabled, created_at, updated_at)
      VALUES ('v01_provider', 'openrouter', 'sentinel', 'https://openrouter.ai/api/v1', decode('00','hex'), 'openrouter:sk_v01', 'untested', 1, now(), now());
      INSERT INTO runtime_config (id, agent_id, runtime_type, provider_connection_id, model, params, capabilities, created_at, updated_at)
      VALUES ('v01_runtime', 'v01_actor', 'openrouter', 'v01_provider', 'sentinel/model', '{}'::jsonb, '{}'::jsonb, now(), now());
      INSERT INTO settings (key, value, description, updated_at)
      VALUES ('v01-migration-sentinel', '{"safe":true}'::jsonb, 'non-secret migration sentinel', now());
    `);

    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade-v01');
    const rows = await query(url, `
      SELECT a.slug, p.system_prompt, c.agent_id, m.conversation_id, r.provider_connection_id,
             pc.base_url, pc.provider, s.value
        FROM ai_actor a
        JOIN agent_profile p ON p.agent_id = a.id
        JOIN conversation c ON c.agent_id = a.id
        JOIN message m ON m.conversation_id = c.id
        JOIN runtime_config r ON r.agent_id = a.id
        JOIN provider_connection pc ON pc.id = r.provider_connection_id
        JOIN settings s ON s.key = 'v01-migration-sentinel'
       WHERE a.id = 'v01_actor'`);
    const row = rows[0];
    if (rows.length !== 1 || row?.slug !== 'v01-sentinel' || row?.provider !== 'openrouter' ||
        (row?.value as { safe?: boolean } | undefined)?.safe !== true) {
      throw new Error('[upgrade-v01] v0.1 sentinel graph was not preserved');
    }
    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade-v01-recheck');
    console.log('[upgrade-v01] v0.1 (0000~0003) → 0054, sentinel preservation and idempotency passed');
  } finally {
    rmSync(v01Dir, { recursive: true, force: true });
  }
}

async function verify0012Upgrade(databaseUrl: string, upgradeDb: string): Promise<void> {
  const url = dbUrl(databaseUrl, upgradeDb);
  const through0012Dir = buildMigrationsFolderThrough(12);
  try {
    await runMigrations(url, through0012Dir);
    console.log('[upgrade0012] 0000~0012 应用完成（Gate 7.5 基线构造成功）');
    await query(url, `
      INSERT INTO user_account (id, username, password_hash, password_algorithm, created_at, updated_at)
      VALUES ('gate8_attachment_owner', 'gate8-sentinel', 'non-secret-sentinel', 'scrypt', now(), now());
      INSERT INTO attachment_asset
        (id, storage_key, original_name, mime_type, size_bytes, sha256, kind, status, metadata, created_at)
      VALUES
        ('gate8_attachment_sentinel', 'gate8-attachment-sentinel', 'sentinel.png', 'image/png', 1,
         repeat('a', 64), 'image', 'ready', '{"safe":true}'::jsonb, now());
    `);
    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade0012');
    const rows = await query(url, `
      SELECT owner_user_id, status, metadata
        FROM attachment_asset
       WHERE id = 'gate8_attachment_sentinel'`);
    const row = rows[0];
    if (rows.length !== 1 || row?.owner_user_id !== 'gate8_attachment_owner' || row?.status !== 'ready'
        || (row?.metadata as { safe?: boolean } | undefined)?.safe !== true) {
      throw new Error('[upgrade0012] 0012 attachment sentinel owner/data was not preserved');
    }
    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade0012-recheck');
    console.log('[upgrade0012] 0012 → 0054、owner 回填、数据保留与二次 migrate 幂等通过');
  } finally {
    rmSync(through0012Dir, { recursive: true, force: true });
  }
}

export interface ExternalDatabasePreflight {
  currentDatabase: string;
  publicUserRelationCount: number;
  migrationJournalExists: boolean;
}

export interface ExternalVerificationOps {
  inspectDatabase: (databaseUrl: string) => Promise<ExternalDatabasePreflight>;
  runMigrations: typeof runMigrations;
  assertFullSchema: (databaseUrl: string, label: string) => Promise<void>;
  verify0010Upgrade: (databaseUrl: string, upgradeDb: string) => Promise<void>;
  verifyV01Upgrade: (databaseUrl: string, upgradeDb: string) => Promise<void>;
  verify0012Upgrade: (databaseUrl: string, upgradeDb: string) => Promise<void>;
  /** Present so tests can prove the externally-managed path never drops its targets. */
  dropDatabase: (databaseUrl: string, name: string) => Promise<void>;
}

export const EXTERNAL_DATABASE_PREFLIGHT_SQL = `SELECT current_database() AS current_database,
            (SELECT count(*)::int
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public') AS public_user_relation_count,
            (to_regclass('drizzle.__drizzle_migrations') IS NOT NULL
              OR to_regclass('public.__drizzle_migrations') IS NOT NULL) AS migration_journal_exists`;

async function inspectExternalDatabase(databaseUrl: string): Promise<ExternalDatabasePreflight> {
  const rows = await query(
    databaseUrl,
    EXTERNAL_DATABASE_PREFLIGHT_SQL,
  );
  const row = rows[0];
  if (row === undefined) throw new Error('database preflight returned no row');
  return {
    currentDatabase: String(row.current_database),
    publicUserRelationCount: Number(row.public_user_relation_count),
    migrationJournalExists: row.migration_journal_exists === true,
  };
}

const REAL_EXTERNAL_OPS: ExternalVerificationOps = {
  inspectDatabase: inspectExternalDatabase,
  runMigrations,
  assertFullSchema,
  verify0010Upgrade,
  verifyV01Upgrade,
  verify0012Upgrade,
  dropDatabase,
};

/**
 * Externally-created databases are never cleaned or repaired by this verifier. Both targets must
 * pass their read-only empty-database preflight before the first migration is allowed to run.
 */
export async function verifyExternallyManagedDatabases(
  databaseUrl: string,
  verifyDb: string,
  upgradeDb: string,
  v01UpgradeDb: string,
  upgrade0012Db: string,
  ops: ExternalVerificationOps = REAL_EXTERNAL_OPS,
): Promise<void> {
  assertTestDatabaseName(verifyDb, '空库验证目标');
  assertTestDatabaseName(upgradeDb, '0010 升级验证目标');
  assertTestDatabaseName(v01UpgradeDb, 'v0.1 升级验证目标');
  assertTestDatabaseName(upgrade0012Db, '0012 升级验证目标');
  if (new Set([verifyDb, upgradeDb, v01UpgradeDb, upgrade0012Db]).size !== 4) throw new Error('四个验证目标必须使用不同的 _test 数据库');

  const targets = [['空库验证目标', verifyDb], ['0010 升级验证目标', upgradeDb], ['v0.1 升级验证目标', v01UpgradeDb], ['0012 升级验证目标', upgrade0012Db]] as const;
  const preflights = await Promise.all(targets.map(async ([label, name]) => {
    try {
      return { label, name, state: await ops.inspectDatabase(dbUrl(databaseUrl, name)) };
    } catch {
      return { label, name, state: undefined };
    }
  }));

  for (const { label, name, state } of preflights) {
    if (state === undefined) throw new Error(`${label} ${name} 无法完成只读空库检查`);
    if (state.currentDatabase !== name) throw new Error(`${label} 数据库名不匹配（期望 ${name}）`);
    if (state.publicUserRelationCount !== 0 || state.migrationJournalExists) {
      throw new Error(`${label} ${name} 非空`);
    }
  }

  console.log(`[targets] empty=${verifyDb} upgrade0010=${upgradeDb} upgrade_v01=${v01UpgradeDb} upgrade0012=${upgrade0012Db} environment=test externally_managed=true`);
  const verifyUrl = dbUrl(databaseUrl, verifyDb);
  await ops.runMigrations(verifyUrl, DRIZZLE_DIR);
  console.log('[verify] 空库全量 migrate（0000~0054）完成');
  await ops.assertFullSchema(verifyUrl, 'verify');
  await ops.runMigrations(verifyUrl, DRIZZLE_DIR);
  console.log('[verify] 二次 migrate 幂等通过（无重复对象错误）');
  await ops.assertFullSchema(verifyUrl, 'verify-recheck');
  await ops.verify0010Upgrade(databaseUrl, upgradeDb);
  await ops.verifyV01Upgrade(databaseUrl, v01UpgradeDb);
  await ops.verify0012Upgrade(databaseUrl, upgrade0012Db);
}

// ── 主流程 ───────────────────────────────────────────────────────────────────────────────
export async function main(): Promise<void> {
  assertMigrationJournal();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('[verify-migrations] DATABASE_URL 未配置（指向可连接的主库；脚本自动建/删临时库）');
    process.exit(1);
  }

  const suffix = withSuffix();
  const suppliedVerifyDb = process.env.MIGRATION_VERIFY_EMPTY_DB?.trim();
  const suppliedUpgradeDb = process.env.MIGRATION_VERIFY_UPGRADE_DB?.trim();
  const suppliedV01UpgradeDb = process.env.MIGRATION_VERIFY_V01_DB?.trim();
  const supplied0012UpgradeDb = process.env.MIGRATION_VERIFY_0012_DB?.trim();
  const suppliedCount = [suppliedVerifyDb, suppliedUpgradeDb, suppliedV01UpgradeDb, supplied0012UpgradeDb].filter((value) => value !== undefined).length;
  if (suppliedCount !== 0 && suppliedCount !== 4) {
    throw new Error('MIGRATION_VERIFY_EMPTY_DB、MIGRATION_VERIFY_UPGRADE_DB、MIGRATION_VERIFY_V01_DB 与 MIGRATION_VERIFY_0012_DB 必须同时设置或同时省略');
  }
  const externallyManaged = suppliedCount === 4;
  const verifyDb = suppliedVerifyDb ?? `chat_backend_test_verify_${suffix}`;
  const upgradeDb = suppliedUpgradeDb ?? `chat_backend_test_upgrade0010_${suffix}`;
  const v01UpgradeDb = suppliedV01UpgradeDb ?? `chat_backend_test_upgrade_v01_${suffix}`;
  const upgrade0012Db = supplied0012UpgradeDb ?? `chat_backend_test_upgrade0012_${suffix}`;
  assertTestDatabaseName(verifyDb, '空库验证目标');
  assertTestDatabaseName(upgradeDb, '0010 升级验证目标');
  assertTestDatabaseName(v01UpgradeDb, 'v0.1 升级验证目标');
  assertTestDatabaseName(upgrade0012Db, '0012 升级验证目标');
  if (new Set([verifyDb, upgradeDb, v01UpgradeDb, upgrade0012Db]).size !== 4) throw new Error('四个验证目标必须使用不同的 _test 数据库');

  if (externallyManaged) {
    await verifyExternallyManagedDatabases(databaseUrl, verifyDb, upgradeDb, v01UpgradeDb, upgrade0012Db);
    console.log('\n[verify-migrations] 全部通过：journal 0000~0054 + 空库/幂等 + 0010→0054 + v0.1→0054 + 0012→0054');
    return;
  }

  const probe = new pg.Client({ connectionString: adminUrl(databaseUrl) });
  let probed = false;
  try {
    await probe.connect();
    probed = true;
    await probe.query('SELECT 1');
  } catch (err) {
    console.error(`[verify-migrations] 无法连接管理库 ${ADMIN_DB}：${describe(err)}`);
    process.exit(1);
  } finally {
    if (probed) await probe.end().catch(() => undefined);
  }

  console.log(`[targets] empty=${verifyDb} upgrade0010=${upgradeDb} upgrade_v01=${v01UpgradeDb} upgrade0012=${upgrade0012Db} environment=test externally_managed=${externallyManaged}`);
  let verifyCreated = false;
  let upgradeCreated = false;
  let v01UpgradeCreated = false;
  let upgrade0012Created = false;

  try {
    // ── ① 空库全量执行 ─────────────────────────────────────────────────────────────────
    console.log(`[verify] 创建临时空库 ${verifyDb}`);
    await createDatabase(databaseUrl, verifyDb);
    verifyCreated = true;
    const verifyUrl = dbUrl(databaseUrl, verifyDb);

    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 空库全量 migrate（0000~0054）完成');
    await assertFullSchema(verifyUrl, 'verify');

    // 幂等重跑：再次执行不得报重复对象错误
    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 二次 migrate 幂等通过（无重复对象错误）');
    await assertFullSchema(verifyUrl, 'verify-recheck');

    // ── ② 0010 → 0054 升级 ──────────────────────────────────────────────────────────────
    console.log(`[upgrade0010] 使用临时测试库 ${upgradeDb}`);
    await createDatabase(databaseUrl, upgradeDb);
    upgradeCreated = true;
    await verify0010Upgrade(databaseUrl, upgradeDb);

    console.log(`[upgrade-v01] 使用临时测试库 ${v01UpgradeDb}`);
    await createDatabase(databaseUrl, v01UpgradeDb);
    v01UpgradeCreated = true;
    await verifyV01Upgrade(databaseUrl, v01UpgradeDb);

    console.log(`[upgrade0012] 使用临时测试库 ${upgrade0012Db}`);
    await createDatabase(databaseUrl, upgrade0012Db);
    upgrade0012Created = true;
    await verify0012Upgrade(databaseUrl, upgrade0012Db);

    console.log('\n[verify-migrations] 全部通过：journal 0000~0054 + 空库/幂等 + 0010→0054 + v0.1→0054 + 0012→0054');
  } finally {
    if (verifyCreated) {
      console.log(`[verify] 清理临时库 ${verifyDb}`);
      await dropDatabase(databaseUrl, verifyDb);
    }
    if (upgradeCreated) {
      console.log(`[upgrade0010] 清理临时库 ${upgradeDb}`);
      await dropDatabase(databaseUrl, upgradeDb);
    }
    if (v01UpgradeCreated) {
      console.log(`[upgrade-v01] 清理临时库 ${v01UpgradeDb}`);
      await dropDatabase(databaseUrl, v01UpgradeDb);
    }
    if (upgrade0012Created) {
      console.log(`[upgrade0012] 清理临时库 ${upgrade0012Db}`);
      await dropDatabase(databaseUrl, upgrade0012Db);
    }
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((err: unknown) => {
    console.error('[verify-migrations] 失败:', err);
    process.exit(1);
  });
}
