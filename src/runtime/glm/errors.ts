import { redactSecretText } from '../../secret/redact.js';
import { ChatRuntimeError, type ChatRuntimeErrorKind } from '../errors.js';

/**
 * GLM（智谱 BigModel）错误映射（5.9 · 顺序书 §5.9 "错误映射"）：
 *
 * | 上游状态 | 稳定 code / kind |
 * |---|---|
 * | 401（Key 无效 / 已过期） | `provider_unconfigured`（信封） / kind `runtime_unavailable` |
 * | 403 | `provider_error` |
 * | 429（限流 / 欠费，业务码 1113 等） | `rate_limit` |
 * | 503 | `provider_overloaded` |
 * | 408 / 504 | `timeout` |
 * | 其他 5xx | `provider_error` |
 * | 400 等其他 4xx（参数错误 1210 / 模型不存在 1211 / 内容安全 1301 等） | `provider_error` |
 * | 连接失败 / 本地超时 | `timeout`（不确定请求是否被上游接受，不盲重试，顺序书 §5.8） |
 * | SSE 中途断 / malformed | `stream_interrupted`（SSE 已建立后） |
 *
 * 流式异常：GLM 在推理异常时以 `finish_reason`（如 `sensitive` 内容安全 / `error`）返回，
 * 不单独发 HTTP 错误——由 runtime 检测非正常 finish_reason 归入 `provider_error`。
 *
 * 统一脱敏（Key 不入错误体）：runtime 在构造错误文本时先经 `sanitize`。
 */

/** GLM HTTP 错误（携带上游状态码；供状态映射与脱敏后消息传递）。 */
export class GlmApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = 'GlmApiError';
    this.status = status;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** 非 2xx 状态 → ChatRuntimeError kind（generate() / 抛出路径用）。 */
export function glmStatusToKind(status: number): ChatRuntimeErrorKind {
  if (status === 401) return 'runtime_unavailable'; // → 信封 provider_unconfigured（Key 无效）
  if (status === 429) return 'rate_limit';
  if (status === 503) return 'provider_overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_error';
  return 'provider_error'; // 400 / 403 / 其他 4xx
}

/** 非 2xx 状态 → 稳定 code（stream() 连接阶段错误信封直接产出；含 provider_unconfigured）。 */
export function glmStatusToEnvelopeCode(status: number): string {
  if (status === 401) return 'provider_unconfigured';
  if (status === 429) return 'rate_limit';
  if (status === 503) return 'provider_overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_error';
  return 'provider_error';
}

/** 由非 2xx 响应状态构造 ChatRuntimeError（generate() 抛出；消息已脱敏）。 */
export function glmHttpError(status: number, message: string, cause?: unknown): ChatRuntimeError {
  return new ChatRuntimeError(glmStatusToKind(status), message, { cause });
}

/** 文本脱敏：剥离 API Key 明文 + 常见密钥形态 + stack（Secret 不入错误体）。 */
export function sanitizeGlmText(apiKey: string, text: string): string {
  let out = text;
  if (apiKey !== '') {
    out = out.split(apiKey).join('[REDACTED]');
  }
  out = redactSecretText(out);
  return out
    .split('\n')
    .map((line) => (/\.(ts|js):\d+/.test(line) && line.includes(' at ') ? '[REDACTED STACK]' : line))
    .join('\n');
}
