import pg from 'pg';

/**
 * 4.4 最小 DB 连接模块：仅用于 readyz 的 `SELECT 1` 连通检查。
 * 不建表、不 migration、不写业务 Repository（属 4.5 / 4.6）。
 * 连接池懒加载，仅当 readyz 被调用时才发起连接。
 */
export function createDbPool(databaseUrl: string | undefined): pg.Pool | null {
  if (databaseUrl === undefined) return null;
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 2000, // 2s 快速失败，避免 readyz 长时间挂起
    idleTimeoutMillis: 5000,
  });
}

/**
 * readyz DB 连通检查：`SELECT 1` 成功 → true；连接失败 / 超时 / 其他错误 → false。
 * 失败不抛出，由调用方映射为 checks.db=error。
 */
export async function checkDatabase(pool: pg.Pool): Promise<boolean> {
  try {
    const { rows } = await pool.query('SELECT 1 AS ok');
    return (rows[0] as { ok?: number } | undefined)?.ok === 1;
  } catch {
    return false;
  }
}
