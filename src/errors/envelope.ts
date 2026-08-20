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
};

/** 取错误码的缺省信封字段（未登记的码 → 空对象，不加字段）。 */
export function envelopeDefaultsFor(code: string): {
  userMessage?: string;
  technicalDetails?: Record<string, unknown>;
} {
  return ERROR_ENVELOPE_DEFAULTS[code as ErrorCode] ?? {};
}
