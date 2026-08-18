import { redactSecretText } from '../../secret/redact.js';
import { ChatRuntimeError, type ChatRuntimeErrorKind } from '../errors.js';

/**
 * OpenRouter 错误映射（5.8 · 顺序书 §5.8 "错误映射"）：
 *
 * | 上游状态 | 稳定 code / kind |
 * |---|---|
 * | 401（Key 无效） | `provider_unconfigured`（信封） / kind `runtime_unavailable` |
 * | 403 | `provider_error` |
 * | 429 | `rate_limit` |
 * | 503 | `provider_overloaded` |
 * | 408 / 504 | `timeout` |
 * | 其他 5xx | `provider_error` |
 * | 400 等其他 4xx | `provider_error` |
 * | 连接失败 / 本地超时 | `timeout`（不确定请求是否被上游接受，不盲重试，顺序书 §5.8） |
 * | SSE 中途断 / malformed | `stream_interrupted`（SSE 已建立后） |
 *
 * 统一脱敏（Key 不入错误体）：runtime 在构造错误文本时先经 `sanitize`。
 */

/** OpenRouter HTTP 错误（携带上游状态码；供状态映射与脱敏后消息传递）。 */
export class OpenRouterApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = 'OpenRouterApiError';
    this.status = status;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** 非 2xx 状态 → ChatRuntimeError kind（generate() / 抛出路径用）。 */
export function openRouterStatusToKind(status: number): ChatRuntimeErrorKind {
  if (status === 401) return 'runtime_unavailable'; // → 信封 provider_unconfigured（Key 无效）
  if (status === 429) return 'rate_limit';
  if (status === 503) return 'provider_overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_error';
  return 'provider_error'; // 400 / 403 / 其他 4xx
}

/** 非 2xx 状态 → 稳定 code（stream() 连接阶段错误信封直接产出；含 provider_unconfigured）。 */
export function openRouterStatusToEnvelopeCode(status: number): string {
  if (status === 401) return 'provider_unconfigured';
  if (status === 429) return 'rate_limit';
  if (status === 503) return 'provider_overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_error';
  return 'provider_error';
}

/** 由非 2xx 响应状态构造 ChatRuntimeError（generate() 抛出；消息已脱敏）。 */
export function openRouterHttpError(status: number, message: string, cause?: unknown): ChatRuntimeError {
  return new ChatRuntimeError(openRouterStatusToKind(status), message, { cause });
}

/** 文本脱敏：剥离 API Key 明文 + 常见密钥形态 + stack（Secret 不入错误体）。 */
export function sanitizeOpenRouterText(apiKey: string, text: string): string {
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
