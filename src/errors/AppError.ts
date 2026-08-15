import type { ErrorCode } from './codes.js';

export interface AppErrorOptions {
  /** 简短英文说明（进信封 message） */
  message: string;
  /** 可选：本地化用户提示 */
  userMessage?: string;
  /** 可选：调试信息；无密钥（ErrorHandler 仍会脱敏） */
  technicalDetails?: Record<string, unknown>;
  /** 可选：若属于某生成 */
  generationId?: string;
  /** 可选：限流/超载时 */
  retryAfterSeconds?: number;
  cause?: unknown;
}

/**
 * 领域异常：应用代码统一抛出带 code 的 AppError，
 * 边界 ErrorHandler 统一序列化为第三关信封。
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly userMessage?: string;
  readonly technicalDetails?: Record<string, unknown>;
  readonly generationId?: string;
  readonly retryAfterSeconds?: number;

  constructor(code: ErrorCode, options: AppErrorOptions) {
    super(options.message);
    this.name = 'AppError';
    this.code = code;
    this.userMessage = options.userMessage;
    this.technicalDetails = options.technicalDetails;
    this.generationId = options.generationId;
    this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}
