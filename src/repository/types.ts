/**
 * 仓储层共享类型（4.6）。
 * 时间约定：DB 一律 TIMESTAMPTZ，仓储 I/O 使用 `Date`；
 * ISO 8601 字符串化归 API / service 层（第三关 §2.5）。
 */

/** 游标分页结果（第三关 §2.4：`{ items, next_cursor }`）。 */
export interface Page<T> {
  items: T[];
  /** 不透明游标：取下一页时回传给 `cursor`；为空表示没有更多。 */
  next_cursor: string | null;
}

/** 游标分页入参。 */
export interface PageOptions {
  /** 每页条数，默认 50，上限 200（第三关 §2.4）。 */
  limit?: number;
  /** 不透明游标（上一页返回的 `next_cursor`）。 */
  cursor?: string;
}

/** 通用状态扫描/过滤选项。 */
export interface ListOptions {
  limit?: number;
  offset?: number;
}
