import { startSendPhase } from '../diagnostics/send-latency.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgTransaction } from 'drizzle-orm/pg-core';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type pg from 'pg';
import * as schema from './schema/index.js';

/**
 * 4.6 Drizzle 连接层：
 * - `createDb(pool)` 构造 Drizzle 实例（注入 schema 以启用类型安全查询）。
 * - `Database` / `Transaction` / `DbClient` 类型：仓储同一套代码可在普通连接与事务内运行。
 * - `TransactionManager`：事务 helper（任务书 4.6 要求），内部 `db.transaction` 包装。
 */

/** 唯一 schema 真相源类型。 */
export type Schema = typeof schema;

/** 普通连接上的 Drizzle 实例。 */
export type Database = NodePgDatabase<Schema>;

/** `db.transaction` 回调内的事务 client。 */
export type Transaction = PgTransaction<
  NodePgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;

/**
 * 仓储可用的最小 client 形态：Database 与 Transaction 均可赋值给该类型，
 * 保证仓储在事务内外行为一致（只使用 select/insert/update/delete/execute）。
 */
export type DbClient = PgDatabase<
  NodePgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;

/** 从 pg Pool 构造 Drizzle 实例。 */
export function createDb(pool: pg.Pool): Database {
  return drizzle(pool, { schema });
}

/**
 * 事务 helper：`tx(async (client) => { ... })`。
 * client 是 `DbClient`，可直接传入仓储构造函数；回调抛错 → 整体回滚。
 */
export class TransactionManager {
  constructor(private readonly db: Database) {}

  async tx<T>(fn: (client: DbClient) => Promise<T>, sendOperation?: 'generation' | 'message'): Promise<T> {
    if (!sendOperation) return this.db.transaction(async (tx) => fn(tx));
    const begin = startSendPhase(`${sendOperation}_pool_and_begin`);
    let commit: ReturnType<typeof startSendPhase>;
    const result = await this.db.transaction(async (tx) => {
      begin?.();
      const value = await fn(tx);
      commit = startSendPhase(`${sendOperation}_commit`);
      return value;
    });
    commit?.();
    return result;
  }
}
