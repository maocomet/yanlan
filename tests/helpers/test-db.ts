import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { createDb, type Database } from '../../src/db/db.js';
import * as schema from '../../src/db/schema/index.js';

/**
 * 4.6～4.8 DB integration test 连接辅助（运行时动态注入，凭据不落盘）：
 *
 * - 通过受控 `ssh fuxia-vps` 从 `/etc/yanlan.env` 读取 `DATABASE_URL`，
 *   仅在当前测试进程内存中改写为 `chat_backend_test` + 本地 SSH 隧道地址
 *   （127.0.0.1:5433，对应 VPS 本机 127.0.0.1:5432）。
 * - 不写入 `.env` / `.env.test` / fixture / report / log 等任何工作树文件；
 *   不打印完整 DATABASE_URL 或口令。
 * - 用 `TEST_DATABASE_URL` 或已指向 `chat_backend_test` 的 `DATABASE_URL` 可显式覆盖，
 *   跳过 ssh。
 *
 * 安全边界：`createTestDb` 连接后强制校验 `current_database() = 'chat_backend_test'`，
 * 否则抛错拒绝执行（防止误把正式 `chat_backend` 当测试目标）。
 */

const SSH_HOST = 'fuxia-vps';
const SSH_ENV_PATH = '/etc/yanlan.env';
/** 本地 SSH 隧道端口 → VPS 本机 5432。 */
const TUNNEL_PORT = 5433;

function parseDbName(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.pathname.replace(/^\//, '').split('/')[0];
  } catch {
    return undefined;
  }
}

/** 仅把测试库 URL 注入当前进程内存（process.env.DATABASE_URL）；返回 undefined 表示不可达。 */
export function resolveTestDatabaseUrl(): string | undefined {
  const override = process.env.TEST_DATABASE_URL;
  if (override !== undefined && override !== '') {
    const db = parseDbName(override);
    if (db !== 'chat_backend_test') {
      throw new Error('TEST_DATABASE_URL 必须指向 chat_backend_test');
    }
    process.env.DATABASE_URL = override;
    return override;
  }

  const existing = process.env.DATABASE_URL;
  if (existing !== undefined && existing !== '' && parseDbName(existing) === 'chat_backend_test') {
    return existing;
  }

  // 受控 ssh 读取 VPS 上的正式连接串（仅本进程内存）
  let line: string;
  try {
    line = execFileSync('ssh', [SSH_HOST, `grep '^DATABASE_URL=' ${SSH_ENV_PATH}`], {
      encoding: 'utf8',
      timeout: 15000,
    })
      .trim();
  } catch {
    return undefined; // VPS 不可达 / ssh 未配置 → 调用方应跳过 DB 测试
  }
  const eq = line.indexOf('=');
  if (eq <= 0) return undefined;
  const url = line.slice(eq + 1);
  if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) return undefined;

  const db = parseDbName(url);
  if (db !== 'chat_backend' && db !== 'chat_backend_test') return undefined;

  // 改写：host:port → 本地隧道 5433；database → chat_backend_test
  const rewritten = url
    .replace(/127\.0\.0\.1:5432/, `127.0.0.1:${TUNNEL_PORT}`)
    .replace(/\/chat_backend$/, '/chat_backend_test');
  process.env.DATABASE_URL = rewritten;
  return rewritten;
}

const DRIZZLE_NAME = Symbol.for('drizzle:Name');

function tableNames(): string[] {
  return Object.values(schema)
    .filter(
      (v): v is { [DRIZZLE_NAME]: string } =>
        typeof v === 'object' && v !== null && typeof v[DRIZZLE_NAME] === 'string',
    )
    .map((v) => v[DRIZZLE_NAME]);
}

export interface TestDb {
  pool: pg.Pool;
  db: Database;
  /** 清空全部 23 张表（FK CASCADE），供用例间隔离。 */
  truncateAll: () => Promise<void>;
}

/**
 * 建立测试库连接。连接后校验目标确实是 `chat_backend_test`；
 * 校验失败 → 抛错（不执行任何 DDL / DML）。
 */
export async function createTestDb(url: string): Promise<TestDb> {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  try {
    const { rows } = await pool.query('SELECT current_database() AS db');
    const dbName = (rows[0] as { db?: string }).db;
    if (dbName !== 'chat_backend_test') {
      throw new Error(`DB integration test 目标必须为 chat_backend_test，实际为 ${dbName}；拒绝执行`);
    }
  } catch (err) {
    await pool.end();
    throw err;
  }

  const db = createDb(pool);
  const truncateAll = async (): Promise<void> => {
    const names = tableNames().join(', ');
    await pool.query(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
  };

  return { pool, db, truncateAll };
}

/** 按表名统计行数（测试断言辅助）。 */
export async function countRows(pool: pg.Pool, table: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM "${table}"`);
  return Number(rows[0]?.count ?? 0);
}
