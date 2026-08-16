import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit 配置（4.5）。
 * - schema：唯一 schema 真相源（src/db/schema/index.ts）
 * - out：版本化 migration 目录（PG 方言，进入 Git）
 * generate 不需要真实 DB 连接；migration 应用走 src/db/migrate.ts。
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './drizzle',
});
