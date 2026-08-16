import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

/**
 * 4.5 migration runner：应用 `drizzle/` 下未执行的版本化 migration（PG 方言），
 * 写入 `__drizzle_migrations`；已应用的 migration 自动跳过（幂等）。
 * 空库可全量执行；重复执行不报重复对象错误。
 *
 * 用法：`npm run db:migrate`（编译后 `node dist/scripts/migrate.js`，需 DATABASE_URL）
 */
export async function runMigrations(databaseUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: 'drizzle' });
  } finally {
    await pool.end();
  }
}

// CLI 入口
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[migrate] DATABASE_URL 未配置');
  process.exit(1);
}

runMigrations(databaseUrl)
  .then(() => console.log('[migrate] migration 完成'))
  .catch((err: unknown) => {
    console.error('[migrate] 失败:', err);
    process.exit(1);
  });
