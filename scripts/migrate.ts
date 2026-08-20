import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

/**
 * 4.5 migration runner：应用迁移目录（缺省 `drizzle/`）下未执行的版本化 migration（PG 方言），
 * 写入 `__drizzle_migrations`；已应用的 migration 自动跳过（幂等）。
 * 空库可全量执行；重复执行不报重复对象错误。
 * `migrationsFolder` 参数供 9.1 `verify-migrations.ts` 复用（旧库升级用只含 0000~0002 的临时目录）。
 *
 * 用法：`npm run db:migrate`（编译后 `node dist/scripts/migrate.js`，需 DATABASE_URL）
 */
export async function runMigrations(databaseUrl: string, migrationsFolder = 'drizzle'): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

// CLI 入口（仅直接执行时触发；被 verify-migrations.ts import 时不执行，避免副作用）。
const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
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
}
