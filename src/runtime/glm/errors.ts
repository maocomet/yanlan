import { redactSecretText } from '../../secret/redact.js';
import { ChatRuntimeError, type ChatRuntimeErrorKind } from '../errors.js';
import { shouldRetryHttpStatus } from '../retry.js';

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

/**
 * GLM 确定性 business code（5.9 Review A：**不得因 HTTP status 被误 retry**）：
 * - 认证（HTTP 401）：1000 身份验证失败 / 1001 未收到 Authentication / 1003 Token 过期 / 1005 二次认证；
 * - **账户欠费（HTTP 429）：1113**——智谱官方"您的账户已欠费，请充值后重试"，**fail fast 不 retry**；
 * - 参数 / 模型（HTTP 400）：1210 参数错误 / 1211 模型不存在 / 1212 调用方式不支持 / 1213 缺参 /
 *   1214 参数非法 / 1215 参数冲突 / 1261 Prompt 超长；
 * - 内容安全（HTTP 400）：1301 输入/生成内容不安全。
 * 不在本集合的 business code（或缺失）视为 **transient**（有限重试，次数上限兜底）。
 */
const DETERMINISTIC_GLM_BUSINESS_CODES: ReadonlySet<number> = new Set([
  1000, 1001, 1003, 1005, // 认证
  1113, // 账户欠费（HTTP 429，智谱官方）
  1210, 1211, 1212, 1213, 1214, 1215, 1261, // 参数 / 模型
  1301, // 内容安全
]);

/** business code（数值或数值字符串）是否属确定性（不可 retry）集合；未知/缺失 → false（transient）。 */
export function isGlmDeterministicBusinessCode(code: unknown): boolean {
  const n = typeof code === 'number' ? code : typeof code === 'string' ? Number(code) : NaN;
  return Number.isFinite(n) && DETERMINISTIC_GLM_BUSINESS_CODES.has(n);
}

/** 从 GLM error body（`{ error: { code, message } }`）解析 business code；非 JSON / 缺失 → undefined。 */
export function parseGlmBusinessCode(bodyText: string): unknown {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: unknown } };
    return parsed?.error?.code;
  } catch {
    return undefined;
  }
}

/**
 * GLM 连接阶段重试判定（5.9 Review A）：
 * - HTTP 非 429/5xx → 不重试（401/400 等确定性状态本身不重试）；
 * - 429/5xx **且** business code 确定性（欠费 1113 / 认证 / 参数 / 内容安全）→ **不重试（fail fast）**；
 * - 429/5xx 且 business code 未知/缺失 → 视为真正 transient，**才**按 Retry-After / exponential backoff 重试。
 * 共享 `shouldRetryHttpStatus` 行为不变（OpenRouter 不受影响）。
 */
export function glmShouldRetry(status: number, businessCode: unknown): boolean {
  if (!shouldRetryHttpStatus(status)) return false;
  return !isGlmDeterministicBusinessCode(businessCode);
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
