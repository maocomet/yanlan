import { AppError } from '../errors/AppError.js';
import type { ErrorCode } from '../errors/codes.js';
import { redactSecretText } from '../secret/redact.js';

/**
 * 5.0 Chat Runtime error 映射框架：
 * Provider / Runtime 错误统一映射为 `{ code, message }`（稳定 code），统一脱敏（Secret 不进错误体）。
 *
 * 稳定 code（第五关顺序书 §5.0）：provider_error / provider_overloaded / timeout /
 * stream_interrupted / rate_limit / external_runtime_error；6.0 加法 tool_error /
 * mcp_error / search_error（tool 级错误信封，见 src/tools/types.ts TOOL_STABLE_CODES）。
 *
 * 依赖方向：本文件属 Chat Core 层，**不 import External**（外部错误经 duck-type 形态识别，
 * 不反向依赖 src/external）。5.8 / 5.9 的 OpenRouter / GLM Runtime 直接抛 ChatRuntimeError。
 */

/** 稳定 Provider/Runtime 错误 code（对外信封用）。 */
export const RUNTIME_STABLE_CODES = [
  'provider_error',
  'provider_overloaded',
  'timeout',
  'stream_interrupted',
  'rate_limit',
  'external_runtime_error',
  // 6.0：tool 级错误码（6-5：工具失败/超时 → tool_error；MCP 断开 → mcp_error；
  // 搜索失败 → search_error）。使 mapProviderError 能识别携带这些 code 的对象信封。
  'tool_error',
  'mcp_error',
  'search_error',
] as const;
export type RuntimeStableCode = (typeof RUNTIME_STABLE_CODES)[number];

export function isRuntimeStableCode(code: unknown): code is RuntimeStableCode {
  return typeof code === 'string' && (RUNTIME_STABLE_CODES as readonly string[]).includes(code);
}

/**
 * ChatRuntimeError 内部类别（kind → 稳定 code 信封）。
 * 语义约定：
 * - `runtime_unavailable` = **配置层**缺失 / 未注册 / 凭证无法解析（baseUrl / auth_token_ref /
 *   SecretStore 失败；registry 未注册）→ 信封 `provider_unconfigured`（HTTP 500），**fail-closed，
 *   不发出外部请求**。
 * - "运行期连接不可达 / 网络失败"不归此 kind——External 侧的 `runtime_unavailable`（adapter 五态之一）
 *   经 mapProviderError 的 EXTERNAL_KIND_TO_CODE 映射为 `external_runtime_error`（HTTP 502）。
 */
export const CHAT_RUNTIME_ERROR_KINDS = [
  'runtime_unavailable', // 配置缺失 / 未注册 / 凭证不可解析（信封 provider_unconfigured，500）
  'provider_error',
  'provider_overloaded',
  'timeout',
  'stream_interrupted',
  'rate_limit',
  'external_runtime_error',
  'invalid_runtime_response',
] as const;
export type ChatRuntimeErrorKind = (typeof CHAT_RUNTIME_ERROR_KINDS)[number];

const KIND_TO_CODE: Record<ChatRuntimeErrorKind, ErrorCode> = {
  // 配置层缺失（baseUrl/auth_token_ref/secret 不可解析、registry 未注册）→ provider_unconfigured（500）
  runtime_unavailable: 'provider_unconfigured',
  provider_error: 'provider_error',
  provider_overloaded: 'provider_overloaded',
  timeout: 'timeout',
  stream_interrupted: 'stream_interrupted',
  rate_limit: 'rate_limit',
  external_runtime_error: 'external_runtime_error',
  invalid_runtime_response: 'external_runtime_error',
};

export interface ChatRuntimeErrorOptions {
  technicalDetails?: Record<string, unknown>;
  cause?: unknown;
  generationId?: string;
}

/**
 * Chat Runtime 统一错误（规范化）：携带 kind（内部类别）+ 官方错误码（信封用）。
 * 消息已脱敏（不含 Secret / stack）；cause 保留原始错误便于排障，不进入用户可见输出。
 */
export class ChatRuntimeError extends AppError {
  readonly kind: ChatRuntimeErrorKind;

  constructor(kind: ChatRuntimeErrorKind, message: string, options: ChatRuntimeErrorOptions = {}) {
    super(KIND_TO_CODE[kind], {
      message,
      technicalDetails: options.technicalDetails,
      cause: options.cause,
      generationId: options.generationId,
    });
    this.name = 'ChatRuntimeError';
    this.kind = kind;
  }
}

/** HTTP 状态 → 稳定 code（5.8 会细化 401 → provider_unconfigured 等；5.0 框架含通用映射）。 */
export function mapHttpStatusToProviderCode(status: number): RuntimeStableCode {
  if (status === 429) return 'rate_limit';
  if (status === 503) return 'provider_overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_error';
  return 'provider_error'; // 其余 4xx（400/401/403）→ provider_error
}

/** 外部（4.9 ExternalRuntimeError）kind → 稳定 code（duck-type，避免 runtime 反向依赖 external）。 */
const EXTERNAL_KIND_TO_CODE: Record<string, RuntimeStableCode> = {
  runtime_unavailable: 'external_runtime_error',
  runtime_timeout: 'timeout',
  runtime_overloaded: 'provider_overloaded',
  runtime_error: 'external_runtime_error',
  runtime_aborted: 'external_runtime_error',
  invalid_runtime_response: 'external_runtime_error',
};

/** 统一错误信封：稳定 code + 已脱敏 message。 */
export interface ProviderErrorEnvelope {
  code: string;
  message: string;
}

function toMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return 'unknown runtime error';
}

/**
 * 统一映射 Provider / Runtime 错误 → `{ code, message }`。
 * 识别顺序：ChatRuntimeError → AbortError → external 形态（kind）→ 已带稳定 code →
 * HTTP Response 形态（status）→ 兜底 provider_error。默认对 message 脱敏。
 */
export function mapProviderError(
  err: unknown,
  opts: { redact?: (text: string) => string } = {},
): ProviderErrorEnvelope {
  const redact = opts.redact ?? redactSecretText;

  if (err instanceof ChatRuntimeError) {
    return { code: KIND_TO_CODE[err.kind], message: redact(err.message) };
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return { code: 'timeout', message: redact('request timed out or aborted') };
  }
  if (typeof err === 'object' && err !== null) {
    const e = err as { kind?: unknown; code?: unknown; status?: unknown; message?: unknown };
    // external 形态（duck-type：带 kind）→ 稳定 code
    if (typeof e.kind === 'string') {
      const code = EXTERNAL_KIND_TO_CODE[e.kind] ?? 'external_runtime_error';
      return { code, message: redact(toMessage(e.message)) };
    }
    // 已带稳定 code（规范化的 ChatRuntimeError 变体 / 上游返回）
    if (typeof e.code === 'string' && isRuntimeStableCode(e.code)) {
      return { code: e.code, message: redact(toMessage(e.message)) };
    }
    // HTTP Response 形态（fetch 响应对象）
    if (typeof e.status === 'number') {
      return { code: mapHttpStatusToProviderCode(e.status), message: redact(toMessage(e.message)) };
    }
  }
  return { code: 'provider_error', message: redact(toMessage(err)) };
}

/** 稳定 code → ChatRuntimeError kind（wrapper 转换用；未知 code 兜底 external_runtime_error）。 */
export function stableCodeToKind(code: string): ChatRuntimeErrorKind {
  if ((CHAT_RUNTIME_ERROR_KINDS as readonly string[]).includes(code)) {
    return code as ChatRuntimeErrorKind;
  }
  return 'external_runtime_error';
}

/** 由 envelope 构造 ChatRuntimeError（generate() / 连接类错误抛错用）。 */
export function chatRuntimeErrorFromEnvelope(
  envelope: ProviderErrorEnvelope,
  opts: { cause?: unknown; generationId?: string } = {},
): ChatRuntimeError {
  return new ChatRuntimeError(stableCodeToKind(envelope.code), envelope.message, {
    cause: opts.cause,
    generationId: opts.generationId,
  });
}
