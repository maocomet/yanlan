import type { FastifyError, FastifyInstance } from 'fastify';
import { AppError } from '../../errors/AppError.js';
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.js';
import { redactSensitive } from '../../log/redact.js';

function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/**
 * 边界收口：把 AppError / Fastify 错误统一序列化为第三关信封
 * { error: { code, message, user_message, technical_details, request_id, generation_id, retry_after_seconds } }。
 * technical_details 经脱敏，Secret 永不进错误体（第二关 §3.9 / 第三关 §2.6、§2.8）。
 *
 * 注意：直接在根作用域挂载（不 app.register），否则子作用域不覆盖根路由。
 */
export function applyErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'not_found', message: 'Not Found', request_id: req.id },
    });
  });

  app.setErrorHandler(async (err: FastifyError, req, reply) => {
    const code = resolveCode(err);
    const httpStatus = ERROR_CODES[code].httpStatus;

    const errorBody: Record<string, unknown> = {
      code,
      message: err.message,
      request_id: req.id,
    };
    if (isAppError(err)) {
      if (err.userMessage !== undefined) errorBody.user_message = err.userMessage;
      if (err.technicalDetails !== undefined) {
        errorBody.technical_details = redactSensitive(err.technicalDetails);
      }
      if (err.generationId !== undefined) errorBody.generation_id = err.generationId;
      if (err.retryAfterSeconds !== undefined) errorBody.retry_after_seconds = err.retryAfterSeconds;
    }

    req.log.error({ err: { code, message: err.message } }, 'request error');

    reply.status(httpStatus).send({ error: errorBody });
  });
}

function resolveCode(err: FastifyError): ErrorCode {
  if (isAppError(err)) return err.code;
  if (Array.isArray(err.validation) && err.validation.length > 0) {
    return 'validation_error';
  }
  switch (err.code) {
    case 'FST_ERR_NOT_FOUND':
      return 'not_found';
    case 'FST_ERR_CTP_BODY_TOO_LARGE':
      return 'payload_too_large';
    default:
      return 'internal_error';
  }
}
