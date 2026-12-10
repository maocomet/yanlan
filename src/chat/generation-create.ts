import { bindSendGeneration, startSendPhase, timeSendPhase } from '../diagnostics/send-latency.js';
import type {HybridRecallService,HybridPrefetch} from '../memory-retrieval/hybrid.js';
import {CALL_STARTED_INSTRUCTION,CALL_ENDED_INSTRUCTION,buildCallInterruptedInstruction} from '../call/service.js';
import {VOICE_PROMPT} from '../tts/service.js';
import {STICKER_PROMPT} from '../stickers/parser.js';
import {hasPendingUserSend} from './pending-send.js';
import {runtimeIdentity} from '../rotation/service.js';
import {pendingReadingSummaries} from '../reading/summaries.js';
import { ccSupportsImages } from '../cc-worker/input.js';
import { parseModelsByProvider } from '../provider-model/parsers.js';
import { kiroSessionHasUnverifiedCompaction } from '../context/native-context-index.js';
import{nativeRecallEntries,kiroNativeRecallEntries}from'../context/native-recall.js';
import{fitDeduplicatedRecall}from'../context/recall-dedup.js';
import{deliveredEpochRecallIds,MAX_RECALL_UNITS}from'../context/recall-epoch-ledger.js';
import{assertNoLaterWakeup,wakeupMessage,type WakeupTrigger}from'../wakeup/trigger.js';
import{currentEpoch,assertCurrentEpoch}from'../rotation/epoch.js';
import{resolveContextBudget,resolveMaintenanceBudget,maintenanceToolGrowthReserve}from'../context/budget.js';
import {withMemoryReference} from '../context/memory-reference.js';
import {sql} from 'drizzle-orm';
import {selectTurn,assertTurnVersion,assertSingleTriggerSource} from './turn-selection.js';
import { ContextAssembler } from '../context/index.js';
import { MessageTimeStore } from '../context/message-time-store.js';
import type { DbClient, TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import { type MemoryRecallService } from '../memory-recall/index.js';
import { activeSessionForPlan, computeCcConfigHash, planCcSession, type FrozenCcSessionPlan } from '../cc-worker/index.js';
import { filterKiroTools, planKiroSession, type FrozenKiroSessionPlan } from '../kiro-acp/index.js';
import { isAttachmentContentPart, messageTextContent, type AttachmentCapabilities, type RuntimeToolDeclaration } from '../runtime/types.js';
import {
  CcGenerationRunRepository,
  CcSessionBindingRepository,
  ConversationRepository,
  ExternalRuntimeConfigRepository,
  GenerationAttachmentLinkRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageRepository,
  MessageRevisionRepository,
  ProviderConnectionRepository,
  ProviderModelRepository,
  RuntimeConfigRepository,
  type GenerationAttachmentLinkNew,
  type GenerationMessageLinkNew,
  type RuntimeConfigRow,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { resolveAttachmentCapabilities } from './capabilities.js';
import type {
  RuntimeSnapshot,
  GenerationCreateInput,
  GenerationCreateResult,
  GenerationExecutor,
  GenerationTriggerDto,
  RuntimeBackendSnapshot,
} from './types.js';
import { toRuntimeSnapshot } from './types.js';
import { normalizeProviderBaseUrl, ProviderEndpointPolicyError, type ProviderEndpointPolicy } from '../provider-endpoint-policy.js';

/**
 * 5.3 Generation 创建服务（第三关 §6.1 / 顺序书 5.3 · new generation）。
 *
 * 检查顺序（硬约束 9：**Idempotency replay 先于 active 检查**）：
 * - Idempotency replay 由 4.7 插件在 preHandler 短路完成（同 key 同 body 重放原 202，
 *   **即使原 Generation 正在 running 也不 409**）——本服务只处理"新 key 放行"路径；
 * - 应用层 active Generation 检查（`findActiveByConversation`）→ 有 → `409 generation_in_progress`；
 * - 真正并发时由 DB `generation_single_active_idx`（partial unique index）兜底，
 *   冲突统一映射 `409 generation_in_progress`（不暴露 PG 原始错误）。
 *
 * **创建即快照，单事务**：`insert generation`（`status='pending'` + `runtime_snapshot` +
 * `system_prompt_snapshot` + `runtime_config_id`）+ `insert generation_message_link`
 * （`direction='input'`、`content_snapshot`、`is_trigger`、`seq_in_generation`）——
 * 只记录 ContextAssembler 过滤 + 确定性截断后**最终实际提交给 Runtime 的输入**（被截断的不记录）。
 *
 * **runtime_snapshot 真正冻结**（5.3 Review）：创建时解析 backend（provider_connection /
 * external_runtime_config）并把执行所需全部非 Secret 配置值 + secret_ref 冻结进 snapshot；
 * 5.4 执行据此 + SecretStore(ref) 构造请求，不得按 id 重读 mutable config。
 *
 * **调度边界**（5.3 Review）：generation + input links **先 durable commit**，commit 后才调用
 * executor；executor 的同步 throw / Promise reject **不得**把已成功创建的 Generation 反转成
 * "创建失败"——捕获并记录，不 rollback/delete 已 commit Generation，不产生 unhandled rejection。
 */

/** 仅创建类 POST 幂等记录 resource_type（第三关 §5.23）。 */
export const GENERATION_RESOURCE_TYPE = 'generation';

/** 服务日志（pino 子集；warn 用于 executor 调度失败记录）。 */
export interface GenerationCreateLogger {
  info: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface GenerationCreateDeps {
  hybridRecall?:HybridRecallService;
  hybridPrefetch?:HybridPrefetch;
  beforeNormal?:(conversationId:string)=>Promise<void|(()=>void)>;
  tx: Pick<TransactionManager,"tx">;
  conversationRepo: Pick<ConversationRepository, 'findById'>;
  generationRepo: Pick<GenerationRepository, 'findActiveByConversation'>;
  runtimeConfigRepo: Pick<RuntimeConfigRepository, 'findByAgent'>;
  providerConnectionRepo: Pick<ProviderConnectionRepository, 'findById'>;
  /** Tests only: trusted local Provider endpoints. Production omits this and uses strict policy. */
  providerEndpointPolicy?: ProviderEndpointPolicy;
  externalRuntimeConfigRepo: Pick<ExternalRuntimeConfigRepository, 'findById'>;
  messageRepo: Pick<MessageRepository, 'listByIds'>;
  assembler: ContextAssembler;
  /**
   * Gate 4a：`provider_model` 查询（capability 首选来源 `input_modalities`）。
   * 缺省未提供 → 附件能力只按 runtime_config.capabilities + provider 保守覆盖解析（无模型级 input_modalities）。
   */
  providerModelRepo?: Pick<ProviderModelRepository, 'findByConnectionAndModel'>;
  /**
   * 6.0 Agent 工具集解析器（6-2）：返回本 Agent 模型可见的 `RuntimeToolDeclaration[]`，
   * 创建时解析并冻结进 `runtime_snapshot.tools`（创建即固定，配置变化下代生效）。
   * 缺省未提供 → 空工具集（5.x 行为不变：snapshot 无 tools 字段）；生产由 composition root
   * 注入 `resolveAgentTools`（app.ts）。
   */
  toolSetResolver?: (agentId: string) => Promise<RuntimeToolDeclaration[]>;
  /** Gate 7：后端 Tool Runtime 上的只读召回；缺省未装配 = 仅冻结 disabled/unsupported 由调用方决定。 */
  memoryRecall?: {recall:(request:Parameters<MemoryRecallService['recall']>[0],client?:DbClient)=>ReturnType<MemoryRecallService['recall']>};
  voice?:{freeze:(agent:string)=>Promise<import('../tts/provider.js').VoiceConfig|undefined>};
  stickers?:import('../stickers/service.js').StickerService;
  contextClient?:DbClient;
  ccSessionBindingRepo?: Pick<CcSessionBindingRepository, 'findByConversation'>;
  ccGenerationRunRepoFactory?: (client: DbClient) => Pick<CcGenerationRunRepository, 'create'>;
  ccSessionBindingRepoFactory?: (client: DbClient) => Pick<CcSessionBindingRepository, 'upsert'>;
  kiroCliEnabled?: boolean;
  kiroCompanionEnabled?: boolean;
  kiroToolsEnabled?: boolean;
  kiroMemoryEnabled?: boolean;
  kiroWorkspaceRoot?: string;
  kiroSessionBindingRepo?: Pick<KiroSessionBindingRepository, 'findByConversation'>;
  kiroGenerationRunRepoFactory?: (client: DbClient) => Pick<KiroGenerationRunRepository, 'create'>;
  kiroSessionBindingRepoFactory?: (client: DbClient) => Pick<KiroSessionBindingRepository, 'upsert'>;
  /** 5.4 编排入口；本阶段缺省 stub（测试注入 fake 证明"调度被调用"）。 */
  executor?: GenerationExecutor;
  /**
   * 事务内 link 仓储构造（测试注入失败工厂验证事务回滚；生产缺省按 tx client 构造）。
   * 必须用事务 client 构造仓储，保证 generation + link 原子回滚。
   */
  linkRepoFactory?: (client: DbClient) => Pick<GenerationMessageLinkRepository, 'create'> & Partial<Pick<GenerationMessageLinkRepository, 'createMany'>>;
  /**
   * Gate 4a：事务内 `generation_attachment_link` 仓储构造（测试注入失败工厂验证事务回滚；
   * 生产缺省按 tx client 构造）。必须用事务 client，保证 attachment 快照与 generation 原子回滚。
   */
  attachmentLinkRepoFactory?: (client: DbClient) => Pick<GenerationAttachmentLinkRepository, 'create'> & Partial<Pick<GenerationAttachmentLinkRepository, 'createMany'>>;
  log?: GenerationCreateLogger;
}

/** PG unique violation 错误形态（duck-type，不 import pg 类型）。 */
interface PgUniqueViolationLike {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

/**
 * 是否 `generation_single_active_idx` 冲突（DB partial unique index 兜底）。
 * drizzle-orm 会把原始 pg 错误包进 `DrizzleQueryError.cause`（code/constraint 在 cause 上），
 * 因此沿 cause 链查找，避免把真正的并发冲突误报为 500。
 * 5.6 retry 复用（创建子 Generation 同样受 single-active 约束）。
 */
export function isSingleActiveViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur !== null && typeof cur === 'object'; depth += 1) {
    const e = cur as PgUniqueViolationLike;
    if (e.code === '23505' && e.constraint === 'generation_single_active_idx') return true;
    cur = e.cause;
  }
  return false;
}

export class GenerationCreateService {
  constructor(private readonly deps: GenerationCreateDeps) {}

  async freezeForMaintenance(agentId:string,tools:RuntimeToolDeclaration[]){
    const config=await this.deps.runtimeConfigRepo.findByAgent(agentId);
    if(!config||(config.capabilities as Record<string,unknown>)?.tools===false)throw new AppError('provider_unconfigured',{message:'整理需要已配置且支持工具的模型'});
    const backend=await this.resolveBackend(config);
    const metadata=backend.kind==='provider'?await this.deps.providerModelRepo?.findByConnectionAndModel(backend.connection.id,config.model):undefined;
    const snapshot=toRuntimeSnapshot(config,backend,{tools});
    const policy=resolveMaintenanceBudget({runtimeType:config.runtimeType,model:config.model,contextLength:metadata?.contextLength,rawMetadata:metadata?.rawMetadata,baseUrl:snapshot.base_url,params:config.params as Record<string,unknown>??{},capabilities:config.capabilities as Record<string,unknown>??{},tools});
    policy.budget.maintenanceToolGrowthReserve=maintenanceToolGrowthReserve(policy.budget.inputTokens);
    snapshot.params=policy.params;
    return{config,snapshot,budget:policy.budget,attachmentCapabilities:await this.resolveAttachmentCapabilities(config,backend)};
  }

  async inspectLastTurn(
    conversationId: string,
    messageId: string,
    expectedVersion?: number,
    expectedContent?: string,
  ) {
    return this.deps.tx.tx(async (client) => {
      const conv = await new ConversationRepository(client).lockById(
        conversationId,
      );
      if (!conv || conv.deletedAt !== null)
        throw new AppError('not_found', {
          message: 'conversation unavailable',
        });
      const runtime = await new RuntimeConfigRepository(client).findByAgent(
        conv.agentId,
      );
      if (!runtime || runtime.runtimeType === 'external')
        throw new AppError('invalid_state', {
          message: 'last-turn editing is API-only',
          userMessage: '此功能仅支持普通 API 会话，Claude P 会话暂不支持',
        });
      const rows = await client.execute(
        sql`SELECT id FROM message WHERE conversation_id=${conversationId} AND author_kind='user' AND deleted_at IS NULL ORDER BY conversation_seq DESC LIMIT 1`,
      );
      if (rows.rows[0]?.id !== messageId)
        throw new AppError('invalid_state', {
          message: 'only last user message can be regenerated',
        });
      await assertNoLaterWakeup(client,conversationId,messageId);
      await assertSingleTriggerSource(client, messageId);
      if (expectedVersion !== undefined)
        await assertTurnVersion(client, messageId, expectedVersion);
      if (
        expectedContent !== undefined &&
        (await new MessageRepository(client).findById(messageId))?.content !==
          expectedContent
      )
        throw new AppError('version_conflict', { message: 'message changed' });
      return {
        active: await new GenerationRepository(client).findActiveByConversation(
          conversationId,
        ),
      };
    });
  }
  async regenerateLastTurn(input: {
    conversationId: string;
    messageId: string;
    expectedContent: string;
    content?: string;
    expectedVersion: number;
  }) {
    const release=await this.deps.beforeNormal?.(input.conversationId);
    try{return await this.regeneratePrepared(input);}finally{release?.();}
  }
  private async regeneratePrepared(input: {conversationId:string;messageId:string;expectedContent:string;content?:string;expectedVersion:number}) {
    // Revalidate after abort under the same lock as normal message creation.
    const hybridPrefetch=await this.deps.hybridRecall?.prepare({conversationId:input.conversationId,triggerMessageIds:[input.messageId]},{messageId:input.messageId,originalContent:input.expectedContent,content:input.content??input.expectedContent});
    let result!: GenerationCreateResult;
    await this.deps.tx.tx(async (client) => {
      const owner=await new ConversationRepository(client).findById(input.conversationId);
      if(owner)await client.execute(sql`SELECT id FROM ai_actor WHERE id=${owner.agentId} FOR UPDATE`);
      const conv = await new ConversationRepository(client).lockById(
        input.conversationId,
      );
      if (!conv || conv.deletedAt !== null)
        throw new AppError('not_found', {
          message: 'conversation unavailable',
        });
      const runtime = await new RuntimeConfigRepository(client).findByAgent(
        conv.agentId,
      );
      if (!runtime || runtime.runtimeType === 'external')
        throw new AppError('invalid_state', {
          message: 'last-turn editing is API-only',
        });
      await assertNoLaterWakeup(client,input.conversationId,input.messageId);
      const last = await client.execute(
        sql`SELECT id FROM message WHERE conversation_id=${input.conversationId} AND author_kind='user' AND deleted_at IS NULL ORDER BY conversation_seq DESC LIMIT 1`,
      );
      if (last.rows[0]?.id !== input.messageId)
        throw new AppError('invalid_state', {
          message: 'only last user message can be regenerated',
        });
      if (
        await new GenerationRepository(client).findActiveByConversation(
          input.conversationId,
        )
      )
        throw new AppError('generation_in_progress', {
          message: 'abort not complete',
        });
      const prior=(await client.execute(sql`SELECT g.runtime_snapshot FROM chat_turn_selection t JOIN generation g ON g.id=t.generation_id WHERE t.message_id=${input.messageId}`)).rows[0];
      if(prior)await assertCurrentEpoch(client,input.conversationId,prior.runtime_snapshot as RuntimeSnapshot);
      await assertSingleTriggerSource(client, input.messageId);
      await assertTurnVersion(client, input.messageId, input.expectedVersion);
      const messages = new MessageRepository(client),
        old = await messages.lockById(input.messageId);
      if (!old || old.content !== input.expectedContent)
        throw new AppError('version_conflict', {
          message: 'message changed; refresh before editing',
        });
      if (input.content !== undefined && input.content !== old.content) {
        if (!input.content.trim())
          throw new AppError('validation_error', { message: 'empty message' });
        const revisions = new MessageRevisionRepository(client);
        await revisions.create({
          id: ulid(),
          messageId: old.id,
          revisionSeq: await revisions.nextRevisionSeq(old.id),
          contentBefore: old.content,
          editedAt: new Date(),
          editedBy: 'user',
        });
        await messages.update(old.id, {
          content: input.content,
          editedAt: new Date(),
        });
        await this.deps.stickers?.resolveAndPersistMessage(
          {
            messageId: old.id,
            conversationId: input.conversationId,
            role: 'user',
            content: input.content,
          },
          client,
        );
      }
      const nested = new GenerationCreateService({
        ...this.deps,
        hybridPrefetch,
        tx: { tx: (fn) => fn(client) },
        conversationRepo: new ConversationRepository(client),
        generationRepo: new GenerationRepository(client),
        runtimeConfigRepo: new RuntimeConfigRepository(client),
        providerConnectionRepo: new ProviderConnectionRepository(client),
        externalRuntimeConfigRepo: new ExternalRuntimeConfigRepository(client),
        messageRepo: messages,
        providerModelRepo: new ProviderModelRepository(client),
        assembler: this.deps.assembler.withClient(client),
        executor: undefined,
        contextClient:client,
      });
      const previous = await client.execute(
        sql`SELECT generation_id FROM chat_turn_selection WHERE message_id=${input.messageId}`,
      );
      result = await nested.create({
        conversationId: input.conversationId,
        triggerMessageIds: [input.messageId],
        parentGenerationId: previous.rows[0]?.generation_id as
          | string
          | undefined,
      });
      await new ConversationRepository(client).touch(input.conversationId);
    });
    // Commit first. Model execution never runs inside the edit transaction.
    try {
      await this.deps.executor?.(result.generationId);
    } catch {
      this.deps.log?.warn?.('last-turn generation scheduling deferred');
    }
    return result;
  }

  async createReading(conversationId:string,reading:NonNullable<GenerationCreateInput['reading']>){return this.createNormal({conversationId,reading});}

  async createWakeup(conversationId:string,wakeup:WakeupTrigger){return this.createNormal({conversationId,wakeup});}

  async create(input: GenerationCreateInput): Promise<GenerationCreateResult> {
    if(this.deps.contextClient)return this.createPrepared(input);
    const release=await this.deps.beforeNormal?.(input.conversationId);
    try{return await this.createNormal(input);}finally{release?.();}
  }
  private async createNormal(input:GenerationCreateInput):Promise<GenerationCreateResult>{
    const hybridPrefetch=await this.deps.hybridRecall?.prepare(input);
    let releaseLocks: ReturnType<typeof startSendPhase>;
    const result = await this.deps.tx.tx(async client => {
      const owner=await new ConversationRepository(client).findById(input.conversationId);
      if (owner) {
        await timeSendPhase('generation_actor_lock_query', () =>
          client.execute(sql`SELECT id FROM ai_actor WHERE id=${owner.agentId} FOR UPDATE`));
        releaseLocks = startSendPhase('generation_actor_lock_held');
      }
      await timeSendPhase('generation_conversation_lock_query', () => new ConversationRepository(client).lockById(input.conversationId));
      const nested=new GenerationCreateService({...this.deps,hybridPrefetch,contextClient:client,tx:{tx:fn=>fn(client)},
        conversationRepo:new ConversationRepository(client),generationRepo:new GenerationRepository(client),
        runtimeConfigRepo:new RuntimeConfigRepository(client),providerConnectionRepo:new ProviderConnectionRepository(client),
        externalRuntimeConfigRepo:new ExternalRuntimeConfigRepository(client),messageRepo:new MessageRepository(client),
        providerModelRepo:new ProviderModelRepository(client),assembler:this.deps.assembler.withClient(client),executor:undefined});
      return nested.createPrepared(input);
    }, 'generation').finally(() => releaseLocks?.());
    if(!input.wakeup&&!input.reading&&this.deps.executor)try{await this.deps.executor(result.generationId);}catch{this.deps.log?.warn?.('Generation scheduling failed after durable creation');}
    return result;
  }
  private async createPrepared(input: GenerationCreateInput): Promise<GenerationCreateResult> {
    // 1. 会话存在性 + 历史只读（5.1 最终 Review：deleted Conversation 不建新 Generation）。
    const conv = await this.deps.conversationRepo.findById(input.conversationId);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${input.conversationId}` });
    }
    if (conv.deletedAt !== null) {
      throw new AppError('invalid_state', {
        message: 'conversation is deleted (read-only)',
        userMessage: '会话已删除，历史只读，不可创建新 Generation',
      });
    }

    if(input.wakeup){const r=(await this.deps.contextClient!.execute(sql`SELECT id FROM wakeup_run_v1 WHERE id=${input.wakeup.runId} AND conversation_id=${input.conversationId} AND agent_id=${conv.agentId} AND status='running' AND generation_id IS NULL AND NOT cancel_requested AND lease_until>now() FOR UPDATE`)).rows[0];if(!r)throw new AppError('invalid_state',{message:'wakeup lease unavailable'});}

    if(input.reading){
      const r=input.reading;
      const valid=(await this.deps.contextClient!.execute(sql`SELECT w.id FROM reading_work_v1 w JOIN reading_task_v1 t ON t.id=w.task_id JOIN reading_room_v1 r ON r.id=t.room_id WHERE w.id=${r.workId} AND t.id=${r.taskId} AND w.status='running' AND w.lease_token=${r.leaseToken} AND w.lease_until>now() AND w.generation_id IS NULL AND t.parent_conversation_id=${conv.id} AND t.agent_id=${conv.agentId} AND t.status IN ('queued','active','closing') AND r.status IN ('active','closing') AND (r.status='active' OR ${r.kind==='finish'}) FOR UPDATE OF w,t`)).rows.length;
      if(!valid)throw new AppError('invalid_state',{message:'共读执行租约或绑定已失效'});
      if(await hasPendingUserSend(this.deps.contextClient!,conv.id))throw new AppError('generation_in_progress',{message:'主聊天有待处理的发送，共读暂缓'});
    }
    // 2. message_ids 语义（5.3 Review）：显式空数组 `[]` → 409，禁止静默退回自动模式。
    if (input.triggerMessageIds !== undefined && input.triggerMessageIds.length === 0) {
      throw new AppError('invalid_state', {
        message: 'message_ids 显式为空数组，禁止静默退回自动模式',
        userMessage: 'message_ids 不能为空数组（缺省该字段才走自动选择）',
      });
    }

    // 3. 应用层 active Generation 检查（并发兜底由 DB partial unique index，见步骤 6）。
    const active = await this.deps.generationRepo.findActiveByConversation(input.conversationId);
    if (active !== undefined) {
      throw new AppError('generation_in_progress', {
        message: `conversation ${input.conversationId} already has an active generation ${active.id}`,
        userMessage: '该会话已有进行中的生成，请等待完成后再试',
        generationId: active.id,
      });
    }

    // 5(前置). 解析 Runtime backend（Gate 4a capabilities 解析需要 provider + model）。
    const runtimeConfig = await this.deps.runtimeConfigRepo.findByAgent(conv.agentId);
    if (runtimeConfig === undefined) {
      throw new AppError('provider_unconfigured', {
        message: `agent ${conv.agentId} has no runtime_config`,
        userMessage: '该 Agent 尚未配置运行环境，无法创建生成',
      });
    }
    const backend = await this.resolveBackend(runtimeConfig);
    const isKiroRuntime = backend.kind === 'kiro-cli';

    if (isKiroRuntime) {
      if (!this.deps.kiroCompanionEnabled && (input.call || input.reading || input.wakeup)) {
        throw new AppError('validation_error', { message: 'Kiro CLI companion functions are disabled', userMessage: 'Kiro CLI 的陪伴功能尚未启用' });
      }
      if (input.call && this.deps.contextClient) {
        const call = input.call;
        const turn = (await this.deps.contextClient.execute(sql`
          SELECT t.id FROM call_session_v1 c JOIN call_turn_v1 t ON t.id=c.active_turn_id AND t.call_id=c.id
          WHERE c.id=${call.callId} AND c.conversation_id=${conv.id} AND c.agent_id=${conv.agentId} AND c.status='active'
            AND t.id=${call.turnId} AND t.conversation_id=${conv.id} AND t.status='generating'
            AND t.user_message_id=${input.triggerMessageIds?.[0] ?? ''} AND t.generation_id IS NULL
          FOR UPDATE OF c,t
        `)).rows[0];
        if (!turn) throw new AppError('invalid_state', { message: 'Call turn no longer active' });
      } else if (this.deps.kiroCompanionEnabled && this.deps.contextClient &&
        (await this.deps.contextClient.execute(sql`SELECT id FROM call_session_v1 WHERE conversation_id=${conv.id} AND status='active'`)).rows.length
      ) {
        throw new AppError('generation_in_progress', { message: 'Conversation is in a call', userMessage: '当前聊天正在通话，请挂断后继续发送。' });
      }
      if ((runtimeConfig.capabilities as Record<string, unknown> | null)?.tools === true && !this.deps.kiroToolsEnabled) {
        throw new AppError('validation_error', {
          message: 'kiro-cli P1 does not support tools or MCP',
          userMessage: 'Kiro CLI 当前版本暂不支持工具或 MCP 调用',
        });
      }
    }

    // 4. 组装 Model Context（只读）：Trigger 选择（自动 / 显式）+ 因果历史 + 确定性截断。
    //    Gate 4a：附件能力校验（§5.2）在 assemble 内完成——所选模型不支持 image/file/audio → 本地
    //    422 unsupported_attachment（指出文件名/类型/模型，**不向上游发请求**）；派生文本未就绪等
    //    边界错误码见 attachment-parts.ts。ContextBudgetExceededError 由 API 层映射 422。
    const generationId=ulid();
    if (!input.reading && !input.wakeup) bindSendGeneration(generationId);
    const kiroToolsAllowed =
      isKiroRuntime &&
      Boolean(this.deps.kiroToolsEnabled) &&
      (runtimeConfig.capabilities as Record<string, unknown> | null)?.tools !== false;
    const resolvedTools =
      (isKiroRuntime && !kiroToolsAllowed) || (runtimeConfig.capabilities as Record<string, unknown>)?.tools === false
        ? []
        : this.deps.toolSetResolver === undefined
          ? []
          : isKiroRuntime
            ? filterKiroTools(await this.deps.toolSetResolver(conv.agentId), {
                memoryEnabled: Boolean(this.deps.kiroMemoryEnabled),
                companion: this.deps.kiroCompanionEnabled ? (input.wakeup ? 'wakeup' : 'main') : undefined,
              })
            : await this.deps.toolSetResolver(conv.agentId);
    const toolDeclarations=(input.reading?.tools??resolvedTools).filter(t=>!(input.wakeup||input.reading)||!t.name.startsWith('artifact_')).map(t=>input.wakeup||input.reading?{...t,...(t.toolbox_catalog?{toolbox_catalog:t.toolbox_catalog.filter(d=>!d.name.startsWith('artifact_'))}:{})}:t);
    const modelMetadata=backend.kind==='provider'?await this.deps.providerModelRepo?.findByConnectionAndModel(backend.connection.id,runtimeConfig.model):undefined;
    const contextBudget=resolveContextBudget({runtimeType:runtimeConfig.runtimeType,model:runtimeConfig.model,baseUrl:backend.kind==='provider'?backend.connection.baseUrl:undefined,contextLength:modelMetadata?.contextLength,params:runtimeConfig.params as Record<string,unknown>??{},capabilities:runtimeConfig.capabilities as Record<string,unknown>??{},tools:toolDeclarations});
    const attachmentCapabilities = await this.resolveAttachmentCapabilities(runtimeConfig, backend, modelMetadata);
    const companionEnabled = !isKiroRuntime || this.deps.kiroCompanionEnabled === true;
    const voice = companionEnabled ? await this.deps.voice?.freeze(conv.agentId) : undefined;
    const useStickers =
      companionEnabled &&
      !input.call &&
      !input.wakeup &&
      !input.reading &&
      Boolean(await this.deps.stickers?.hasActiveStickers(this.deps.contextClient));
    const wakeupTrigger = input.wakeup
      ? {
          ...input.wakeup,
          ...(input.wakeup.timeContext
            ? {}
            : this.deps.contextClient
              ? {
                  timeContext: await new MessageTimeStore(this.deps.contextClient).resolveAndFreezeWakeup(
                    input.conversationId,
                    input.wakeup.runId,
                    input.wakeup.actualAt,
                    isKiroRuntime ? input.wakeup.timezone : undefined,
                  ),
                }
              : {}),
        }
      : undefined;
    const assembleStart = performance.now();
    const assemblePhase = startSendPhase('context_assemble');
    let assembled = await this.deps.assembler.assemble({
      agentId: conv.agentId,
      conversationId: input.conversationId,
      triggerMessageIds: input.triggerMessageIds,
      ...(wakeupTrigger?{internalTrigger:wakeupMessage(wakeupTrigger,isKiroRuntime)}:input.reading?{internalTrigger:input.reading.trigger}:{}),
      attachmentCapabilities,
      retainInterruptedTriggerHistory:input.parentGenerationId===undefined,
      ...(backend.kind === 'provider' ? {unsupportedAttachments:'placeholder' as const,excludeTriggerRounds:true} : {}),
      ...(runtimeConfig.runtimeType === 'external' && (runtimeConfig.params as Record<string, unknown> | null)?.adapter === 'claude-code' ? {unsupportedAttachments:'placeholder' as const} : {}),
      ...(isKiroRuntime ? {unsupportedAttachments:'history-placeholder' as const} : {}),
      model: runtimeConfig.model,
      tokenBudget:contextBudget.inputTokens-(voice?256:0)-(useStickers?96:0),sourceGenerationId:generationId,
    });
    const contextAssembleMs = Math.round(performance.now() - assembleStart);
    assemblePhase?.(assembled.messages.length);

    // 无 Trigger → 本轮无可回答消息，拒绝创建（防空 Generation / 防误刷；fail-closed）。
    // 非空显式 message_ids 过滤后为空同样落到这里。
    if (!input.wakeup&&!input.reading&&assembled.triggerMessageIds.length === 0) {
      throw new AppError('invalid_state', {
        message: 'no unanswered user messages to answer',
        userMessage: '没有待答复的用户消息，无法创建生成',
      });
    }

    // 6.0：解析 Agent 工具集并冻结进 snapshot.tools（6-2 创建即固定；纯只读，先于事务）。
    // 未配置 toolSetResolver → 空工具集（5.x 行为不变）。resolver 抛错 → 创建失败（fail-closed，
    // 不带着不确定的工具集创建 Generation）。

    const triggerText = assembled.messages
      .filter((m) => m.isTrigger === true)
      .map((m) => messageTextContent(m))
      .filter((t) => t.trim() !== '')
      .join('\n');
    const client=this.deps.contextClient!;
    const epoch=await currentEpoch(client,input.conversationId);
    if(epoch&&assembled.triggerMessageIds.length){const oldTriggers=await client.execute(sql`SELECT id FROM message WHERE conversation_id=${input.conversationId} AND id IN (${sql.join(assembled.triggerMessageIds.map(id=>sql`${id}`),sql`,`)}) AND conversation_seq<=${epoch.boundary_user_seq} LIMIT 1`);if(oldTriggers.rows.length)throw new AppError('invalid_state',{message:'旧周期消息不支持重新生成，请继续发送新消息'});}

    const initialized=(epoch?epoch.memory_initialization:(await new ConversationRepository(client).findById(input.conversationId))?.memoryInitialization) as {generationId:string;prompt:string;items:import('../memory-recall/types.js').FrozenMemoryItem[];legacy?:boolean}|null;
    // Formal ALWAYS is live between normal generations; immutable generation snapshots are never rewritten.
    const recallRequest={generationId,poolForDedup:true,includeAlways:true,fullAlways:true,
      agentId:conv.agentId,conversationId:input.conversationId,modeConfig:((runtimeConfig.params??{})as Record<string,unknown>).memory_recall,
      triggerText,manualQuery:input.manualMemoryQuery,toolDeclarations};
    const skipMemoryForKiro = isKiroRuntime && !this.deps.kiroMemoryEnabled;
    const recallStart = performance.now();
    const recallPhase = startSendPhase('classic_recall');
    let memoryRecall=skipMemoryForKiro?undefined:this.deps.hybridRecall
      ?await this.deps.hybridRecall.recall(recallRequest,this.deps.hybridPrefetch,client,assembled.triggerMessageIds,assembled.messages.map(m=>m.messageId))
      :await this.deps.memoryRecall?.recall(recallRequest,client);
    const memoryRecallMs = Math.round(performance.now() - recallStart);
    recallPhase?.(memoryRecall?.items.length);
    const alwaysPrompt=memoryRecall?.promptSections?.always??'';
    const first=!skipMemoryForKiro && (!initialized||initialized.prompt!==alwaysPrompt);
    const init=first?{generationId,prompt:alwaysPrompt,items:(memoryRecall?.items??[]).filter(i=>i.policy==='ALWAYS'),legacy:false}:initialized;
    if(first){
      if(epoch)await client.execute(sql`UPDATE context_epoch_v1 SET memory_initialization=${JSON.stringify(init)}::jsonb WHERE id=${epoch.id}`);
      else await client.execute(sql`UPDATE conversation SET memory_initialization=${JSON.stringify(init)}::jsonb WHERE id=${input.conversationId}`);
    }
    if(memoryRecall&&init)memoryRecall={...memoryRecall,initializationGenerationId:init.generationId,initializedThisGeneration:first,
      items:[...(first?init.items:[]),...memoryRecall.items.filter(i=>i.policy!=='ALWAYS')],
      promptSections:{always:init.prompt,recall:memoryRecall.promptSections?.recall??''}};
    if(memoryRecall?.promptSections)assembled={...assembled,systemPrompt:assembled.systemPrompt+memoryRecall.promptSections.always};
    if(voice)assembled={...assembled,systemPrompt:assembled.systemPrompt+VOICE_PROMPT};
    if(useStickers)assembled={...assembled,systemPrompt:assembled.systemPrompt+STICKER_PROMPT};
    const runtimeParams = (runtimeConfig.params ?? {}) as Record<string, unknown>;
    const isCcRuntime = runtimeConfig.runtimeType === 'external' && runtimeParams.adapter === 'claude-code';
    let ccPlan: FrozenCcSessionPlan | undefined;
    let ccBinding: Awaited<ReturnType<CcSessionBindingRepository['findByConversation']>>;
    if (isCcRuntime) {
      if (this.deps.ccSessionBindingRepo === undefined) {
        throw new AppError('provider_unconfigured', { message: 'Claude Code session repository is not configured' });
      }
      ccBinding = await this.deps.ccSessionBindingRepo.findByConversation(input.conversationId);
      const configHash = computeCcConfigHash({
        model: runtimeConfig.model,
        systemPrompt: assembled.systemPrompt.replace(STICKER_PROMPT, ''),
        tools: resolvedTools,
        capabilities: runtimeConfig.capabilities,
        params: Object.fromEntries(Object.entries(runtimeParams).filter(([key]) => key !== 'cc_session')),
      });
      ccPlan = planCcSession(ccBinding, configHash, input.forkedFromCcSessionId);
      if(input.reading&&ccPlan.mode==='fork')ccPlan={mode:'new',configHash,clearActiveSession:true,rebuildReason:'configuration_changed'};
      if(epoch && ccBinding?.contextEpochId!==epoch.id)ccPlan={mode:'new',configHash,clearActiveSession:true,rebuildReason:'context_epoch_changed'};
      if(ccPlan.clearActiveSession&&ccBinding?.forkedFromConversationId&&!ccBinding.ccSessionId){
        throw new AppError('invalid_state',{message:'Fork source configuration or epoch has changed',userMessage:'源会话配置或上下文周期已变化；请先在源会话发送一条消息，再创建分叉，避免遗漏历史。'});
      }
      // Saved in the same transaction BEFORE the binding is replaced. No native transcript files are touched.
      if(ccPlan.clearActiveSession&&ccBinding?.ccSessionId)ccPlan.previousBinding={
        conversationId:ccBinding.conversationId,ccSessionId:ccBinding.ccSessionId,configHash:ccBinding.configHash,
        rebuildReason:ccPlan.rebuildReason??'configuration_changed',contextEpochId:ccBinding.contextEpochId,status:ccBinding.status,processId:ccBinding.processId,activeGenerationId:ccBinding.activeGenerationId,
        forkedFromConversationId:ccBinding.forkedFromConversationId,forkedFromSessionId:ccBinding.forkedFromSessionId,
        createdAt:ccBinding.createdAt.toISOString(),updatedAt:ccBinding.updatedAt.toISOString(),lastSeenAt:ccBinding.lastSeenAt.toISOString(),
      };
    }
    let kiroPlan: FrozenKiroSessionPlan | undefined;
    let kiroBinding: Awaited<ReturnType<KiroSessionBindingRepository['findByConversation']>>;
    if (isKiroRuntime) {
      kiroBinding = await this.deps.kiroSessionBindingRepo?.findByConversation(input.conversationId);
      const nonTriggerMessages = assembled.messages.filter((m) => m.isTrigger !== true);
      let expectedPreviousMessageId =
        nonTriggerMessages.length > 0 ? nonTriggerMessages[nonTriggerMessages.length - 1]!.messageId : null;
      let historyEditStamp: string | null = null;
      let lastGenerationCompactedUnverified = false;
      if (client && typeof (client as { execute?: unknown }).execute === 'function') {
        try {
          if (assembled.triggerMessageIds.length > 0) {
            const triggerList = sql.join(assembled.triggerMessageIds.map((id) => sql`${id}`), sql`,`);
            const retained = this.deps.kiroCompanionEnabled ? nonTriggerMessages.filter(m => m.role === 'assistant').map(m => m.messageId) : [];
            const interveningSummary = retained.length ? sql`AND NOT (
              coalesce(source_event->>'kind','')='reading_summary' AND id IN (${sql.join(retained.map(id=>sql`${id}`),sql`,`)})
            )` : sql``;
            const prevRow = (
              await client.execute<{ id: string }>(
                sql`SELECT id FROM message WHERE conversation_id = ${input.conversationId} AND deleted_at IS NULL AND hidden = false AND id NOT IN (${triggerList}) AND conversation_seq < (SELECT min(conversation_seq) FROM message WHERE conversation_id = ${input.conversationId} AND id IN (${triggerList})) ${interveningSummary} ORDER BY conversation_seq DESC LIMIT 1`,
              )
            ).rows[0];
            expectedPreviousMessageId = prevRow?.id ?? null;
          }
          const editRow = (
            await client.execute<{ max_edit: string | null }>(
              sql`SELECT max(edited_at)::text AS max_edit FROM message WHERE conversation_id = ${input.conversationId} AND deleted_at IS NULL AND edited_at IS NOT NULL`,
            )
          ).rows[0];
          historyEditStamp = editRow?.max_edit ?? null;
          if (kiroBinding?.kiroSessionId) {
            const compactRow = (
              await client.execute<{ id: string }>(
                kiroSessionHasUnverifiedCompaction(conv.agentId, input.conversationId, kiroBinding.kiroSessionId),
              )
            ).rows[0];
            lastGenerationCompactedUnverified = Boolean(compactRow?.id);
          }
        } catch {
          // Minimal unit mocks without raw execute skip edit stamp / previous message queries.
        }
      }
      kiroPlan = planKiroSession({
        binding: kiroBinding
          ? {
              kiroSessionId: kiroBinding.kiroSessionId,
              cwd: kiroBinding.cwd,
              configHash: kiroBinding.configHash,
              contextEpochId: kiroBinding.contextEpochId ?? null,
              lastMessageId: kiroBinding.lastMessageId ?? null,
              status: kiroBinding.status,
            }
          : undefined,
        workspaceRoot: this.deps.kiroWorkspaceRoot ?? './data/kiro-workspaces',
        agentId: conv.agentId,
        conversationId: input.conversationId,
        model: runtimeConfig.model,
        systemPrompt: assembled.systemPrompt,
        currentEpochId: epoch?.id ?? null,
        expectedPreviousMessageId,
        historyEditStamp,
        lastGenerationCompactedUnverified,
        isRetryOrRebuild: input.parentGenerationId !== undefined,
        toolsEnabled: kiroToolsAllowed && toolDeclarations.length > 0,
        tools: toolDeclarations,
      });
    }
    if(memoryRecall){
      const ccContinuation=Boolean(ccPlan&&ccPlan.mode!=='new');
      const kiroContinuation=Boolean(kiroPlan&&kiroPlan.mode!=='new'&&kiroPlan.requestedSessionId);
      const nativeContinuation=ccContinuation||kiroContinuation;
      const hasRecallItems=memoryRecall.items.some(i=>i.policy==='RECALL');
      const nativeReferences=!hasRecallItems
        ? []
        : ccContinuation && ccPlan?.requestedSessionId
          ? await timeSendPhase('claude_native_recall', () => nativeRecallEntries(client, ccPlan.requestedSessionId!, {
            agentId: conv.agentId, conversationId: ccPlan.mode === 'fork'
              ? (ccBinding?.forkedFromConversationId ?? input.conversationId) : input.conversationId,
          }))
          : kiroContinuation && kiroPlan?.requestedSessionId
            ? await timeSendPhase('kiro_native_recall', () => kiroNativeRecallEntries(client, kiroPlan.requestedSessionId!, {
              agentId: conv.agentId, conversationId: input.conversationId,
            }))
            : [];
      const epochDeliveredIds=hasRecallItems
        ?await deliveredEpochRecallIds(client,{
          agentId:conv.agentId,
          conversationId:input.conversationId,
          epochId:epoch?.id??null,
          ccSessionId:ccPlan?.mode==='resume'?ccPlan.requestedSessionId:undefined,
          kiroSessionId:kiroPlan&&kiroPlan.mode!=='new'?kiroPlan.requestedSessionId:undefined,
          kiroCompactedRebuild:kiroPlan?.rebuildReason==='context_compacted',
        })
        :new Set<string>();
      if(hasRecallItems&&ccPlan?.mode==='fork'&&ccBinding?.forkedFromConversationId){
        const parentConv=await new ConversationRepository(client).findById(ccBinding.forkedFromConversationId);
        const forkedIds=await deliveredEpochRecallIds(client,{agentId:conv.agentId,conversationId:ccBinding.forkedFromConversationId,epochId:parentConv?.currentEpochId??null,ccSessionId:ccPlan.requestedSessionId});
        for(const fid of forkedIds)epochDeliveredIds.add(fid);
      }
      const base=assembled;
      const fitted=fitDeduplicatedRecall({snapshot:memoryRecall,generationId,nativeReferences,epochDeliveredIds,recallLimit:MAX_RECALL_UNITS,recallTokenBudget:4000,
        // Resume/fork does not replay server history. Suppress only from independently verified native evidence.
        ...(nativeContinuation?{eligible:()=>false}:{}),
        fit:reference=>this.deps.assembler.includeMemoryReference(base,reference,contextBudget.inputTokens)});
      assembled=fitted.assembled;memoryRecall=fitted.snapshot;
    }
    // 5.8 Review D：冻结 conversation_id（最小稳定执行字段；OpenRouter sticky routing session key 派生用）。
    const freezeSnapshot = startSendPhase('snapshot_prepare');
    const runtimeSnapshot = toRuntimeSnapshot(runtimeConfig, backend, {
      conversationId: input.conversationId,
      tools: toolDeclarations,
      memoryRecall,
      cc: ccPlan,
      kiro: kiroPlan,
    });

    if(memoryRecall?.retrieval?.reason==='review_pending')runtimeSnapshot.recall_active={pending:true,historyRounds:assembled.historyRounds?.map(r=>r.map(m=>m.messageId))};
    if(!skipMemoryForKiro){
      const shadow=(await client.execute<{version:number}>(sql`SELECT version FROM memory_reviewer_config_v1 WHERE agent_id=${conv.agentId} AND mode='shadow'`)).rows[0];
      if(shadow)runtimeSnapshot.recall_shadow={protocol:2,config_version:shadow.version};
    }
    if(voice&&!input.reading)runtimeSnapshot.voice=voice;
    if(input.call)runtimeSnapshot.call=input.call;
    if(!input.wakeup&&!input.reading&&client){
      const callEvents:NonNullable<RuntimeSnapshot['call_events']>=[];
      try{
        if(input.call){
          const cRow=(await client.execute<{id:string;started_event_injected_generation_id:string|null}>(sql`SELECT id,started_event_injected_generation_id FROM call_session_v1 WHERE id=${input.call.callId} AND conversation_id=${input.conversationId} FOR UPDATE`)).rows[0];
          if(cRow&&(!cRow.started_event_injected_generation_id || (isKiroRuntime && (await new GenerationRepository(client).findById(cRow.started_event_injected_generation_id))?.status !== 'completed'))){
            callEvents.push({id:`call-started:${cRow.id}`,kind:'call_started',callId:cRow.id,turnId:input.call.turnId,content:CALL_STARTED_INSTRUCTION});
            await client.execute(sql`UPDATE call_session_v1 SET started_event_injected_generation_id=${generationId},updated_at=now() WHERE id=${cRow.id}`);
          }
        }
        const interruptedTurns=(await client.execute<{id:string;call_id:string;heard_text:string;unheard_text:string}>(sql`SELECT id,call_id,heard_text,unheard_text FROM call_turn_v1 WHERE conversation_id=${input.conversationId} AND interrupted=true AND (interrupt_reminded_generation_id IS NULL OR (${isKiroRuntime} AND NOT EXISTS(SELECT 1 FROM generation g WHERE g.id=interrupt_reminded_generation_id AND g.status='completed'))) ORDER BY turn_seq ASC,created_at ASC FOR UPDATE`)).rows;
        for(const t of interruptedTurns){
          callEvents.push({id:`call-interrupted:${t.id}`,kind:'call_interrupted',callId:t.call_id,turnId:t.id,content:buildCallInterruptedInstruction(String(t.heard_text??''),String(t.unheard_text??''))});
          await client.execute(sql`UPDATE call_turn_v1 SET interrupt_reminded_generation_id=${generationId},updated_at=now() WHERE id=${t.id}`);
        }
        if(!input.call){
          const endedCalls=(await client.execute<{id:string}>(sql`SELECT id FROM call_session_v1 WHERE conversation_id=${input.conversationId} AND status='ended' AND (ended_event_pending=true AND ended_event_injected_generation_id IS NULL OR (${isKiroRuntime} AND EXISTS(SELECT 1 FROM generation g WHERE g.id=ended_event_injected_generation_id AND g.status IN ('aborted','failed')))) ORDER BY ended_at ASC,started_at ASC FOR UPDATE`)).rows;
          if(endedCalls.length>0){
            const latestEnded=endedCalls[endedCalls.length-1]!;
            callEvents.push({id:`call-ended:${latestEnded.id}`,kind:'call_ended',callId:latestEnded.id,content:CALL_ENDED_INSTRUCTION});
            await client.execute(sql`UPDATE call_session_v1 SET ended_event_pending=false,ended_event_injected_generation_id=${generationId},updated_at=now() WHERE conversation_id=${input.conversationId} AND status='ended' AND id IN (${sql.join(endedCalls.map(call=>sql`${call.id}`),sql`,`)})`);
          }
        }
      }catch{/* table may not exist in minimal unit mocks */}
      if(callEvents.length>0){
        runtimeSnapshot.call_events=callEvents;
        runtimeSnapshot.call_event_prefix=callEvents.map(e=>e.content).join('\n');
      }
    }
    if(wakeupTrigger){runtimeSnapshot.wakeup={...wakeupTrigger,epochId:epoch?.id,...(isKiroRuntime?{runtimeIdentity:runtimeIdentity(runtimeConfig)}:{})};await client.execute(sql`UPDATE wakeup_run_v1 SET epoch_id=${epoch?.id??null} WHERE id=${wakeupTrigger.runId}`);}
    if(input.reading){const r=input.reading;runtimeSnapshot.reading={taskId:r.taskId,workId:r.workId,kind:r.kind,eventSeq:r.eventSeq,sharedConversation:true};runtimeSnapshot.params={...runtimeSnapshot.params,generation_timeout_ms:300000};}
    if(epoch)runtimeSnapshot.context_epoch_id=epoch.id;
    if(modelMetadata?.supportsStreaming===0)runtimeSnapshot.params={...runtimeSnapshot.params,stream:false};
    runtimeSnapshot.context_policy={...((ccPlan?.clearActiveSession||kiroPlan?.clearActiveSession)?{nativeHistoryCompleteness:'database-reconstruction-only' as const}:{}),legacyInitialization:!!init?.legacy,runtimeContextMode:(ccPlan&&ccPlan.mode!=='new')||(kiroPlan&&kiroPlan.mode!=='new')?'cli-managed-existing-session':'server-history-replay',budget:contextBudget,...assembled.contextMetadata,truncatedMessageCount:assembled.truncatedCount};
    const firstTrigger=assembled.messages.find(m=>m.isTrigger)?.messageId;
    const lastTrigger=assembled.messages.findLast(m=>m.isTrigger)?.messageId;
    const callToneStr=input.call?.tone?[input.call.tone.emotion,input.call.tone.hint].filter(Boolean).join(' · '):'';
    const callToneSuffix=callToneStr?`\n[可选语气推断，不代表事实或诊断] ${callToneStr}`:'';
    if(callToneSuffix)runtimeSnapshot.call_tone_suffix=callToneSuffix;
    runtimeSnapshot.context_messages=assembled.messages.map(m=>{
      let copy={...structuredClone(m),sourceContent:m.sourceContent??m.content};
      if(copy.messageId===firstTrigger&&runtimeSnapshot.call_event_prefix){
        copy={...copy,content:`${runtimeSnapshot.call_event_prefix}\n\n${copy.content}`};
      }
      if(copy.messageId===lastTrigger&&callToneSuffix){
        copy=withMemoryReference(copy,callToneSuffix);
      }
      if(copy.messageId===lastTrigger&&memoryRecall?.renderedReference){
        copy=withMemoryReference(copy,memoryRecall.renderedReference);
      }
      return copy;
    });
    if(assembled.truncatedCount||assembled.contextMetadata?.compressedAttachments||memoryRecall?.contextTruncated){
      const note='\n[Context budget notice: '+JSON.stringify({omitted_history_messages:assembled.truncatedCount,attachment_references:assembled.contextMetadata?.compressedAttachments??0,recall_truncated:memoryRecall?.contextTruncated??false,archive_read_tools:toolDeclarations.filter(t=>['read_history_result','read_attachment'].includes(t.name)).map(t=>t.name)})+'. Omitted content is not present in this request; references are historical, not live results.]';
      runtimeSnapshot.context_budget_notice=note;
      runtimeSnapshot.context_messages=runtimeSnapshot.context_messages.map(m=>m.messageId===lastTrigger?withMemoryReference(m,note):m);
    }
    if(ccPlan?.requestedSessionId)runtimeSnapshot.readingSummaryIds=await pendingReadingSummaries(client,input.conversationId,runtimeSnapshot.context_messages!,ccPlan.requestedSessionId);
    if(kiroPlan && this.deps.kiroCompanionEnabled) {
      runtimeSnapshot.readingSummaryIds = await pendingReadingSummaries(client, input.conversationId, runtimeSnapshot.context_messages!, kiroPlan.requestedSessionId ? `kiro:${kiroPlan.requestedSessionId}` : null);
    }
    if(input.parentGenerationId!==undefined)runtimeSnapshot.last_turn_rebuild=true;

    freezeSnapshot?.(runtimeSnapshot.context_messages?.length);

    // 6. 单事务：insert generation + 全部 input links（截断后最终实际输入）+
    //    Gate 4a generation_attachment_link（冻结本代实际使用的附件快照）。
    let now = new Date();
    try {
      const dbClock=(await client.execute<{now:string}>(sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`)).rows[0]?.now;
      if(dbClock)now=new Date(dbClock);
    } catch { /* minimal unit mocks without execute */ }
    const linkRepoFactory = this.deps.linkRepoFactory ?? ((client) => new GenerationMessageLinkRepository(client));
    const attachmentLinkRepoFactory =
      this.deps.attachmentLinkRepoFactory ?? ((client) => new GenerationAttachmentLinkRepository(client));
    try {
      await this.deps.tx.tx(async (client) => {
        const lockedConv=await new ConversationRepository(client).lockById(input.conversationId);
        if(!lockedConv || lockedConv.deletedAt!==null)throw new AppError('invalid_state',{message:'conversation unavailable'});
        for(const m of assembled.messages.filter(m=>m.isTrigger&&!m.messageId.startsWith('wakeup:')&&!m.messageId.startsWith('reading-trigger:'))) {
          const current=await new MessageRepository(client).findById(m.messageId);
          if(!current || current.content!==(m.sourceContent??m.content))throw new AppError('version_conflict',{message:'trigger edited while assembling'});
        }
        const genRepo = new GenerationRepository(client);
        await timeSendPhase('snapshot_encode_and_insert', () => genRepo.create({
          id: generationId,
          conversationId: input.conversationId,
          agentId: conv.agentId,
          runtimeConfigId: runtimeConfig.id,
          runtimeSnapshot,
          systemPromptSnapshot: assembled.systemPrompt,
          status: 'pending',
          parentGenerationId: input.parentGenerationId,
        }));

        if (ccPlan !== undefined) {
          const runRepo = this.deps.ccGenerationRunRepoFactory?.(client) ?? new CcGenerationRunRepository(client);
          const bindingRepo = this.deps.ccSessionBindingRepoFactory?.(client) ?? new CcSessionBindingRepository(client);
          await runRepo.create({
            generationId,
            conversationId: input.conversationId,
            sessionMode: ccPlan.mode,
            requestedSessionId: ccPlan.requestedSessionId ?? null,
            forkedFromSessionId: ccPlan.forkedFromSessionId ?? null,
            configHash: ccPlan.configHash,
            status: 'planned',
            lastSeenAt: now,
            createdAt: now,
            updatedAt: now,
          });
          await bindingRepo.upsert({
            conversationId: input.conversationId,
            contextEpochId:epoch?.id??null,
            ccSessionId: activeSessionForPlan(ccPlan, ccBinding?.ccSessionId),
            processId: null,
            configHash: ccPlan.configHash,
            status: 'new',
            activeGenerationId: generationId,
            forkedFromConversationId: ccBinding?.forkedFromConversationId ?? null,
            forkedFromSessionId: ccPlan.forkedFromSessionId ?? ccBinding?.forkedFromSessionId ?? null,
            lastSeenAt: now,
            createdAt: ccBinding?.createdAt ?? now,
            updatedAt: now,
          });
        }
        if (kiroPlan !== undefined) {
          const kiroRunRepo =
            this.deps.kiroGenerationRunRepoFactory?.(client) ?? new KiroGenerationRunRepository(client);
          const kiroBindingRepo =
            this.deps.kiroSessionBindingRepoFactory?.(client) ?? new KiroSessionBindingRepository(client);
          await kiroRunRepo.create({
            generationId,
            conversationId: input.conversationId,
            sessionMode: kiroPlan.mode,
            requestedSessionId: kiroPlan.requestedSessionId ?? null,
            resolvedSessionId: null,
            configHash: kiroPlan.configHash,
            status: 'planned',
            lastSeenAt: now,
            createdAt: now,
            updatedAt: now,
          });
          await kiroBindingRepo.upsert({
            conversationId: input.conversationId,
            kiroSessionId:
              kiroPlan.clearActiveSession === true ? null : (kiroBinding?.kiroSessionId ?? null),
            cwd: kiroPlan.cwd,
            configHash: kiroPlan.configHash,
            contextEpochId: epoch?.id ?? null,
            lastMessageId:
              kiroPlan.clearActiveSession === true ? null : (kiroBinding?.lastMessageId ?? null),
            status: kiroPlan.mode === 'new' ? 'new' : 'idle',
            activeGenerationId: generationId,
            processId: null,
            lastSeenAt: now,
            createdAt: kiroBinding?.createdAt ?? now,
            updatedAt: now,
          });
        }

        if (isKiroRuntime && input.call) {
          await client.execute(sql`UPDATE call_turn_v1 SET generation_id=${generationId},updated_at=now() WHERE id=${input.call.turnId}`);
        }
        const linkRepo = linkRepoFactory(client);
        const messageLinks: GenerationMessageLinkNew[] = [];
        if(input.wakeup)await client.execute(sql`UPDATE wakeup_run_v1 SET generation_id=${generationId} WHERE id=${input.wakeup.runId} AND status='running'`);
        for (const m of assembled.messages) {
          if(m.messageId.startsWith('wakeup:')||m.messageId.startsWith('reading-trigger:'))continue;
          messageLinks.push({
            id: ulid(),
            generationId,
            messageId: m.messageId,
            direction: 'input',
            seqInGeneration: messageLinks.length + 1,
            isTrigger: m.isTrigger ?? false,
            roleSnapshot: m.role,
            contentSnapshot: m.sourceContent ?? m.content,
          });
        }

        const writeLinks = startSendPhase('input_link_write');
        if (linkRepo.createMany) await linkRepo.createMany(messageLinks);
        else for (const link of messageLinks) await linkRepo.create(link);
        writeLinks?.(messageLinks.length);

        if(input.reading){const r=input.reading;await client.execute(sql`UPDATE reading_work_v1 SET generation_id=${generationId},outbound_started_at=now() WHERE id=${r.workId} AND status='running' AND lease_token=${r.leaseToken}`);await client.execute(sql`UPDATE reading_task_v1 SET status=CASE WHEN status='closing' THEN status ELSE 'active' END,model_calls=model_calls+1,updated_at=now() WHERE id=${r.taskId}`);}
        if(runtimeConfig.runtimeType!=='external') {
          for(const mid of assembled.triggerMessageIds)await selectTurn(client,mid,generationId);
        }

        // Gate 4a：冻结本代实际使用的附件——`snapshot.content_part` 原样冻结（含 sha256 / mime /
        // ordinal / 派生文本版本 derivativeId），retry 据此复用同一快照，不重读当前附件状态或最新派生。
        const attachmentLinkRepo = attachmentLinkRepoFactory(client);
        const attachmentLinks: GenerationAttachmentLinkNew[] = [];
        for (const m of assembled.messages) {
          if (m.parts === undefined || m.parts.length === 0) continue;
          for (let ordinal = 0; ordinal < m.parts.length; ordinal += 1) {
            const part = m.parts[ordinal]!;
            // parts 只含非 text 附件 part（text 仍在 m.content）；防御：跳过 text part。
            if (!isAttachmentContentPart(part)) continue;
            attachmentLinks.push({
              id: ulid(),
              generationId,
              attachmentId: part.attachmentId,
              direction: 'input',
              snapshot: { message_id: m.messageId, ordinal, content_part: part },
              createdAt: now,
            });
          }
        }
        if (attachmentLinkRepo.createMany) await attachmentLinkRepo.createMany(attachmentLinks);
        else for (const link of attachmentLinks) await attachmentLinkRepo.create(link);
      });
    } catch (err) {
      // DB partial unique index 兜底：真正并发时一条胜出，其余映射 409（不暴露 PG 原始错误）。
      if (isSingleActiveViolation(err)) {
        throw new AppError('generation_in_progress', {
          message: `conversation ${input.conversationId} already has an active generation`,
          userMessage: '该会话已有进行中的生成，请等待完成后再试',
        });
      }
      throw err;
    }

    // 7. Trigger 摘要（按 assembled 顺序；显式/自动均已在 ContextAssembler 内排序）。
    const triggerMessages = await this.loadTriggerMessages(assembled.triggerMessageIds);

    // 8. **commit 后**调度执行（5.3 Review）：generation + links 已 durable；
    //    executor 同步 throw / Promise reject 不反转 202 结果、不 rollback、不 unhandled。
    if (this.deps.executor !== undefined) {
      try {
        await this.deps.executor(generationId);
      } catch (err) {
        this.deps.log?.warn?.(
          `generation ${generationId} scheduling failed (ignored, creation committed): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      generationId,
      status: 'pending',
      triggerMessages,
      runtimeSnapshot,
      systemPromptSnapshot: assembled.systemPrompt,
      context: {
        systemPrompt: assembled.systemPrompt,
        messageCount: assembled.messages.length,
        assembledBy: 'ContextAssembler',
      },
      timings: {
        context_assemble_ms: contextAssembleMs,
        memory_recall_ms: memoryRecallMs,
      },
    };
  }

  /**
   * Gate 4a §5.2：解析所选模型的附件输入能力。
   * 首选 `provider_model.input_modalities`（Gate 1 动态发现）；`runtime_config.capabilities`
   * （前端保存快照）为补充；Provider adapter 保守覆盖（只缩不扩，如 deepseek 恒 text-only）；
   * 未知 / 未声明一律按不支持（本地快速失败，不向上游发请求）。
   */
  private async resolveAttachmentCapabilities(
    runtimeConfig: RuntimeConfigRow,
    backend: RuntimeBackendSnapshot,
    preloadedModelMetadata?: Awaited<ReturnType<ProviderModelRepository['findByConnectionAndModel']>>,
  ): Promise<AttachmentCapabilities> {
    const provider = backend.kind === 'provider' ? backend.connection.provider : null;
    let inputModalities: unknown[] | null = null;
    if (backend.kind === 'provider' && this.deps.providerModelRepo !== undefined) {
      const pm =
        preloadedModelMetadata !== undefined
          ? preloadedModelMetadata
          : await this.deps.providerModelRepo.findByConnectionAndModel(backend.connection.id, runtimeConfig.model);
      // provider_model.input_modalities 为 jsonb（drizzle 类型 unknown）；非数组（未声明）→ null（按不支持）。
      inputModalities = Array.isArray(pm?.inputModalities) ? (pm?.inputModalities as unknown[]) : null;
      // Older compatible discoveries discarded modalities while retaining the raw
      // catalog row. Recover only explicit metadata for this exact model, without
      // rewriting cached rows or frozen Generations, or guessing from model names.
      if(provider==='openai-compatible'&&!inputModalities?.length&&pm?.rawMetadata&&typeof pm.rawMetadata==='object'&&!Array.isArray(pm.rawMetadata)){
        const raw=pm.rawMetadata as Record<string,unknown>;
        if(raw.id===runtimeConfig.model)inputModalities=parseModelsByProvider(provider,{data:[raw]})[0]?.inputModalities??null;
      }
    }
    if (runtimeConfig.runtimeType === 'kiro-cli') {
      return { image: false, file: false, audio: false };
    }
    if (runtimeConfig.runtimeType === 'external' && (runtimeConfig.params as Record<string, unknown> | null)?.adapter === 'claude-code') {
      return { image: ccSupportsImages(runtimeConfig.model), file: false, audio: false };
    }
    return resolveAttachmentCapabilities({
      provider,
      model: runtimeConfig.model,
      inputModalities,
      capabilities: (runtimeConfig.capabilities ?? {}) as Record<string, unknown> | null,
    });
  }

  /** 解析 Runtime backend（provider_connection 或 external_runtime_config 或 kiro-cli）；缺失 → fail-closed。 */
  private async resolveBackend(runtimeConfig: RuntimeConfigRow): Promise<RuntimeBackendSnapshot> {
    if (runtimeConfig.runtimeType === 'kiro-cli') {
      if (!this.deps.kiroCliEnabled) {
        throw new AppError('provider_unconfigured', {
          message: 'kiro-cli provider is disabled',
          userMessage: 'Kiro CLI 提供商当前未启用',
        });
      }
      return { kind: 'kiro-cli' };
    }
    const providerId = runtimeConfig.providerConnectionId ?? null;
    const externalId = runtimeConfig.externalRuntimeConfigId ?? null;

    if (externalId !== null) {
      const config = await this.deps.externalRuntimeConfigRepo.findById(externalId);
      if (config === undefined) {
        throw new AppError('provider_unconfigured', {
          message: `external_runtime_config ${externalId} not found`,
          userMessage: '外部运行环境配置缺失，无法创建生成',
        });
      }
      return { kind: 'external', config };
    }
    if (providerId !== null) {
      const connection = await this.deps.providerConnectionRepo.findById(providerId);
      if (connection === undefined || connection.enabled !== 1) {
        throw new AppError('provider_unconfigured', {
          message: `provider_connection ${providerId} not found`,
          userMessage: 'Provider 连接配置缺失，无法创建生成',
        });
      }
      try {
        return {
          kind: 'provider',
          connection: {
            ...connection,
            baseUrl: normalizeProviderBaseUrl(connection.provider, connection.baseUrl, this.deps.providerEndpointPolicy),
          },
        };
      } catch (err) {
        if (!(err instanceof ProviderEndpointPolicyError)) throw err;
        throw new AppError('provider_unconfigured', {
          message: 'provider endpoint policy rejected stored configuration',
          userMessage: 'Provider 连接地址不受支持，无法创建生成',
        });
      }
    }
    throw new AppError('provider_unconfigured', {
      message: `runtime_config for agent has no provider_connection_id or external_runtime_config_id`,
      userMessage: '该 Agent 的运行环境未绑定任何后端连接，无法创建生成',
    });
  }

  /** 按 `triggerMessageIds` 顺序取 Trigger 摘要（`listByIds` 不保序，这里按 id 归位）。 */
  private async loadTriggerMessages(ids: string[]): Promise<GenerationTriggerDto[]> {
    if (ids.length === 0) return [];
    const rows = await this.deps.messageRepo.listByIds(ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: GenerationTriggerDto[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (row !== undefined) {
        out.push({ messageId: row.id, conversationSeq: row.conversationSeq, content: row.content });
      }
    }
    return out;
  }
}
