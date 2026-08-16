import { sql } from 'drizzle-orm';
import type { DbClient } from '../db/db.js';

/**
 * 仓储基类（4.6，第二关 §3.3）：
 * - 只有仓储接触 SQL；业务/service 层只依赖仓储接口。
 * - 每个仓储构造时注入 `DbClient`（普通连接或事务内 client），
 *   因此同一仓储代码可在事务内外复用。
 */
export abstract class BaseRepository {
  constructor(protected readonly db: DbClient) {}

  /** 在 `chat_backend_test` 等测试库执行的通用 SQL 透传（仅供数据访问辅助使用）。 */
  protected execute(sqlQuery: ReturnType<typeof sql>): Promise<unknown> {
    return this.db.execute(sqlQuery);
  }
}
