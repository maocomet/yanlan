import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { runMigrations } from './migrate.js';

/**
 * 9.1 · Migration 空库 / 旧库升级验证脚本（第九关顺序书 §13 ② 决策）。
 *
 * 功能（零 schema / migration 变更，9-6）：
 *  ① 空库全量执行：CREATE `chat_backend_verify_<suffix>` → `runMigrations`（drizzle 全量 0000~0003）
 *     → 断言 23 表（以 tests/schema.test.ts 清单为基准）+ 关键索引 + CHECK 约束 → **再执行一次确认幂等**
 *     （重复执行不报重复对象错误）→ 清理临时库。
 *  ② 旧库升级：CREATE `chat_backend_legacy_<suffix>` → 临时迁移目录只含 0000~0002（复制 SQL + 精简
 *     _journal.json）→ `runMigrations(临时目录)` 构造旧版本库 → 插入一条旧数据 →
 *     `runMigrations(drizzle 全量)` 应用 0003 → 断言 `external_runtime_config.auth_token_ciphertext`
 *     列存在 + 旧数据保留 → 清理临时库。
 *
 * 权限：CREATE / DROP DATABASE 需 postgres superuser 或 `chat_backend` role 的 CREATEDB 权限；
 *  VPS 由父进程以 postgres peer auth（或 DATABASE_URL 指定有 CREATEDB 的 role）执行。
 *  管理库名可用 `PG_ADMIN_DB` 覆盖（缺省 `postgres`；unix socket 场景 DATABASE_URL 带 `?host=` 时保留）。
 * 任意失败 → finally 清理已创建的临时库与临时迁移目录；fail 清晰（不静默）。
 *
 * 用法：`npm run verify:migrations`（编译后 `node dist/scripts/verify-migrations.js`，需 DATABASE_URL）
 */

// ── 断言基准（与 tests/schema.test.ts 的 27 表清单一致；索引 / CHECK 为关键抽查） ──────────
const TABLE_COUNT = 33;
const KEY_TABLES = [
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
];
const KEY_INDEXES = [
  'ai_actor_slug_uq',
  'agent_mcp_link_uq',
  'avatar_asset_checksum_sha256_uq',
  'external_runtime_config_name_uq',
  'generation_event_seq_uq',
  'generation_single_active_idx', // 单会话单 active（partial unique）
  'idempotency_record_scope_key_uq',
  'message_conversation_seq_uq',
  'provider_model_connection_available_idx', // Gate 1：按连接列出可用模型（provider_connection_id, available）
  'runtime_config_agent_id_uq',
  'tool_call_generation_seq_uq',
  // Gate 3：附件索引抽查
  'attachment_asset_storage_key_uq',
  'message_attachment_message_attachment_uq',
  'message_attachment_message_ordinal_uq',
  'attachment_derivative_uq',
  'generation_attachment_link_uq',
  // Gate 6：账号 / 设备会话索引抽查
  'user_account_username_uq',
  'user_account_singleton_idx', // DB 级单用户 singleton（partial unique on (true)）
  'device_session_token_hash_uq',
  'device_session_user_id_idx',
  'sync_tombstone_deleted_at_idx',
  // Gate 7：session/run lifecycle
  'cc_session_binding_session_uq',
  'cc_session_binding_active_generation_uq',
  'cc_generation_run_conversation_created_idx',
];
const KEY_CHECKS = [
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
];

const DRIZZLE_DIR = 'drizzle';
const ADMIN_DB = (process.env.PG_ADMIN_DB ?? '').trim() || 'postgres';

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

/** 断言 23 表 + 关键索引 + 关键 CHECK；多余业务表也视为失败（防漂移）。 */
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

  console.log(
    `[${label}] 断言通过：${KEY_TABLES.length} 表（+ __drizzle_migrations）+ ${KEY_INDEXES.length} 关键索引 + ${KEY_CHECKS.length} 关键 CHECK`,
  );
}

// ── 旧库升级 ─────────────────────────────────────────────────────────────────────────────
/** 构造只含 0000~0002 的临时迁移目录（复制 SQL + 精简 _journal.json），返回目录路径。 */
function buildLegacyMigrationsFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'drizzle-legacy-'));
  const metaDir = join(dir, 'meta');
  mkdirSync(metaDir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')) as {
    version: string;
    dialect: string;
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };
  const legacyJournal = {
    version: journal.version,
    dialect: journal.dialect,
    entries: journal.entries.slice(0, 3),
  };
  writeFileSync(join(metaDir, '_journal.json'), `${JSON.stringify(legacyJournal, null, 2)}\n`);
  for (const entry of legacyJournal.entries) {
    const sql = readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
    writeFileSync(join(dir, `${entry.tag}.sql`), sql);
  }
  return dir;
}

async function verifyLegacyUpgrade(databaseUrl: string, legacyDb: string): Promise<void> {
  const url = dbUrl(databaseUrl, legacyDb);
  const legacyDir = buildLegacyMigrationsFolder();
  try {
    // 1. 构造旧版本库：只应用 0000~0002
    await runMigrations(url, legacyDir);
    console.log('[legacy] 0000~0002 应用完成（旧版本库构造成功）');

    // 2. 前置断言：0003 的 auth_token_ciphertext 列尚不存在（确认处于旧版本状态）
    const colsBefore = await query(
      url,
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = 'external_runtime_config' AND column_name = 'auth_token_ciphertext'`,
    );
    if (colsBefore.length > 0) {
      throw new Error('[legacy] 前置断言失败：0000~0002 之后不应存在 auth_token_ciphertext 列');
    }

    // 3. 插入一条旧数据（0000 已建 external_runtime_config 表）
    await query(
      url,
      `INSERT INTO external_runtime_config
         (id, name, base_url, auth_token_ref, capabilities, status, enabled, created_at, updated_at)
       VALUES
         ('legacy-check-1', 'legacy-ext', 'http://127.0.0.1:9', 'external:sk_legacy', '{}'::jsonb, 'unknown', 1, now(), now())`,
    );

    // 4. 应用 0003（全量迁移目录；0000~0002 同内容 hash 已应用 → 幂等跳过，只跑 0003）
    await runMigrations(url, DRIZZLE_DIR);
    console.log('[legacy] 0003~0004 应用完成（旧库升级成功）');

    // 5. 断言 0003 列存在
    const colsAfter = await query(
      url,
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = 'external_runtime_config' AND column_name = 'auth_token_ciphertext'`,
    );
    if (colsAfter.length !== 1) {
      throw new Error('[legacy] 断言失败：应用 0003 后 external_runtime_config.auth_token_ciphertext 列应存在');
    }

    // 6. 断言旧数据保留（id / name 未被 0003 影响）
    const rows = await query(url, `SELECT id, name FROM external_runtime_config WHERE id = 'legacy-check-1'`);
    if (rows.length !== 1 || rows[0]?.name !== 'legacy-ext') {
      throw new Error('[legacy] 断言失败：升级后旧数据未保留');
    }

    console.log('[legacy] 旧库升级断言通过：0000~0002 → 0003，auth_token_ciphertext 列存在，旧数据保留');
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
}

// ── 主流程 ───────────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('[verify-migrations] DATABASE_URL 未配置（指向可连接的主库；脚本自动建/删临时库）');
    process.exit(1);
  }

  // 尽早验证管理库连通性（避免在无权限 / 连不上时才暴露）。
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

  const suffix = withSuffix();
  const verifyDb = `chat_backend_verify_${suffix}`;
  const legacyDb = `chat_backend_legacy_${suffix}`;
  let verifyCreated = false;
  let legacyCreated = false;

  try {
    // ── ① 空库全量执行 ─────────────────────────────────────────────────────────────────
    console.log(`[verify] 创建临时空库 ${verifyDb}`);
    await createDatabase(databaseUrl, verifyDb);
    verifyCreated = true;
    const verifyUrl = dbUrl(databaseUrl, verifyDb);

    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 空库全量 migrate（0000~0004）完成');
    await assertFullSchema(verifyUrl, 'verify');

    // 幂等重跑：再次执行不得报重复对象错误
    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 二次 migrate 幂等通过（无重复对象错误）');
    await assertFullSchema(verifyUrl, 'verify-recheck');

    // ── ② 旧库升级 ─────────────────────────────────────────────────────────────────────
    console.log(`[legacy] 创建临时旧库 ${legacyDb}`);
    await createDatabase(databaseUrl, legacyDb);
    legacyCreated = true;
    await verifyLegacyUpgrade(databaseUrl, legacyDb);

    console.log('\n[verify-migrations] 全部通过：空库全量执行（23 表 + 索引 + CHECK + 幂等）+ 旧库升级（0000~0002→0004，数据保留）');
  } finally {
    if (verifyCreated) {
      console.log(`[verify] 清理临时库 ${verifyDb}`);
      await dropDatabase(databaseUrl, verifyDb);
    }
    if (legacyCreated) {
      console.log(`[legacy] 清理临时库 ${legacyDb}`);
      await dropDatabase(databaseUrl, legacyDb);
    }
  }
}

main().catch((err: unknown) => {
  console.error('[verify-migrations] 失败:', err);
  process.exit(1);
});
