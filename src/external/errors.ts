import { AppError } from '../errors/AppError.js';
import type { ErrorCode } from '../errors/codes.js';

/**
 * Adapter 错误归一化类别（施工提示词 §十六）：
 * Adapter 至少区分五种情形；映射到统一错误码字典（第二关 §3.9）中对应的官方 code。
 */
export const RUNTIME_ERROR_KINDS = [
  /** Runtime 不可达：连接拒绝 / DNS / 网络 / 服务未启动。 */
  'runtime_unavailable',
  /** 请求超时（客户端侧超时或服务端 504）。 */
  'runtime_timeout',
  /** Worker or upstream capacity is occupied; this is not a disconnected runtime. */
  'runtime_overloaded',
  /** Runtime 业务错误：非 2xx / provider error / 401 / 400 校验拒绝。 */
  'runtime_error',
  /** Runtime 中止（abort 路径；不是错误，由 generation.aborted 终态表达）。 */
  'runtime_aborted',
  /** Runtime 响应畸形：无法解析 / 字段缺失 / 非法 JSON。 */
  'invalid_runtime_response',
] as const;
export type RuntimeErrorKind = (typeof RUNTIME_ERROR_KINDS)[number];

/** kind → 统一错误码字典（第二关 §3.9 / 第三关 §2.6）。 */
const KIND_TO_CODE: Record<RuntimeErrorKind, ErrorCode> = {
  runtime_unavailable: 'external_runtime_error',
  runtime_timeout: 'timeout',
  runtime_overloaded: 'provider_overloaded',
  runtime_error: 'external_runtime_error',
  runtime_aborted: 'external_runtime_error',
  invalid_runtime_response: 'external_runtime_error',
};

export interface ExternalRuntimeErrorOptions {
  technicalDetails?: Record<string, unknown>;
  cause?: unknown;
  generationId?: string;
}

/**
 * External Runtime 错误（规范化）：携带 `kind`（五类归一化）+ 官方错误码（信封用）。
 * 消息已脱敏（不含 Secret / stack）；`cause` 保留原始错误便于排障，不进入用户可见输出。
 */
export class ExternalRuntimeError extends AppError {
  readonly kind: RuntimeErrorKind;

  constructor(kind: RuntimeErrorKind, message: string, options: ExternalRuntimeErrorOptions = {}) {
    super(KIND_TO_CODE[kind], {
      message,
      technicalDetails: options.technicalDetails,
      cause: options.cause,
      generationId: options.generationId,
    });
    this.name = 'ExternalRuntimeError';
    this.kind = kind;
  }
}
