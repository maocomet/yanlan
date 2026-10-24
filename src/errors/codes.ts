/**
 * 统一错误码字典（第二关 §3.9 + 第三关 §2.6 补充）。
 * 稳定机器码 → HTTP 状态映射；客户端可 switch 稳定 code。
 */
export const ERROR_CODES = {
  model_output_exhausted:{httpStatus:422},
  empty_response:{httpStatus:502},
  tool_round_limit:{httpStatus:422},
  maintenance_output_exhausted: { httpStatus: 422 },
  maintenance_finish_missing: { httpStatus: 422 },
  maintenance_skill_unread: { httpStatus: 422 },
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
  /** v0.2 Gate 3b：附件资源不存在或不可访问（404，稳定 machine code，Gate 4 §5.4 契约）。 */
  attachment_not_found: { httpStatus: 404 },
  /** Gate 8：仍被消息或 Generation 引用，删除 fail-closed。 */
  attachment_in_use: { httpStatus: 409 },
  /** v0.2 Gate 3b：缩略图尚未生成（404 + 明确状态，区别于资源不存在）。 */
  thumbnail_not_available: { httpStatus: 404 },
  /** v0.2 Gate 3b：Range 请求不满足（416；多 Range 明确策略也走此码）。 */
  range_not_satisfiable: { httpStatus: 416 },
  // 5.3 Review：Context budget 超限（protected context > token budget）——Chat/Context domain error，
  // 独立错误码，不并入 Runtime Provider error 系列。
  context_budget_exceeded: { httpStatus: 422 },
  /**
   * v0.2 Gate 4 §5.4：附件进入上下文能力/边界错误码。
   * - `unsupported_attachment` 422：当前模型不接受该附件类型（发送前本地快速失败，不向上游发请求）；
   * - `attachment_processing` 409：附件仍在处理（派生文本未就绪），请稍后重试；
   * - `attachment_invalid` 422：文件损坏、格式不符、加密 PDF、无文本扫描 PDF（任务书 400/422，统一 422）；
   * - `attachment_too_large` 413：文件或解析结果超过限制（提取失败 too_large 路径）；
   * - `attachment_integrity_error` 500：历史快照与磁盘内容不一致 / 附件资源已物理缺失。
   */
  unsupported_attachment: { httpStatus: 422 },
  attachment_processing: { httpStatus: 409 },
  attachment_invalid: { httpStatus: 422 },
  attachment_too_large: { httpStatus: 413 },
  attachment_integrity_error: { httpStatus: 500 },
  /**
   * v0.2 Gate 6 §8.3：账号 / 设备会话 / 同步 / 偏好错误码。
   * - `invalid_credentials` 401：登录失败（用户名或密码错误——不枚举账号，统一此码）；
   * - `account_setup_required` 403：尚未初始化账号（需先 /auth/setup 或管理员 CLI）；
   * - `account_already_exists` 409：账号已存在，拒绝重复 setup；
   * - `session_invalid` 401：会话 cookie 缺失 / 无效 / 已过期；
   * - `session_revoked` 401：设备会话已被撤销（撤销后下一次 API/refresh 立即 401）；
   * - `device_not_found` 404：要撤销的设备不存在或不属于当前账号；
   * - `recovery_code_invalid` 401：恢复码错误或已使用（一次性）；
   * - `version_conflict` 409：偏好 If-Match 版本不匹配（另一设备已更新，需重拉再改）。
   */
  invalid_credentials: { httpStatus: 401 },
  account_setup_required: { httpStatus: 403 },
  account_already_exists: { httpStatus: 409 },
  session_invalid: { httpStatus: 401 },
  session_revoked: { httpStatus: 401 },
  device_not_found: { httpStatus: 404 },
  recovery_code_invalid: { httpStatus: 401 },
  version_conflict: { httpStatus: 409 },
  /** Gate 7.5 narrow, in-memory set_my_avatar approval bridge. */
  approval_not_found: { httpStatus: 404 },
  approval_conflict: { httpStatus: 409 },
  approval_expired: { httpStatus: 410 },
  approval_unavailable: { httpStatus: 409 },
  approval_target_unavailable: { httpStatus: 409 },
  approval_denied: { httpStatus: 403 },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export function httpStatusForCode(code: ErrorCode): number {
  return ERROR_CODES[code].httpStatus;
}
