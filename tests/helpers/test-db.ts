import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { createDb, type Database } from '../../src/db/db.js';
import * as schema from '../../src/db/schema/index.js';

/**
 * 4.6～4.8 DB integration test 连接辅助（运行时动态注入，凭据不落盘）：
 *
 * - 可通过显式 `TEST_DB_SSH_HOST=<host>` 从远端 `/etc/yanlan.env` 读取 `DATABASE_URL`，
 *   仅在当前测试进程内存中改写为 `chat_backend_test` + 本地 SSH 隧道地址
 *   （127.0.0.1:5433，对应 VPS 本机 127.0.0.1:5432）。本助手不创建隧道；
 *   调用者必须先在独立终端启动 `ssh -N -o ExitOnForwardFailure=yes -L ...`。
 * - 不写入 `.env` / `.env.test` / fixture / report / log 等任何工作树文件；
 *   不打印完整 DATABASE_URL 或口令。
 * - 用 `TEST_DATABASE_URL` 或已指向 `chat_backend_test` 的 `DATABASE_URL` 可显式覆盖；
 * - 缺少测试库时默认抛错（防止集成测试“假绿”）；仅 `SKIP_DB_TESTS=1` 显式允许跳过。
 *
 * 安全边界：`createTestDb` 连接后强制校验 `current_database() = 'chat_backend_test'`，
 * 否则抛错拒绝执行（防止误把正式 `chat_backend` 当测试目标）。
 */

const SSH_ENV_PATH = '/etc/yanlan.env';
/** 本地 SSH 隧道端口 → VPS 本机 5432。 */
const TUNNEL_PORT = 5433;
const DEFAULT_TEST_DATABASE = 'chat_backend_test';

const TUNNEL_PREFLIGHT_SCRIPT = `
  const net = require('node:net');
  const socket = net.createConnection({ host: '127.0.0.1', port: ${TUNNEL_PORT} });
  const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 750);
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); process.exit(0); });
  socket.once('error', () => { clearTimeout(timer); process.exit(1); });
`;

/**
 * `resolveTestDatabaseUrl` 是同步 API；用当前 Node 启动一个短命 TCP probe，以便在读取远程
 * Secret 之前跨 Windows/Linux fail-fast。只检查固定本地端点，不传递或打印连接串。
 */
function assertSshTunnelReachable(sshHost: string): void {
  try {
    execFileSync(process.execPath, ['-e', TUNNEL_PREFLIGHT_SCRIPT], {
      stdio: 'ignore',
      timeout: 2_000,
    });
  } catch {
    throw new Error(
      'SSH 数据库隧道未就绪：127.0.0.1:5433 不可连接。请先在独立终端运行：\n' +
        `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:5433:127.0.0.1:5432 ${sshHost}\n` +
        '测试完成后在该终端按 Ctrl+C 关闭隧道。',
    );
  }
}

function parseDbName(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.pathname.replace(/^\//, '').split('/')[0];
  } catch {
    return undefined;
  }
}

/**
 * 默认只允许共享测试库；R3 等隔离验收可显式指定另一个名称包含 `_test` 的一次性数据库。
 * 环境值只声明精确库名，不能携带 URL、host 或凭据。
 */
function expectedTestDatabase(): string {
  const name = process.env.TEST_DATABASE_NAME?.trim() || DEFAULT_TEST_DATABASE;
  if (!/^[a-z0-9_]+$/u.test(name) || !name.includes('_test')) {
    throw new Error('TEST_DATABASE_NAME 必须是仅含小写字母/数字/下划线且明确包含 _test 的数据库名');
  }
  return name;
}

/** 仅把测试库 URL 注入当前进程内存（process.env.DATABASE_URL）；返回 undefined 表示不可达。 */
export function resolveTestDatabaseUrl(): string | undefined {
  const expectedDb = expectedTestDatabase();
  const override = process.env.TEST_DATABASE_URL;
  if (override !== undefined && override !== '') {
    const db = parseDbName(override);
    if (db !== expectedDb) {
      throw new Error(`TEST_DATABASE_URL 必须指向显式测试库 ${expectedDb}`);
    }
    process.env.DATABASE_URL = override;
    return override;
  }

  const existing = process.env.DATABASE_URL;
  if (existing !== undefined && existing !== '' && parseDbName(existing) === expectedDb) {
    return existing;
  }

  if (process.env.SKIP_DB_TESTS === '1') {
    warnSkip('SKIP_DB_TESTS=1（调用方显式允许）');
    return undefined;
  }

  // 宿主机直跑模式：若本地存在 /etc/yanlan.env（即测试直接跑在数据库宿主机/VPS 上），
  // 直接读取，改写 database 为 chat_backend_test（host/port 不变，无需隧道）。
  if (existsSync(SSH_ENV_PATH)) {
    const line = readFileSync(SSH_ENV_PATH, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('DATABASE_URL='));
    if (line !== undefined) {
      const url = line.slice('DATABASE_URL='.length);
      const rewrittenUrl = new URL(url);
      rewrittenUrl.pathname = `/${expectedDb}`;
      const rewritten = rewrittenUrl.toString();
      if (parseDbName(rewritten) === expectedDb) {
        process.env.DATABASE_URL = rewritten;
        return rewritten;
      }
    }
  }

  // SSH 只能显式开启，避免把开发机 / CI 绑定到某个私人 host alias，也避免每个测试文件
  // 在无配置时各自阻塞重试。缺失数据库默认失败，不能把 release gate 悄悄变成 skipped。
  const sshHost = process.env.TEST_DB_SSH_HOST?.trim();
  if (sshHost === undefined || sshHost === '') {
    throw new Error(
      `DB integration tests 需要 TEST_DATABASE_URL（目标库 ${expectedDb}）或 TEST_DB_SSH_HOST；` +
        '若本次明确只跑非 DB 验证，请显式设置 SKIP_DB_TESTS=1',
    );
  }

  // TEST_DB_SSH_HOST 只负责读取远程配置，不会自动创建本地端口转发。
  // 必须在 ssh 读取 Secret 前明确验证隧道，避免多次重试后才暴露 ECONNREFUSED。
  assertSshTunnelReachable(sshHost);

  // 受控 ssh 读取测试环境连接串（仅本进程内存）。网络抖动时重试 3 次。
  const line = fetchViaSsh(sshHost);
  if (line === undefined) {
    throw new Error(`ssh ${sshHost} 读取 ${SSH_ENV_PATH} 失败（重试 3 次仍失败）`);
  }
  const eq = line.indexOf('=');
  if (eq <= 0) {
    warnSkip('读取到的 DATABASE_URL 格式异常');
    return undefined;
  }
  const url = line.slice(eq + 1);
  if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) {
    warnSkip('DATABASE_URL 不是 postgres 连接串');
    return undefined;
  }

  const db = parseDbName(url);
  if (db !== 'chat_backend' && db !== DEFAULT_TEST_DATABASE) {
    warnSkip(`DATABASE_URL 目标库不是 chat_backend*（实际 ${db}）`);
    return undefined;
  }

  // 改写：host:port → 本地隧道 5433；database → chat_backend_test
  const rewrittenUrl = new URL(url);
  rewrittenUrl.hostname = '127.0.0.1';
  rewrittenUrl.port = String(TUNNEL_PORT);
  rewrittenUrl.pathname = `/${expectedDb}`;
  const rewritten = rewrittenUrl.toString();
  process.env.DATABASE_URL = rewritten;
  return rewritten;
}

/** 打印警告到 stderr，使 DB 测试"skip"不是静默的（避免假绿）。 */
function warnSkip(reason: string): void {
  console.warn(`[test-db] 跳过 DB integration tests：${reason}（可设 TEST_DATABASE_URL 显式提供测试连接串）`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 经 ssh 抓取 VPS 上的 DATABASE_URL 行；重试 3 次（间隔用 Atomics.wait 同步延时）。返回行内容或 undefined。 */
function fetchViaSsh(host: string): string | undefined {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const line = execFileSync('ssh', [host, `grep '^DATABASE_URL=' ${SSH_ENV_PATH}`], {
        encoding: 'utf8',
        timeout: 12000,
      }).trim();
      if (line !== '') return line;
    } catch {
      // 本次失败 → 稍等重试
    }
    if (attempt < MAX_ATTEMPTS) {
      // 同步 sleep（不引入 async 依赖）：Atomics.wait 阻塞当前线程 ms 毫秒
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * attempt);
    }
  }
  return undefined;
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

/** Test fixture only: PostgreSQL rolls back the whole TRUNCATE statement on
 * 40P01. Retry that cleanup, never the test body or a model/tool operation. */
export async function retryTestCleanup(work:()=>Promise<unknown>,pause:(ms:number)=>Promise<void>=sleep):Promise<void>{
  for(let attempt=0;attempt<3;attempt++){
    try{await work();return;}catch(error){
      if((error as {code?:unknown}|null)?.code!=='40P01'||attempt===2)throw error;
      console.warn(`[isolated-test-db] atomic cleanup deadlock; retry ${attempt+1}/2`);
      await pause(100*(attempt+1));
    }
  }
}

/**
 * 建立测试库连接。连接后校验目标确实是 `chat_backend_test`；
 * 校验失败 → 抛错（不执行任何 DDL / DML）。
 * 隧道链路抖动时建连可能间歇失败，内部重试 3 次（1s/2s 退避）骑过瞬时断连。
 */
export async function createTestDb(url: string): Promise<TestDb> {
  const expectedDb = expectedTestDatabase();
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    // 经 SSH 隧道访问，连接建立可能较慢；但隧道抖动时应快速失败而非无限挂起
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 60_000,
    // 单条语句 20s 上限（正常隧道 ~400ms/查询；防网络异常时挂死）
    statement_timeout: 20_000,
  });

  let dbName: string | undefined;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { rows } = await pool.query('SELECT current_database() AS db');
      dbName = (rows[0] as { db?: string }).db;
      break;
    } catch (err) {
      if (attempt === 3) {
        await pool.end();
        throw err;
      }
      await sleep(1000 * attempt);
    }
  }
  if (dbName !== expectedDb) {
    await pool.end();
    throw new Error(`DB integration test 目标必须为 ${expectedDb}，实际为 ${dbName}；拒绝执行`);
  }

  const db = createDb(pool);
  const truncateAll = async (): Promise<void> => {
    const names = tableNames().join(', ');
    await retryTestCleanup(()=>pool.query(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`));
  };

  return { pool, db, truncateAll };
}

/** 按表名统计行数（测试断言辅助）。 */
export async function countRows(pool: pg.Pool, table: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM "${table}"`);
  return Number(rows[0]?.count ?? 0);
}
