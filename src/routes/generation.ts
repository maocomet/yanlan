import { traceSend } from '../diagnostics/send-latency.js';
import type { FastifyInstance } from 'fastify';
import {
  GENERATION_RESOURCE_TYPE,
  type GenerationAbortService,
  type GenerationCreateService,
  type GenerationRetryService,
} from '../chat/index.js';
import type { GenerationCreateResult } from '../chat/index.js';
import { ContextBudgetExceededError } from '../context/index.js';
import { AppError } from '../errors/AppError.js';
import { envelopeDefaultsFor } from '../errors/envelope.js';
import {
  GenerationMessageLinkRepository,
  GenerationRepository,
  GenerationUsageRepository,
  type GenerationUsageRow,
  MessageRepository,
  ToolCallRepository,
} from '../repository/index.js';
import { summarizeToolResult } from '../tools/summarize.js';

export interface GenerationRouteDeps {
  createService: GenerationCreateService;
  /** 5.6 retry 服务（复用原快照创建子 Generation）。 */
  retryService: GenerationRetryService;
  /** 5.4 终态快照 GET 依赖。 */
  generationRepo?: GenerationRepository;
  linkRepo?: GenerationMessageLinkRepository;
  messageRepo?: MessageRepository;
  usageRepo?: GenerationUsageRepository;
  /** 5.5 abort 服务（生命周期启用时注入；缺省未启用 → abort 404 语义由路由映射 internal_error）。 */
  abortService?: GenerationAbortService;
  /** 6.1 tool_call 仓储（快照工具摘要；缺省不注入 → 响应无 tool_calls 字段）。 */
  toolCallRepo?: ToolCallRepository;
}

/** Preserve the existing public persona field without exposing appended memory bodies. */
function publicSystemPrompt(prompt: string, snapshot: GenerationCreateResult['runtimeSnapshot']): string {
  const suffix=snapshot.memory_recall?.promptSections?.always;
  return suffix&&prompt.endsWith(suffix)?prompt.slice(0,-suffix.length):prompt;
}

/** 创建结果 → 202 snake_case DTO（第三关 §6.1 响应契约）。 */
export function toGenerationCreatedDto(result: GenerationCreateResult) {
  return {
    generation_id: result.generationId,
    status: result.status,
    trigger_messages: result.triggerMessages.map((t) => ({
      message_id: t.messageId,
      conversation_seq: t.conversationSeq,
      content: t.content,
    })),
    runtime_snapshot: toPublicRuntimeSnapshot(result.runtimeSnapshot),
    system_prompt_snapshot: publicSystemPrompt(result.systemPromptSnapshot,result.runtimeSnapshot),
    context: {
      system_prompt: publicSystemPrompt(result.context.systemPrompt,result.runtimeSnapshot),
      message_count: result.context.messageCount,
      assembled_by: result.context.assembledBy,
    },
  };
}

/** 召回正文只供后端执行/retry；前端只见审计 metadata/hash，避免同步面扩大记忆内容。 */
function toPublicRuntimeSnapshot(snapshot: GenerationCreateResult['runtimeSnapshot']): GenerationCreateResult['runtimeSnapshot'] {
  const publicCc = snapshot.cc === undefined ? undefined : (() => {
    const safe = { ...snapshot.cc };
    delete safe.previousBinding;
    delete safe.requestedSessionId;
    delete safe.forkedFromSessionId;
    return safe;
  })();
  const publicKiro = snapshot.kiro === undefined ? undefined : (() => {
    const safe: Record<string, unknown> = {
      mode: snapshot.kiro.mode,
      configHash: snapshot.kiro.configHash,
    };
    if (snapshot.kiro.rebuildReason !== undefined) safe.rebuildReason = snapshot.kiro.rebuildReason;
    return safe;
  })();
  const publicSnapshot = {
    ...snapshot,
    ...(snapshot.tools===undefined?{}:{tools:snapshot.tools.map(tool=>{const safe={...tool};delete safe.skill_catalog;delete safe.toolbox_catalog;delete safe.artifact_grant_version;return safe;})}),
    ...(publicCc === undefined ? {} : { cc: publicCc }),
    ...(publicKiro === undefined ? {} : { kiro: publicKiro as unknown as GenerationCreateResult['runtimeSnapshot']['kiro'] }),
  };
  delete publicSnapshot.recall_active;
  delete publicSnapshot.recall_shadow;
  delete publicSnapshot.voice;
  delete publicSnapshot.call_events;
  delete publicSnapshot.call_event_prefix;
  delete publicSnapshot.maintenance_task_id;
  delete publicSnapshot.maintenance_part_id;
  delete publicSnapshot.context_messages;
  delete publicSnapshot.wakeup;
  delete publicSnapshot.retry_tool_context;
  if (snapshot.memory_recall === undefined) return publicSnapshot;
  const safeMemory = { ...snapshot.memory_recall };
  delete safeMemory.renderedReference;
  delete safeMemory.promptSections;
  safeMemory.query=null;safeMemory.normalizedQuery=null;
  return {
    ...publicSnapshot,
    memory_recall: {
      ...safeMemory,
      items: snapshot.memory_recall.items.map(item => ({ id:item.id, contentHash:item.contentHash,truncated:item.truncated, content: '[redacted]' })),
    },
  };
}

/** generation_usage 行 → snake_case usage DTO（缺值 NULL 不伪造；wire 契约与事件 payload 对齐）。 */
function toUsageDto(usage: GenerationUsageRow | undefined) {
  if (usage === undefined) return null;
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    reasoning_tokens: usage.reasoningTokens,
    cache_read_tokens: usage.cacheReadTokens,
    cache_creation_tokens: usage.cacheCreationTokens,
    cost_amount: usage.costAmount,
    cost_currency: usage.costCurrency,
    provider: usage.provider ?? null,
    credits: usage.credits ?? null,
    runtime_elapsed_ms: usage.runtimeElapsedMs ?? null,
    context_usage_percent: usage.contextUsagePercent ?? null,
    accuracy: usage.accuracy,
    derived_fields: usage.derivedFields,
    estimated_fields: usage.estimatedFields,
  };
}

/**
 * Generation API（第三关 §6.1 / 顺序书 5.3 · new generation）：
 * `POST /api/v1/conversations/:conversation_id/generations` —— 幂等，202。
 * - 请求体可选 `{ message_ids: [...] }`（显式 Trigger；缺省 = 自动 per-message 未答复判定）；
 * - **创建即快照**（runtime / system_prompt / 最终 input link）；单会话 active 唯一
 *   （应用层 + DB partial unique index 双保险 → `409 generation_in_progress`）；
 * - Idempotency replay 由 4.7 插件在 preHandler 短路（同 key 同 body 重放原 202 + 原 generation_id）。
 * 5.6 追加 `POST /api/v1/generations/:generation_id/retry`（幂等，202）——复用原快照创建子 Generation。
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
            manual_memory_query: { type: 'string', minLength: 1, maxLength: 2000 },
          },
        },
      },
    },
    async (req, reply) => {
      const { conversation_id } = req.params as { conversation_id: string };
      const body = req.body as { message_ids?: string[]; manual_memory_query?: string } | null;
      let result: GenerationCreateResult;
      try {
        result = await traceSend(req, 'generation', () => deps.createService.create({
          conversationId: conversation_id,
          triggerMessageIds: body?.message_ids,
          manualMemoryQuery: body?.manual_memory_query,
        }));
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

  // 5.6 retry：`POST /api/v1/generations/:generation_id/retry`（幂等，202）
  // 复用原 Generation 完整 Context Snapshot（runtime_snapshot / system_prompt_snapshot /
  // 最终 input snapshot / is_trigger），创建子 Generation（parent_generation_id），不重新拼上下文。
  // Idempotency replay 先于 active 检查（同 key 重试即使子 Generation running 也重放原 202）。
  app.post(
    '/api/v1/generations/:generation_id/retry',
    {
      config: { idempotent: true, resourceType: GENERATION_RESOURCE_TYPE },
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const { generation_id } = req.params as { generation_id: string };
      const result = await deps.retryService.retry({ generationId: generation_id });
      req.idemResourceId = result.generationId;
      reply.code(202);
      return { generation: toGenerationCreatedDto(result) };
    },
  );

  // 5.4 终态快照 GET：`GET /api/v1/generations/:generation_id`
  // 权威快照（runtime_snapshot / system_prompt_snapshot / trigger / context / output / usage / error）。
  app.get('/api/v1/generations/:generation_id', async (req) => {
    const repo = deps.generationRepo;
    if (repo === undefined || deps.linkRepo === undefined || deps.messageRepo === undefined || deps.usageRepo === undefined) {
      throw new AppError('internal_error', { message: 'generation snapshot GET 未启用' });
    }
    const { generation_id } = req.params as { generation_id: string };
    const gen = await repo.findById(generation_id);
    if (gen === undefined) {
      throw new AppError('not_found', { message: `Generation ${generation_id} 不存在` });
    }

    const links = await deps.linkRepo.listByGeneration(generation_id);
    const inputLinks = links.filter((l) => l.direction === 'input');
    const outputLinks = links.filter((l) => l.direction === 'output');

    // Trigger 摘要（input links is_trigger=true，按 seq_in_generation）
    const triggerIds = inputLinks.filter((l) => l.isTrigger).map((l) => l.messageId);
    const triggerMsgs = triggerIds.length > 0 ? await deps.messageRepo.listByIds(triggerIds) : [];
    const triggerById = new Map(triggerMsgs.map((m) => [m.id, m]));
    const trigger_messages = inputLinks
      .filter((l) => l.isTrigger)
      .map((l) => {
        const m = triggerById.get(l.messageId);
        return { message_id: l.messageId, conversation_seq: m?.conversationSeq ?? null, content: l.contentSnapshot };
      });

    // output 消息（output links + message 行）
    const outputIds = outputLinks.map((l) => l.messageId);
    const outputMsgs = outputIds.length > 0 ? await deps.messageRepo.listByIds(outputIds) : [];
    const outputById = new Map(outputMsgs.map((m) => [m.id, m]));
    const output_messages = outputLinks.map((l) => {
      const m = outputById.get(l.messageId);
      return {
        message_id: l.messageId,
        conversation_seq: m?.conversationSeq ?? null,
        created_at: m?.createdAt.toISOString() ?? null,
        role: l.roleSnapshot,
        content: l.contentSnapshot,
        seq_in_generation: l.seqInGeneration,
      };
    });

    const usage = await deps.usageRepo.getByGeneration(generation_id);

    // 6.1 快照工具信息只带摘要（6-8）：tool_call 行完整结果不进入快照，经 GET /tool-calls/:id 取。
    const tool_calls =
      deps.toolCallRepo === undefined
        ? undefined
        : (await deps.toolCallRepo.listByGeneration(generation_id)).map((c) => ({
            tool_call_id: c.id,
            call_seq: c.callSeq,
            tool_name: c.toolName,
            status: c.status,
            result: c.status === 'completed' ? summarizeToolResult(c.result).value : null,
            error:
              c.status === 'failed'
                ? { code: c.errorCode, message: (c.errorDetail as { message?: unknown } | null)?.message ?? null }
                : null,
          }));

    return {
      generation: {
        generation_id: gen.id,
        status: gen.status,
        runtime_snapshot: toPublicRuntimeSnapshot(gen.runtimeSnapshot as GenerationCreateResult['runtimeSnapshot']),
        system_prompt_snapshot: publicSystemPrompt(gen.systemPromptSnapshot,gen.runtimeSnapshot as GenerationCreateResult['runtimeSnapshot']),
        trigger_messages,
        context: {
          system_prompt: publicSystemPrompt(gen.systemPromptSnapshot,gen.runtimeSnapshot as GenerationCreateResult['runtimeSnapshot']),
          message_count: inputLinks.length,
          assembled_by: 'ContextAssembler',
        },
        output_messages,
        usage: toUsageDto(usage),
        tool_calls,
        // 8.1（8-4）：失败快照错误信封补齐 user_message / technical_details / request_id
        // （加法，不改 code/message 语义；技术细节为静态脱敏字段，Secret 零泄漏）。
        error:
          gen.status === 'failed'
            ? {
                code: gen.errorCode ?? 'internal_error',
                message: 'generation failed',
                user_message: envelopeDefaultsFor(gen.errorCode ?? 'internal_error').userMessage,
                technical_details: envelopeDefaultsFor(gen.errorCode ?? 'internal_error').technicalDetails,
                request_id: req.id,
              }
            : null,
        started_at: gen.startedAt?.toISOString() ?? null,
        finished_at: gen.finishedAt?.toISOString() ?? null,
      },
    };
  });

  // 5.5 abort：`POST /api/v1/generations/:generation_id/abort`
  // 幂等；唯一终态 `generation.aborted`；abort vs complete/failed 竞态由 DB terminal CAS 裁决
  // （谁先 active → terminal 谁赢；CAS 输方幂等返回当前终态，不补事件，不双终态）。
  app.post('/api/v1/generations/:generation_id/abort', async (req, reply) => {
    const service = deps.abortService;
    if (service === undefined) {
      throw new AppError('internal_error', { message: 'generation abort 未启用' });
    }
    const { generation_id } = req.params as { generation_id: string };
    const result = await service.abort(generation_id);
    reply.code(200);
    return { generation: { generation_id: result.generationId, status: result.status } };
  });
}
