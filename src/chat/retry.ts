import{assertNoLaterWakeup}from'../wakeup/trigger.js';
import{assertCurrentEpoch}from'../rotation/epoch.js';
import{freezeRetryTools}from'../context/retry-tools.js';
import {sql} from 'drizzle-orm';
import {selectTurn} from './turn-selection.js';
import type { DbClient, TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import {
  ACTIVE_GENERATION_STATUSES,
  ConversationRepository,
  GenerationAttachmentLinkRepository,
  GenerationMessageLinkRepository,
  GenerationRepository,
  KiroGenerationRunRepository,
  KiroSessionBindingRepository,
  MessageRepository,
  type GenerationMessageLinkRow,
  type GenerationStatus,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { isSingleActiveViolation, type GenerationCreateLogger } from './generation-create.js';
import type {
  GenerationCreateResult,
  GenerationExecutor,
  GenerationTriggerDto,
  RuntimeSnapshot,
} from './types.js';

/**
 * 5.6 Generation retry（顺序书 §5.6 / 第三关 §6.1 new/retry 表）。
 *
 * 语义（§0.2 硬约束 10：**new / retry 分离**）：
 * - `POST /api/v1/generations/:generation_id/retry`（幂等，202）：**复用原 Generation 完整
 *   Context Snapshot**——复制 `runtime_snapshot` / `system_prompt_snapshot` / 全部 input
 *   `generation_message_link`（`content_snapshot` + `is_trigger` + `seq_in_generation`），
 *   **不重新拼上下文 / 不重读当前消息 / 不重读 mutable config**；
 * - 创建子 Generation（`parent_generation_id = 原 id`，`status='pending'`）；
 * - 允许的源状态集合（§13 #8 默认建议：failed / aborted / completed 均可 retry）：
 *   active（pending/running/streaming）源 → `409 generation_in_progress`（子 Generation
 *   同为 active，违反同会话 single-active）；终态之外 → `409 invalid_state`（防御）；
 * - Idempotency replay 由 4.7 插件在 preHandler 短路（同 key 重放原 202 + 原子 Generation id，
 *   **即使新子 Generation 正在 running 也不 409**）；并发兜底由 DB `generation_single_active_idx`。
 *
 * **不重读新 Context 的证据**：仅从 `generation_message_link` 的 `content_snapshot` 复制输入，
 * 从 `runtime_snapshot` / `system_prompt_snapshot` 复制执行配置；Trigger 摘要的 content 也用
 * content_snapshot（不读当前 message 行内容），conversation_seq 仅为显示元数据（不变）。
 */

/** 可 retry 的源状态集合（终态三态；§13 #8 默认建议，待 Codex 确认）。 */
export const RETRYABLE_SOURCE_STATUSES = ['failed', 'aborted', 'completed'] as const;

/** retry 请求（服务层输入）：仅目标 Generation id。 */
export interface GenerationRetryInput {
  generationId: string;
}

export interface GenerationRetryDeps {
  /** Validate versioned read capabilities without modifying the parent snapshot. */
  validateSnapshot?: (agentId:string,snapshot:RuntimeSnapshot,client:DbClient)=>Promise<void>;
  tx: TransactionManager;
  kiroCliEnabled?: boolean;
  generationRepo: Pick<GenerationRepository, 'findById' | 'findActiveByConversation'>;
  conversationRepo: Pick<ConversationRepository, 'findById'>;
  messageRepo: Pick<MessageRepository, 'listByIds'>;
  /** 父 input links 读取（快照复制源；用事务外实例读即可）。 */
  linkRepo: Pick<GenerationMessageLinkRepository, 'listInputsByGeneration'>;
  /**
   * Gate 4a：父 `generation_attachment_link` 读取（附件快照复制源）。
   * 缺省未提供 → retry 不复制附件快照（纯文本快照向后兼容；生产注入）。
   */
  attachmentLinkRepo?: Pick<GenerationAttachmentLinkRepository, 'listByGeneration'>;
  /** 5.4 编排入口；缺省 stub（同创建，commit 后调度）。 */
  executor?: GenerationExecutor;
  /**
   * 事务内 link 仓储构造（测试注入失败工厂验证事务回滚；生产缺省按 tx client 构造）。
   * 必须用事务 client 构造仓储，保证子 Generation + links 原子回滚。
   */
  linkRepoFactory?: (client: DbClient) => Pick<GenerationMessageLinkRepository, 'create'>;
  /**
   * Gate 4a：事务内 `generation_attachment_link` 仓储构造（同 linkRepoFactory；缺省按 tx client 构造）。
   */
  attachmentLinkRepoFactory?: (client: DbClient) => Pick<GenerationAttachmentLinkRepository, 'create'>;
  log?: GenerationCreateLogger;
}

export class GenerationRetryService {
  constructor(private readonly deps: GenerationRetryDeps) {}

  /** 幂等重试。原 Generation 不存在 → 404；active 源 → 409；同会话已有 active → 409。 */
  async retry(input: GenerationRetryInput): Promise<GenerationCreateResult> {
    const parent = await this.deps.generationRepo.findById(input.generationId);
    if (parent === undefined) {
      throw new AppError('not_found', { message: `Generation ${input.generationId} 不存在` });
    }
    // Gate 7：同 conversation 的普通 retry 不能把同一用户轮再次 append 到原 CC session，
    // 也不能伪装成历史分支。第一版明确要求用户通过 conversation fork 创建新分支。
    const parentSnapshot = parent.runtimeSnapshot as RuntimeSnapshot;
    if (parentSnapshot.runtime_type === 'kiro-cli' && !this.deps.kiroCliEnabled) {
      throw new AppError('provider_unconfigured', {
        message: 'kiro-cli provider is disabled',
        userMessage: 'Kiro CLI 提供商当前未启用',
      });
    }
    if (parentSnapshot.cc !== undefined) {
      throw new AppError('invalid_state', {
        message: 'Claude Code generation retry requires an explicit conversation fork',
        userMessage: 'Claude Code 回复请从历史会话分叉后重试，避免重复写入原会话',
      });
    }

    // 源状态集合：active 源不可 retry（子 Generation 同为 active，违反 single-active）。
    if (ACTIVE_GENERATION_STATUSES.includes(parent.status as GenerationStatus)) {
      throw new AppError('generation_in_progress', {
        message: `generation ${input.generationId} is still active (${parent.status})`,
        userMessage: '该 Generation 仍在进行中，无法重试（可等待完成或先中止）',
        generationId: input.generationId,
      });
    }
    // 防御：终态三态之外（理论不可达）→ 拒绝。
    if (!(RETRYABLE_SOURCE_STATUSES as readonly string[]).includes(parent.status)) {
      throw new AppError('invalid_state', {
        message: `generation ${input.generationId} status ${parent.status} 不可重试`,
        userMessage: '该 Generation 状态不可重试',
      });
    }

    // 会话已删除 → 历史只读，不创建子 Generation（与创建一致）。
    if((parent.runtimeSnapshot as RuntimeSnapshot).wakeup)throw new AppError('invalid_state',{message:'wakeup retry requires explicit test',userMessage:'主动唤醒不自动重试；请在对应计划中明确测试，以避免重复扣费。'});
    const conv = await this.deps.conversationRepo.findById(parent.conversationId);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${parent.conversationId}` });
    }
    if (conv.deletedAt !== null) {
      throw new AppError('invalid_state', {
        message: 'conversation is deleted (read-only)',
        userMessage: '会话已删除，历史只读，不可创建新 Generation',
      });
    }

    // 单会话 active 检查（并发兜底由 DB partial unique index，见事务 catch）。
    const active = await this.deps.generationRepo.findActiveByConversation(parent.conversationId);
    if (active !== undefined) {
      throw new AppError('generation_in_progress', {
        message: `conversation ${parent.conversationId} already has an active generation ${active.id}`,
        userMessage: '该会话已有进行中的生成，请等待完成后再试',
        generationId: active.id,
      });
    }

    // 读取父 input links（快照复制源；**不重读当前消息 / 不重读 mutable config**）。
    const inputLinks = await this.deps.linkRepo.listInputsByGeneration(parent.id);
    if (inputLinks.length === 0) {
      throw new AppError('invalid_state', {
        message: `generation ${parent.id} has no input links (no frozen context to retry)`,
        userMessage: '该 Generation 没有可复用的上下文快照，无法重试',
      });
    }

    // Gate 4a：父附件快照（`generation_attachment_link.snapshot.content_part` 原样复制；
    // 缺失字节的完整性校验归生命周期执行期——`attachment_integrity_error`）。
    const parentAttachmentLinks =
      this.deps.attachmentLinkRepo === undefined
        ? []
        : await this.deps.attachmentLinkRepo.listByGeneration(parent.id);

    // 单事务：insert 子 Generation（复制快照 + parent_generation_id）+ 原样复制 input links +
    // Gate 4a 原样复制附件快照（同 `generation_message_link` 同级快照语义）。
    const childSnapshot=structuredClone(parent.runtimeSnapshot as RuntimeSnapshot);
    delete childSnapshot.native_context_usage;
    delete childSnapshot.last_turn_rebuild;
    if (childSnapshot.runtime_type === 'kiro-cli' && childSnapshot.kiro) {
      childSnapshot.kiro = {
        ...childSnapshot.kiro,
        mode: 'new',
        requestedSessionId: undefined,
        clearActiveSession: true,
        rebuildReason: 'retry',
      };
    }
    const childId = ulid();
    const now = new Date();
    const linkRepoFactory = this.deps.linkRepoFactory ?? ((client) => new GenerationMessageLinkRepository(client));
    const attachmentLinkRepoFactory =
      this.deps.attachmentLinkRepoFactory ?? ((client) => new GenerationAttachmentLinkRepository(client));
    try {
      await this.deps.tx.tx(async (client) => {
        const conv=await new ConversationRepository(client).lockById(parent.conversationId);
        if(!conv || conv.deletedAt!==null)throw new AppError('invalid_state',{message:'conversation unavailable'});
        await assertCurrentEpoch(client,parent.conversationId,parentSnapshot);
        for(const link of inputLinks.filter(l=>l.isTrigger))await assertNoLaterWakeup(client,parent.conversationId,link.messageId);
        if(parentSnapshot.runtime_type!=='external') {
        const latest=await client.execute(sql`SELECT id FROM message WHERE conversation_id=${parent.conversationId} AND author_kind='user' AND deleted_at IS NULL ORDER BY conversation_seq DESC LIMIT 1`);
        const triggers=inputLinks.filter(l=>l.isTrigger);
        if(!triggers.some(l=>l.messageId===latest.rows[0]?.id))throw new AppError('invalid_state',{message:'only the last turn can be retried in place'});
        for(const link of triggers) {
          const current=await new MessageRepository(client).findById(link.messageId);
          const selection=await client.execute(sql`SELECT generation_id FROM chat_turn_selection WHERE message_id=${link.messageId}`);
          if(!current || current.content!==link.contentSnapshot || (selection.rows[0] && selection.rows[0].generation_id!==parent.id))throw new AppError('version_conflict',{message:'retry snapshot is no longer the selected message version; rebuild context'});
        }
        }
        await this.deps.validateSnapshot?.(parent.agentId??'',childSnapshot,client);
        const retryTools=await freezeRetryTools(client,parent.id);
        if(retryTools.length)childSnapshot.retry_tool_context=retryTools;else delete childSnapshot.retry_tool_context;
        const genRepo = new GenerationRepository(client);
        await genRepo.create({
          id: childId,
          conversationId: parent.conversationId,
          agentId: parent.agentId,
          runtimeConfigId: parent.runtimeConfigId,
          runtimeSnapshot: childSnapshot,
          systemPromptSnapshot: parent.systemPromptSnapshot,
          status: 'pending',
          parentGenerationId: parent.id,
          createdAt: now,
        });
        if (childSnapshot.runtime_type === 'kiro-cli' && childSnapshot.kiro) {
          await new KiroGenerationRunRepository(client).create({
            generationId: childId,
            conversationId: parent.conversationId,
            sessionMode: 'new',
            requestedSessionId: null,
            resolvedSessionId: null,
            configHash: childSnapshot.kiro.configHash,
            status: 'planned',
            lastSeenAt: now,
            createdAt: now,
            updatedAt: now,
          });
          await new KiroSessionBindingRepository(client).upsert({
            conversationId: parent.conversationId,
            kiroSessionId: null,
            cwd: childSnapshot.kiro.cwd,
            configHash: childSnapshot.kiro.configHash,
            contextEpochId: childSnapshot.context_epoch_id ?? null,
            lastMessageId: null,
            status: 'new',
            activeGenerationId: childId,
            processId: null,
            lastSeenAt: now,
            createdAt: now,
            updatedAt: now,
          });
        }

        const linkRepo = linkRepoFactory(client);
        for (const l of inputLinks) {
          await linkRepo.create({
            id: ulid(),
            generationId: childId,
            messageId: l.messageId,
            direction: 'input',
            seqInGeneration: l.seqInGeneration,
            isTrigger: l.isTrigger,
            roleSnapshot: l.roleSnapshot,
            contentSnapshot: l.contentSnapshot,
          });
        }

        await assertCurrentEpoch(client,parent.conversationId,parentSnapshot);
        for(const link of inputLinks.filter(l=>l.isTrigger))await assertNoLaterWakeup(client,parent.conversationId,link.messageId);
        if(parentSnapshot.runtime_type!=='external')for(const link of inputLinks.filter(l=>l.isTrigger))await selectTurn(client,link.messageId,childId);
        const attachmentLinkRepo = attachmentLinkRepoFactory(client);
        for (const al of parentAttachmentLinks) {
          await attachmentLinkRepo.create({
            id: ulid(),
            generationId: childId,
            attachmentId: al.attachmentId,
            direction: al.direction,
            snapshot: structuredClone(al.snapshot),
            createdAt: now,
          });
        }
      });
    } catch (err) {
      // DB partial unique index 兜底：真正并发时一条胜出，其余映射 409（不暴露 PG 原始错误）。
      if (isSingleActiveViolation(err)) {
        throw new AppError('generation_in_progress', {
          message: `conversation ${parent.conversationId} already has an active generation`,
          userMessage: '该会话已有进行中的生成，请等待完成后再试',
        });
      }
      throw err;
    }

    // Trigger 摘要（复制自 input links is_trigger=true；content 用 content_snapshot，不重读当前消息内容）。
    const triggerMessages = await this.loadTriggerMessages(inputLinks);

    // **commit 后**调度执行（同创建：executor 同步 throw / async reject 不反转 202、不 rollback）。
    if (this.deps.executor !== undefined) {
      try {
        await this.deps.executor(childId);
      } catch (err) {
        this.deps.log?.warn?.(
          `generation ${childId} retry scheduling failed (ignored, creation committed): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      generationId: childId,
      status: 'pending',
      triggerMessages,
      runtimeSnapshot: childSnapshot,
      systemPromptSnapshot: parent.systemPromptSnapshot,
      context: {
        systemPrompt: parent.systemPromptSnapshot,
        messageCount: inputLinks.length,
        assembledBy: 'ContextAssembler',
      },
    };
  }

  /** 按 input links（is_trigger=true）构建 Trigger 摘要：content 取 content_snapshot（快照）；conversation_seq 取消息行（显示元数据，不变）。 */
  private async loadTriggerMessages(links: GenerationMessageLinkRow[]): Promise<GenerationTriggerDto[]> {
    const triggerLinks = links.filter((l) => l.isTrigger);
    if (triggerLinks.length === 0) return [];
    const rows = await this.deps.messageRepo.listByIds(triggerLinks.map((l) => l.messageId));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return triggerLinks.map((l) => {
      const m = byId.get(l.messageId);
      return { messageId: l.messageId, conversationSeq: m?.conversationSeq ?? 0, content: l.contentSnapshot };
    });
  }
}
