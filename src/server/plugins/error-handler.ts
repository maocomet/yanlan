import{currentUserId}from'../../routes/session-guard.js';
import{captureDiagnostic,describeDiagnostic}from'../../errors/diagnostic.js';
import type { DiagnosticErrors } from '../diagnostic-errors.js';
import type { FastifyError, FastifyInstance } from 'fastify';
import { findPgError } from '../../db/pg-errors.js';
import { AppError } from '../../errors/AppError.js';
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.js';
import { envelopeDefaultsFor } from '../../errors/envelope.js';
import { redactSensitive, redactSensitiveText } from '../../log/redact.js';

function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/**
 * 8.1（8-4）：纯 DB 错误兜底 technical_details = 脱敏的 `{ code, constraint? }`（不含口令/连接串）。
 * 优先沿 cause 链取 pg 错误（drizzle `DrizzleQueryError.cause` 携带 SQLSTATE）；找不到 → 通用占位。
 */
function databaseErrorDetails(err: unknown): Record<string, unknown> {
  const pg = findPgError(err);
  if (pg === undefined) return { code: 'database_error' };
  const out: Record<string, unknown> = { code: pg.code };
  if (typeof pg.constraint === 'string' && pg.constraint !== '') out.constraint = pg.constraint;
  return out;
}

/**
 * 边界收口：把 AppError / Fastify 错误统一序列化为第三关信封
 * { error: { code, message, user_message, technical_details, request_id, generation_id, retry_after_seconds } }。
 * technical_details 经脱敏，Secret 永不进错误体（第二关 §3.9 / 第三关 §2.6、§2.8）。
 *
 * 注意：直接在根作用域挂载（不 app.register），否则子作用域不覆盖根路由。
 */
export function applyErrorHandler(app: FastifyInstance, diagnostics?: DiagnosticErrors): void {
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'not_found', message: 'Not Found', request_id: req.id },
    });
  });

  app.setErrorHandler(async (err: FastifyError, req, reply) => {
    const code = resolveCode(err);
    const diagnostic=captureDiagnostic(err);
    const guidance=describeDiagnostic(diagnostic);
    const httpStatus = ERROR_CODES[code].httpStatus;
    // 未捕获的内部 / 数据库异常属于不可信边界，message 可能含连接串、SQL 值或凭证。
    // 对外只给稳定通用文案；受控 AppError / schema 错误仍保留经自由文本脱敏后的说明。
    const publicMessage =
      !isAppError(err) && (code === 'internal_error' || code === 'database_error')
        ? 'Internal Server Error'
        : redactSensitiveText(err.message);

    const errorBody: Record<string, unknown> = {
      code,
      message: publicMessage,
      request_id: req.id,
      ...(currentUserId(req)?{diagnostic}:{}),
    };
    if (isAppError(err)) {
      if (err.userMessage !== undefined) errorBody.user_message = err.userMessage;
      if (err.technicalDetails !== undefined) {
        errorBody.technical_details = redactSensitive(err.technicalDetails);
      }
      if (err.generationId !== undefined) errorBody.generation_id = err.generationId;
      if (err.retryAfterSeconds !== undefined) errorBody.retry_after_seconds = err.retryAfterSeconds;
    }

    if(guidance&&errorBody.user_message===undefined)errorBody.user_message=guidance.summary+'。'+guidance.action;

    // 8.1（8-4）：11 项错误码信封完整性兜底（加法，不改码语义）——错误自身未携带时才补齐。
    // database_error 的 technical_details 特殊：从 pg 错误提取 `{ code, constraint? }`（脱敏）。
    if (errorBody.user_message === undefined) {
      const def = envelopeDefaultsFor(code);
      if (def.userMessage !== undefined) errorBody.user_message = def.userMessage;
    }
    if (errorBody.technical_details === undefined) {
      if (code === 'database_error') {
        errorBody.technical_details = redactSensitive(databaseErrorDetails(err));
      } else {
        const def = envelopeDefaultsFor(code);
        if (def.technicalDetails !== undefined) {
          errorBody.technical_details = redactSensitive(def.technicalDetails);
        }
      }
    }

    // 日志同样不得记录原始异常 message；内部异常记录通用文案并用 request_id 关联排查。
    req.log.error({ err: { code, message: guidance?.summary??'Request failed', diagnostic } }, 'request error');

    diagnostics?.record(req, code, httpStatus, errorBody.technical_details,diagnostic,reply.elapsedTime);
    return reply.status(httpStatus).send({ error: errorBody });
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
      // 8.1（8-4）：既有业务错误映射（single-active / checksum unique / FK / 业务 409 等）全部在
      // isAppError 分支已先返回；此处只兜底未捕获的 pg / drizzle 错误 → database_error（HTTP 500）。
      if (findPgError(err) !== undefined) return 'database_error';
      return 'internal_error';
  }
}
