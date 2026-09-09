import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { runMigrations } from './migrate.js';

/**
 * 9.1 · Migration 空库 / 旧库升级验证脚本（第九关顺序书 §13 ② 决策）。
 *
 * 功能（零 schema / migration 变更）：
 *  ① 空库全量执行：CREATE `chat_backend_test_verify_<suffix>` → `runMigrations`（drizzle 全量 0000~0012）
 *     → 断言 33 表（以 tests/schema.test.ts 清单为基准）+ 关键索引 + CHECK 约束 → **再执行一次确认幂等**
 *     （重复执行不报重复对象错误）→ 清理临时库。
 *  ② Gate 7 升级：CREATE `chat_backend_test_upgrade0010_<suffix>` → 临时迁移目录只含 0000~0010
 *     → 写入一条无敏感 settings 哨兵 → `runMigrations(drizzle 全量)` 应用 0011~0012 → 断言 Gate 7/7.5
 *     两表、索引、CHECK、哨兵数据保留与二次 migrate 幂等 → 清理临时库。
 *
 * 受控环境可预先创建两个 `_test` 数据库，再通过 `MIGRATION_VERIFY_EMPTY_DB` 与
 * `MIGRATION_VERIFY_UPGRADE_DB` 交给本脚本验证；此模式不创建或删除数据库，适用于业务 role
 * 没有 CREATEDB、由 postgres peer auth 在脚本外管理测试库生命周期的场景。
 *
 * 权限：CREATE / DROP DATABASE 需 postgres superuser 或 `chat_backend` role 的 CREATEDB 权限；
 *  VPS 由父进程以 postgres peer auth（或 DATABASE_URL 指定有 CREATEDB 的 role）执行。
 *  管理库名可用 `PG_ADMIN_DB` 覆盖（缺省 `postgres`；unix socket 场景 DATABASE_URL 带 `?host=` 时保留）。
 * 任意失败 → finally 清理已创建的临时库与临时迁移目录；fail 清晰（不静默）。
 *
 * 用法：`npm run verify:migrations`（编译后 `node dist/scripts/verify-migrations.js`，需 DATABASE_URL）
 */

// ── 断言基准（与 tests/schema.test.ts 的 33 表清单一致；索引 / CHECK 为关键抽查） ──────────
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
  'user_account_avatar_asset_id_idx', // Gate 7.5：本人头像资源引用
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

export function assertMigrationJournal(): void {
  const entries = readJournal().entries;
  if (entries.length !== 13) throw new Error(`migration journal 应有 13 项（0000~0012），实际 ${entries.length}`);
  entries.forEach((entry, index) => {
    const prefix = index.toString().padStart(4, '0');
    if (entry.idx !== index || !entry.tag.startsWith(`${prefix}_`)) {
      throw new Error(`migration journal 在 idx=${index} 不连续或 tag 不匹配`);
    }
    readFileSync(join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
  });
  if (!entries[12]?.tag.startsWith('0012_')) throw new Error('migration journal 最后一项必须是 0012');
  console.log('[journal] 0000~0012 连续，SQL 文件均存在');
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

/** 断言 33 表 + 关键索引 + 关键 CHECK；多余业务表也视为失败（防漂移）。 */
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

// ── 0010 → 0012 升级 ────────────────────────────────────────────────────────────────────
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
    console.log('[upgrade0010] 0011~0012 应用完成');
    await assertFullSchema(url, 'upgrade0010');

    const rows = await query(url, `SELECT value FROM settings WHERE key = 'gate7-migration-sentinel'`);
    if (rows.length !== 1 || (rows[0]?.value as { safe?: boolean } | undefined)?.safe !== true) {
      throw new Error('[upgrade0010] 断言失败：0010 基线哨兵数据未保留');
    }

    await runMigrations(url, DRIZZLE_DIR);
    await assertFullSchema(url, 'upgrade0010-recheck');
    console.log('[upgrade0010] 0010 → 0012、数据保留与二次 migrate 幂等通过');
  } finally {
    rmSync(through0010Dir, { recursive: true, force: true });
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
  ops: ExternalVerificationOps = REAL_EXTERNAL_OPS,
): Promise<void> {
  assertTestDatabaseName(verifyDb, '空库验证目标');
  assertTestDatabaseName(upgradeDb, '0010 升级验证目标');
  if (verifyDb === upgradeDb) throw new Error('空库与升级验证必须使用两个不同的 _test 数据库');

  const targets = [['空库验证目标', verifyDb], ['0010 升级验证目标', upgradeDb]] as const;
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

  console.log(`[targets] empty=${verifyDb} upgrade=${upgradeDb} environment=test externally_managed=true`);
  const verifyUrl = dbUrl(databaseUrl, verifyDb);
  await ops.runMigrations(verifyUrl, DRIZZLE_DIR);
  console.log('[verify] 空库全量 migrate（0000~0012）完成');
  await ops.assertFullSchema(verifyUrl, 'verify');
  await ops.runMigrations(verifyUrl, DRIZZLE_DIR);
  console.log('[verify] 二次 migrate 幂等通过（无重复对象错误）');
  await ops.assertFullSchema(verifyUrl, 'verify-recheck');
  await ops.verify0010Upgrade(databaseUrl, upgradeDb);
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
  if ((suppliedVerifyDb === undefined) !== (suppliedUpgradeDb === undefined)) {
    throw new Error('MIGRATION_VERIFY_EMPTY_DB 与 MIGRATION_VERIFY_UPGRADE_DB 必须同时设置或同时省略');
  }
  const externallyManaged = suppliedVerifyDb !== undefined && suppliedUpgradeDb !== undefined;
  const verifyDb = suppliedVerifyDb ?? `chat_backend_test_verify_${suffix}`;
  const upgradeDb = suppliedUpgradeDb ?? `chat_backend_test_upgrade0010_${suffix}`;
  assertTestDatabaseName(verifyDb, '空库验证目标');
  assertTestDatabaseName(upgradeDb, '0010 升级验证目标');
  if (verifyDb === upgradeDb) throw new Error('空库与升级验证必须使用两个不同的 _test 数据库');

  if (externallyManaged) {
    await verifyExternallyManagedDatabases(databaseUrl, verifyDb, upgradeDb);
    console.log('\n[verify-migrations] 全部通过：journal 0000~0012 + 空库全量/幂等 + 0010→0012/数据保留/幂等');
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

  console.log(`[targets] empty=${verifyDb} upgrade=${upgradeDb} environment=test externally_managed=${externallyManaged}`);
  let verifyCreated = false;
  let upgradeCreated = false;

  try {
    // ── ① 空库全量执行 ─────────────────────────────────────────────────────────────────
    console.log(`[verify] 创建临时空库 ${verifyDb}`);
    await createDatabase(databaseUrl, verifyDb);
    verifyCreated = true;
    const verifyUrl = dbUrl(databaseUrl, verifyDb);

    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 空库全量 migrate（0000~0012）完成');
    await assertFullSchema(verifyUrl, 'verify');

    // 幂等重跑：再次执行不得报重复对象错误
    await runMigrations(verifyUrl, DRIZZLE_DIR);
    console.log('[verify] 二次 migrate 幂等通过（无重复对象错误）');
    await assertFullSchema(verifyUrl, 'verify-recheck');

    // ── ② 0010 → 0012 升级 ──────────────────────────────────────────────────────────────
    console.log(`[upgrade0010] 使用临时测试库 ${upgradeDb}`);
    await createDatabase(databaseUrl, upgradeDb);
    upgradeCreated = true;
    await verify0010Upgrade(databaseUrl, upgradeDb);

    console.log('\n[verify-migrations] 全部通过：journal 0000~0012 + 空库全量/幂等 + 0010→0012/数据保留/幂等');
  } finally {
    if (verifyCreated) {
      console.log(`[verify] 清理临时库 ${verifyDb}`);
      await dropDatabase(databaseUrl, verifyDb);
    }
    if (upgradeCreated) {
      console.log(`[upgrade0010] 清理临时库 ${upgradeDb}`);
      await dropDatabase(databaseUrl, upgradeDb);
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
