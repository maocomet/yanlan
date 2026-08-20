/**
 * 统一错误码字典（第二关 §3.9 + 第三关 §2.6 补充）。
 * 稳定机器码 → HTTP 状态映射；客户端可 switch 稳定 code。
 */
export const ERROR_CODES = {
  authentication_error: { httpStatus: 401 },
  forbidden: { httpStatus: 403 },
  validation_error: { httpStatus: 400 },
  not_found: { httpStatus: 404 },
  conflict: { httpStatus: 409 },
  rate_limit: { httpStatus: 429 },
  provider_overloaded: { httpStatus: 503 },
  provider_error: { httpStatus: 502 },
  timeout: { httpStatus: 504 },
  stream_interrupted: { httpStatus: 502 },
  mcp_error: { httpStatus: 502 },
  tool_error: { httpStatus: 502 },
  search_error: { httpStatus: 502 },
  external_runtime_error: { httpStatus: 502 },
  database_error: { httpStatus: 500 },
  internal_error: { httpStatus: 500 },
  edit_window_expired: { httpStatus: 409 },
  invalid_state: { httpStatus: 409 },
  /** 7.1：软删被 `agent_avatar_state` 引用的头像资源（7-5，FK restrict；HTTP 409）。 */
  avatar_in_use: { httpStatus: 409 },
  provider_unconfigured: { httpStatus: 500 },
  payload_too_large: { httpStatus: 413 },
  generation_in_progress: { httpStatus: 409 },
  // 5.3 Review：Context budget 超限（protected context > token budget）——Chat/Context domain error，
  // 独立错误码，不并入 Runtime Provider error 系列。
  context_budget_exceeded: { httpStatus: 422 },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export function httpStatusForCode(code: ErrorCode): number {
  return ERROR_CODES[code].httpStatus;
}
