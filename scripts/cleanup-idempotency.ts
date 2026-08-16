import pg from 'pg';

/**
 * 4.7 Idempotency 过期记录清理脚本（第二关 §5.23）：
 * 删除 `idempotency_record.expires_at < now()` 的过期记录。
 * 本阶段只做 Repository/service/脚本清理，不配置 systemd timer（后续部署阶段）。
 *
 * 用法：`npm run build:scripts && DATABASE_URL=... node dist/scripts/cleanup-idempotency.js`
 * 自包含（scripts tsconfig rootDir=scripts，不 import src），凭据仅来自环境变量。
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('[cleanup-idempotency] DATABASE_URL 未配置');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  const { rowCount } = await pool.query('DELETE FROM idempotency_record WHERE expires_at < now()');
  console.log(`[cleanup-idempotency] 删除过期幂等记录 ${rowCount ?? 0} 条`);
} catch (err: unknown) {
  console.error('[cleanup-idempotency] 失败:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
