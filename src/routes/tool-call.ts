import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { envelopeDefaultsFor } from '../errors/envelope.js';
import { ToolCallRepository, type ToolCallRow } from '../repository/index.js';
import { redactDeep } from '../secret/redact.js';

/**
 * 6.1 Tool call 读取 API（第三关 §9.14）：
 * `GET /api/v1/tool-calls/:tool_call_id` —— 返回完整 tool_call 行
 * （arguments / result / error / status / call_seq / 时间），供大 tool result 全量取。
 * - **Secret 绝不进入**：result / error_detail / arguments 经 `redactDeep` 深脱敏
 *   （工具返回的完整结果可能含敏感串；sink 已入库前脱敏，这里防御性再脱敏）；
 * - SSE 事件 / Generation 快照只带摘要（6-8），完整结果只有本端点返回。
 */

export interface ToolCallRouteDeps {
  toolCallRepo: ToolCallRepository;
}

/**
 * 8.1（8-4）：tool 级错误信封补齐 user_message（加法，不改 error_code / error_detail 语义）。
 * error_detail 为已脱敏对象（可能 `{ code, message }`）；按 error_code 补本地化提示。
 */
function enrichToolError(errorDetail: unknown, errorCode: string | null): unknown {
  const redacted = redactDeep(errorDetail);
  if (typeof redacted !== 'object' || redacted === null || Array.isArray(redacted)) return redacted;
  const out = { ...(redacted as Record<string, unknown>) };
  if (errorCode !== null && (out as { user_message?: unknown }).user_message === undefined) {
    const def = envelopeDefaultsFor(errorCode);
    if (def.userMessage !== undefined) out.user_message = def.userMessage;
    if (def.technicalDetails !== undefined && (out as { technical_details?: unknown }).technical_details === undefined) {
      out.technical_details = redactDeep(def.technicalDetails);
    }
  }
  return out;
}

/** tool_call 行 → snake_case DTO（Secret 深脱敏）。 */
function toToolCallDto(row: ToolCallRow) {
  return {
    tool_call_id: row.id,
    generation_id: row.generationId,
    call_seq: row.callSeq,
    tool_name: row.toolName,
    tool_kind: row.toolKind,
    mcp_server_id: row.mcpServerId ?? null,
    arguments: redactDeep(row.arguments),
    result: redactDeep(row.result),
    error_code: row.errorCode ?? null,
    error_detail: enrichToolError(row.errorDetail, row.errorCode ?? null),
    status: row.status,
    idempotency_key: row.idempotencyKey ?? null,
    parent_call_id: row.parentCallId ?? null,
    started_at: row.startedAt?.toISOString() ?? null,
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

export function registerToolCallRoutes(app: FastifyInstance, deps: ToolCallRouteDeps): void {
  app.get('/api/v1/tool-calls/:tool_call_id', async (req) => {
    const { tool_call_id } = req.params as { tool_call_id: string };
    const row = await deps.toolCallRepo.findById(tool_call_id);
    if (row === undefined) {
      throw new AppError('not_found', { message: `ToolCall ${tool_call_id} 不存在` });
    }
    return { tool_call: toToolCallDto(row) };
  });
}
