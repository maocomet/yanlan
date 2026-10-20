import { sql } from 'drizzle-orm';
import { currentUserId } from './session-guard.js';
import type { FastifyInstance } from 'fastify';
import { readAgentConfigurationState } from '../agent/configuration-state.js';
import { AppError } from '../errors/AppError.js';
import {
  ActorRepository,
  AgentProfileRepository,
  AttachmentAssetRepository,
  ConversationRepository,
  UserPreferencesRepository,
  SyncTombstoneRepository,
  AuditLogRepository,
  GenerationRepository,
  MessageAttachmentRepository,
  MessageRepository,
} from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import type { TransactionManager } from '../db/db.js';
import { CcSessionBindingRepository } from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { guardCursor, parseIntQuery, toConversationDto, toMessageDto } from './dto.js';
import { loadAttachmentsByMessages } from './message.js';

export interface ConversationRouteDeps {
  conversationRepo: ConversationRepository;
  generationRepo?: GenerationRepository;
  messageRepo: MessageRepository;
  actorRepo: ActorRepository;
  profileRepo: AgentProfileRepository;
  /** v0.2 Gate 3b：会话详情 recent_messages 的 attachments 元数据装载。 */
  messageAttachmentRepo: MessageAttachmentRepository;
  assetRepo: AttachmentAssetRepository;
  /** v0.2 Gate 6 §8.4：会话变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
  tx?: TransactionManager;
  ccSessionBindingRepo?: CcSessionBindingRepository;
}

/**
 * 会话 API（第三关 §5.2 / §5.6，顺序书 5.1 · Chat Core 输入侧）：
 * - POST 创建会话（幂等 201；不在空会话随意设置 last_message_at，由首条消息写入时同事务更新）；
 * - GET 游标列表（按 agent_id，newest-first，基于 `(last_message_at, id)`，第三关 §2.4）；
 * - GET :id 含最近 N 条消息（默认 20，上限 100；每条携带 attachments 元数据数组）。
 */
export function registerConversationRoutes(app: FastifyInstance, deps: ConversationRouteDeps): void {
  app.post(
    '/api/v1/conversations',
    {
      config: { idempotent: true, resourceType: 'conversation' },
      schema: {
        body: {
          type: 'object',
          required: ['agent_id'],
          additionalProperties: false,
          properties: {
            agent_id: { type: 'string', minLength: 1 },
            title: { type: 'string', maxLength: 200 },
            forked_from_conversation_id: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { agent_id: string; title?: string; forked_from_conversation_id?: string };
      const agent = await deps.actorRepo.findById(body.agent_id);
      if (agent === undefined) {
        throw new AppError('not_found', { message: `agent not found: ${body.agent_id}` });
      }
      const profile = await deps.profileRepo.getByAgent(body.agent_id);
      if (readAgentConfigurationState(profile?.userManaged) !== 'ready') {
        throw new AppError('invalid_state', {
          message: `agent configuration is pending: ${body.agent_id}`,
          userMessage: '请先完成助手配置，再开始聊天',
        });
      }
      const now = new Date();
      const id = ulid();
      let forkSource: Awaited<ReturnType<CcSessionBindingRepository['findByConversation']>>;
      if (body.forked_from_conversation_id !== undefined) {
        if (deps.tx === undefined || deps.ccSessionBindingRepo === undefined) {
          throw new AppError('provider_unconfigured', { message: 'CC conversation fork is not configured' });
        }
        const sourceConversation = await deps.conversationRepo.findById(body.forked_from_conversation_id);
        if (sourceConversation === undefined || sourceConversation.agentId !== body.agent_id) {
          throw new AppError('not_found', { message: 'fork source conversation not found for this agent' });
        }
        forkSource = await deps.ccSessionBindingRepo.findByConversation(body.forked_from_conversation_id);
        if (forkSource?.ccSessionId === null || forkSource?.ccSessionId === undefined) {
          throw new AppError('invalid_state', { message: 'fork source has no captured CC session' });
        }
      }
      const row = body.forked_from_conversation_id === undefined
        ? await deps.conversationRepo.create({
            id, agentId: body.agent_id, title: body.title ?? null, status: 'active', createdAt: now, updatedAt: now,
          })
        : await deps.tx!.tx(async (client) => {
            const created = await new ConversationRepository(client).create({
              id, agentId: body.agent_id, title: body.title ?? null, status: 'active', createdAt: now, updatedAt: now,
            });
            await new CcSessionBindingRepository(client).upsert({
              conversationId: id,
              ccSessionId: null,
              processId: null,
              configHash: forkSource!.configHash,
              status: 'new',
              activeGenerationId: null,
              forkedFromConversationId: body.forked_from_conversation_id!,
              forkedFromSessionId: forkSource!.ccSessionId!,
              lastSeenAt: now,
              createdAt: now,
              updatedAt: now,
            });
            return created;
          });
      req.idemResourceId = row.id;
      deps.syncNotifier?.bump();
      reply.code(201);
      return { conversation: toConversationDto(row) };
    },
  );

  app.get('/api/v1/conversations', async (req) => {
    const query = req.query as { agent_id?: string; limit?: string; cursor?: string };
    if (typeof query.agent_id !== 'string' || query.agent_id === '') {
      throw new AppError('validation_error', { message: 'agent_id 必填' });
    }
    const agent = await deps.actorRepo.findById(query.agent_id);
    if (agent === undefined) {
      throw new AppError('not_found', { message: `agent not found: ${query.agent_id}` });
    }
    guardCursor(query.cursor, 'conv');
    const page = await deps.conversationRepo.listByAgent(query.agent_id, {
      limit: parseIntQuery(query.limit, 50),
      cursor: query.cursor,
    });
    return { conversations: page.items.map(toConversationDto), next_cursor: page.next_cursor };
  });

  // Runtime-independent recovery: finding a run must never start or resume a CLI session.
  app.get('/api/v1/conversations/:id/generation-state', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!await deps.conversationRepo.findById(id))
      throw new AppError('not_found', { message: 'conversation not found' });
    if (!deps.generationRepo) throw new AppError('internal_error', { message: 'generation recovery unavailable' });
    const active = await deps.generationRepo.findActiveByConversation(id);
    reply.header('Cache-Control', 'no-store');
    return { active_generation: active ? { generation_id: active.id, status: active.status } : null };
  });

  app.get('/api/v1/conversations/:id', async (req) => {
    const { id } = req.params as { id: string };
    const query = req.query as { limit?: string };
    const conv = await deps.conversationRepo.findById(id);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${id}` });
    }
    const limit = Math.min(parseIntQuery(query.limit, 20), 100);
    const recent = await deps.messageRepo.listByConversation(id, {
      order: 'desc',
      limit,
      includeDeleted: true,
    });
    const attachments = await loadAttachmentsByMessages(deps, recent.items);
    return {
      conversation: toConversationDto(conv),
      // 最近 N 条按 conversation_seq 升序返回（客户端直接渲染），软删消息携带 deleted_at。
      recent_messages: recent.items
        .slice()
        .reverse()
        .map((m) => toMessageDto(m, attachments.get(m.id) ?? [])),
    };
  });

  // Explicit opt-in purge, separate from legacy soft delete. Never delete a running run.
  app.delete('/api/v1/conversations/:id/permanent', {
    schema: { body: { type: 'object', required: ['confirmation'], additionalProperties: false,
      properties: { confirmation: { type: 'string', minLength: 1, maxLength: 128 } } } },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { confirmation } = req.body as { confirmation: string };
    if (confirmation !== id) throw new AppError('validation_error', { message: 'conversation confirmation mismatch' });
    const userId = currentUserId(req);
    if (!userId) throw new AppError('session_invalid', { message: 'device session required' });
    if (!deps.tx) throw new AppError('provider_unconfigured', { message: 'transaction unavailable' });
    await deps.tx.tx(async client => {
      const repo = new ConversationRepository(client), conv = await repo.lockById(id);
      if (!conv) return; // Idempotent repeated deletion; no message can be recreated by this route.
      await client.execute(sql`SELECT user_id FROM user_preferences WHERE user_id=${userId} FOR UPDATE`);
      const pref = await new UserPreferencesRepository(client).getByUser(userId);
      const diary = (pref?.data as Record<string, unknown> | undefined)?.diary_v1 as { conversations?: Record<string, { archived?: boolean }> } | undefined;
      const archived = diary?.conversations?.[id]?.archived;
      if (!(typeof archived === 'boolean' ? archived : conv.status === 'archived'))
        throw new AppError('invalid_state', { message: 'only archived conversations can be purged', userMessage: '请先归档这段聊天' });
      if (await new GenerationRepository(client).findActiveByConversation(id))
        throw new AppError('generation_in_progress', { message: 'generation is active', userMessage: '请先停止回复并确认结束，再删除聊天' });
      const cc = await client.execute(sql`SELECT 1 FROM cc_session_binding WHERE conversation_id=${id}
        AND (status IN ('running','rotating') OR active_generation_id IS NOT NULL)
        UNION ALL SELECT 1 FROM cc_generation_run WHERE conversation_id=${id} AND status IN ('planned','running') LIMIT 1`);
      if (cc.rows.length) throw new AppError('generation_in_progress', { message: 'Claude run not confirmed terminal', userMessage: 'Claude 会话仍在运行或状态待确认，请先确认停止后再删除' });
      // Preserve idempotency keys as content-free tombstones: replay must not resurrect deleted chats.
      await client.execute(sql`UPDATE idempotency_record SET response_status=410,
        response_snapshot='{"error":{"code":"not_found","user_message":"聊天已永久删除"}}'::jsonb
        WHERE resource_id=${id}
          OR resource_id IN (SELECT id FROM message WHERE conversation_id=${id})
          OR resource_id IN (SELECT id FROM generation WHERE conversation_id=${id})
          OR left(scope,length(${'POST /api/v1/conversations/' + id + '/'}))=${'POST /api/v1/conversations/' + id + '/'}`);
      if (pref) await client.execute(sql`UPDATE user_preferences SET data=
        (CASE WHEN data#>>'{diary_v1,last}'=${id} THEN data #- ARRAY['diary_v1','last'] ELSE data END)
        #- ARRAY['diary_v1','conversations',${id}] #- ARRAY['diary_v1','active',${id}],
        version=version+1,updated_at=now() WHERE user_id=${userId}`);
      // A selected reply RESTRICTs deleting its generation. Remove only this
      // conversation's selections first; sibling cascade order is not guaranteed.
      // This remains in the same transaction, including audit and tombstone writes.
      await client.execute(sql`DELETE FROM chat_turn_selection
        WHERE message_id IN (SELECT id FROM message WHERE conversation_id=${id})`);
      await repo.delete(id); // Existing FKs cascade messages/revisions/generations/events/snapshots/bindings.
      await new SyncTombstoneRepository(client).record('conversation', id);
      await new AuditLogRepository(client).create({ actor: 'user', action: 'conversation.purge', targetType: 'conversation', targetId: id, after: { permanently_deleted: true }, requestId: req.id, ip: req.ip });
    });
    deps.syncNotifier?.bump();reply.code(204);return reply.send();
  });

  // 会话软删（第三关 §5.1 / 5.1 Review）：只置 deleted_at，不物理删除；
  // 幂等重删返回当前状态；不存在 → 404。不级联删除 Message / Generation 历史。
  // 列表/详情可见性沿用 4.6 ConversationRepository 既有语义（deleted 仍返回并携带 deleted_at，
  // 见完成报告 §8 说明）。
  // 历史只读约束（5.1 最终 Review）：deleted Conversation 拒绝消息业务写入
  // （POST /messages、POST /messages:batch、PATCH /messages/:mid、DELETE /messages/:mid → 409 invalid_state）。
  // 5.3 约束：deleted Conversation 后续不得创建新 Generation（历史只读）。
  app.delete('/api/v1/conversations/:id', async (req) => {
    const { id } = req.params as { id: string };
    const conv = await deps.conversationRepo.findById(id);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${id}` });
    }
    if (conv.deletedAt !== null) {
      return { conversation: toConversationDto(conv) }; // 幂等软删：已删返回当前状态
    }
    const deleted = await deps.conversationRepo.softDelete(id);
    deps.syncNotifier?.bump();
    return { conversation: toConversationDto(deleted!) };
  });
}
