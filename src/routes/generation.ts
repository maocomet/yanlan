import type { FastifyInstance } from 'fastify';
import { GENERATION_RESOURCE_TYPE, type GenerationCreateService } from '../chat/index.js';
import type { GenerationCreateResult } from '../chat/index.js';
import { ContextBudgetExceededError } from '../context/index.js';
import { AppError } from '../errors/AppError.js';

export interface GenerationRouteDeps {
  createService: GenerationCreateService;
}

/** 创建结果 → 202 snake_case DTO（第三关 §6.1 响应契约）。 */
function toGenerationCreatedDto(result: GenerationCreateResult) {
  return {
    generation_id: result.generationId,
    status: result.status,
    trigger_messages: result.triggerMessages.map((t) => ({
      message_id: t.messageId,
      conversation_seq: t.conversationSeq,
      content: t.content,
    })),
    runtime_snapshot: result.runtimeSnapshot,
    system_prompt_snapshot: result.systemPromptSnapshot,
    context: {
      system_prompt: result.context.systemPrompt,
      message_count: result.context.messageCount,
      assembled_by: result.context.assembledBy,
    },
  };
}

/**
 * Generation API（第三关 §6.1 / 顺序书 5.3 · new generation）：
 * `POST /api/v1/conversations/:conversation_id/generations` —— 幂等，202。
 * - 请求体可选 `{ message_ids: [...] }`（显式 Trigger；缺省 = 自动 per-message 未答复判定）；
 * - **创建即快照**（runtime / system_prompt / 最终 input link）；单会话 active 唯一
 *   （应用层 + DB partial unique index 双保险 → `409 generation_in_progress`）；
 * - Idempotency replay 由 4.7 插件在 preHandler 短路（同 key 同 body 重放原 202 + 原 generation_id）。
 * 本阶段不执行 Runtime 调用（5.4 编排）；不实现 retry / abort（5.5 / 5.6）。
 */
export function registerGenerationRoutes(app: FastifyInstance, deps: GenerationRouteDeps): void {
  app.post(
    '/api/v1/conversations/:conversation_id/generations',
    {
      config: { idempotent: true, resourceType: GENERATION_RESOURCE_TYPE },
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            message_ids: {
              type: 'array',
              maxItems: 100,
              items: { type: 'string', minLength: 1 },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { conversation_id } = req.params as { conversation_id: string };
      const body = req.body as { message_ids?: string[] } | null;
      let result: GenerationCreateResult;
      try {
        result = await deps.createService.create({
          conversationId: conversation_id,
          triggerMessageIds: body?.message_ids,
        });
      } catch (err) {
        // 5.3 Review：Context budget 超限为 Chat/Context domain error，在 Generation API 层
        // 稳定映射为 `422 context_budget_exceeded`（独立错误码，不并入 Provider error 系列）。
        if (err instanceof ContextBudgetExceededError) {
          throw new AppError('context_budget_exceeded', {
            message: err.message,
            userMessage: '上下文超出 token 预算，请精简会话内容后重试',
          });
        }
        throw err;
      }
      req.idemResourceId = result.generationId;
      reply.code(202);
      return { generation: toGenerationCreatedDto(result) };
    },
  );
}
