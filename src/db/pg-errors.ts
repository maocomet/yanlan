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

/** PG SQLSTATE 形态：五位大写字母/数字（含 `XX000` 内部错误）。 */
const PG_SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * 8.1（8-4）：沿 cause 链（≤5 层）查找第一个 PG SQLSTATE 错误（duck-type，不 import pg 类型）。
 * - drizzle-orm 会把原始 pg 错误包进 `DrizzleQueryError.cause`（code/constraint 在 cause 上），
 *   因此沿 cause 链查找，避免把 Fastify 错误（code 形如 `FST_ERR_*`）误判为 database_error；
 * - 返回首个带 PG SQLSTATE code 的错误对象（error-handler 兜底归一化 `database_error` 用，
 *   technical_details 取 `{ code, constraint? }`）；找不到 → undefined。
 */
export function findPgError(err: unknown): PgErrorLike | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur !== null && typeof cur === 'object'; depth += 1) {
    const e = cur as PgErrorLike;
    if (typeof e.code === 'string' && PG_SQLSTATE_RE.test(e.code)) return e;
    cur = e.cause;
  }
  return undefined;
}
