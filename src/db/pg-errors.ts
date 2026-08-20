/**
 * PG 错误判定的通用辅助（5.7）：
 * drizzle-orm 会把原始 pg 错误包进 `DrizzleQueryError.cause`（code / constraint 在 cause 上），
 * 因此沿 cause 链查找，避免把真正的并发 / 唯一约束冲突误报为 500。
 * 与 5.3 `isSingleActiveViolation` 同思路，抽成通用 helper（新代码复用，不改既有实现）。
 */

interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

/** 沿 cause 链（≤5 层）检查是否命中指定 PG 唯一约束冲突（code=23505 + constraint）。 */
export function isPgUniqueViolation(err: unknown, constraint: string): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur !== null && typeof cur === 'object'; depth += 1) {
    const e = cur as PgErrorLike;
    if (e.code === '23505' && e.constraint === constraint) return true;
    cur = e.cause;
  }
  return false;
}

/**
 * 6.5 B2：是否外键约束违反（code=23503）——冻结 `snapshot.tools` 引用的 MCP server 在 Generation
 * 执行前被硬删除时，`tool_call.mcp_server_id` 落行会 FK 违反。沿 cause 链判定，避免误报为 500。
 */
export function isPgForeignKeyViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur !== null && typeof cur === 'object'; depth += 1) {
    const e = cur as PgErrorLike;
    if (e.code === '23503') return true;
    cur = e.cause;
  }
  return false;
}
