import type { ErrorCode } from './codes.js';

/**
 * 8.1（8-4）11 项错误码信封完整性兜底：
 * 任务书 11 项错误码的**代表触发路径**都应返回 `user_message` + `technical_details`（脱敏）+
 * `request_id`（信封恒有）。本表为错误码到缺省信封字段的加法映射——只在错误本身未携带
 * `user_message` / `technical_details` 时补齐（不改任何已验收错误码语义 / HTTP 状态）。
 *
 * - `user_message`：面向用户的本地化提示（不进 `message` 字段语义）；
 * - `technicalDetails`：调试用**静态**脱敏字段（不含任何 Secret / 连接串 / 内部计数）；
 *   真实运行时错误若自带脱敏 details（如 ChatRuntimeError.technicalDetails）优先保留。
 * - `database_error` 的 `technical_details` 特殊：由 error-handler 从 pg 错误提取
 *   `{ code, constraint? }`（脱敏），本表不提供静态值。
 */
export const ERROR_ENVELOPE_DEFAULTS: Partial<
  Record<ErrorCode, { userMessage: string; technicalDetails?: Record<string, unknown> }>
> = {
  model_output_exhausted:{userMessage:'模型输出额度不足，回复未完成；已有内容已保留'},
  empty_response:{userMessage:'模型没有返回可见回复，请查看诊断中的结束原因；没有自动重试'},
  tool_round_limit:{userMessage:'工具轮次已达上限，已完成的结果已保留；请明确继续下一步'},
  authentication_error: {
    userMessage: '请先登录后再试',
    technicalDetails: { reason: 'missing_or_invalid_bearer' },
  },
  rate_limit: {
    userMessage: '请求过于频繁，请稍后再试',
    technicalDetails: { reason: 'request_throttled' },
  },
  provider_overloaded: {
    userMessage: '模型服务当前过载，请稍后重试',
    technicalDetails: { reason: 'provider_overloaded' },
  },
  provider_error: {
    userMessage: '模型服务暂时不可用，请稍后重试',
    technicalDetails: { reason: 'provider_error' },
  },
  timeout: {
    userMessage: '请求超时，请重试',
    technicalDetails: { reason: 'request_timeout' },
  },
  stream_interrupted: {
    userMessage: '流式响应中断，请重试',
    technicalDetails: { reason: 'stream_interrupted' },
  },
  mcp_error: {
    userMessage: '工具服务暂时不可用',
    technicalDetails: { reason: 'mcp_tool_error' },
  },
  tool_error: {
    userMessage: '工具执行失败',
    technicalDetails: { reason: 'tool_execution_failed' },
  },
  search_error: {
    userMessage: '搜索服务暂时不可用',
    technicalDetails: { reason: 'search_failed' },
  },
  database_error: {
    userMessage: '数据库暂时不可用',
  },
  external_runtime_error: {
    userMessage: '外部运行时暂时不可用',
    technicalDetails: { reason: 'external_runtime_error' },
  },
  // v0.2 Gate 4 §5.4：附件能力/边界错误信封兜底（8.1 缺省映射；AppError 自带 user_message 时优先保留）。
  unsupported_attachment: {
    userMessage: '当前模型不支持此附件类型，请更换模型或移除附件',
    technicalDetails: { reason: 'model_does_not_support_attachment' },
  },
  attachment_processing: {
    userMessage: '附件仍在处理中，请稍后重试',
    technicalDetails: { reason: 'attachment_processing_in_progress' },
  },
  attachment_invalid: {
    userMessage: '附件文件损坏、格式不符或受密码保护',
    technicalDetails: { reason: 'attachment_invalid' },
  },
  attachment_too_large: {
    userMessage: '附件或解析结果超过大小限制',
    technicalDetails: { reason: 'attachment_too_large' },
  },
  attachment_integrity_error: {
    userMessage: '附件内容与历史记录不一致，无法继续生成',
    technicalDetails: { reason: 'attachment_integrity_mismatch' },
  },
  approval_not_found: { userMessage: '这次确认已失效', technicalDetails: { reason: 'approval_not_found' } },
  approval_conflict: { userMessage: '这次确认已经处理', technicalDetails: { reason: 'approval_already_decided' } },
  approval_expired: { userMessage: '这次确认已超时', technicalDetails: { reason: 'approval_expired' } },
  approval_unavailable: { userMessage: '当前无法完成这次确认', technicalDetails: { reason: 'approval_unavailable' } },
  approval_target_unavailable: { userMessage: '目标头像已不可用', technicalDetails: { reason: 'approval_target_unavailable' } },
  approval_denied: { userMessage: '已拒绝这次头像修改', technicalDetails: { reason: 'approval_denied' } },
};

/** 取错误码的缺省信封字段（未登记的码 → 空对象，不加字段）。 */
export function envelopeDefaultsFor(code: string): {
  userMessage?: string;
  technicalDetails?: Record<string, unknown>;
} {
  return ERROR_ENVELOPE_DEFAULTS[code as ErrorCode] ?? {};
}
