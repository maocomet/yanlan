import type { FastifyInstance } from 'fastify';
import { TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  AttachmentAssetRepository,
  ConversationRepository,
  MessageAttachmentRepository,
  MessageRepository,
  MessageRevisionRepository,
  type AttachmentAssetRow,
  type MessageRow,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { guardCursor, parseIntQuery, toMessageDto, toRevisionDto } from './dto.js';

export interface MessageRouteDeps {
  conversationRepo: ConversationRepository;
  messageRepo: MessageRepository;
  revisionRepo: MessageRevisionRepository;
  tx: TransactionManager;
  /** v0.2 Gate 3b：消息附件关联（attachment_ids 事务写入 + 消息列表 attachments 装载）。 */
  messageAttachmentRepo: MessageAttachmentRepository;
  /** v0.2 Gate 3b：attachment_ids 存在性/状态校验 + 消息列表附件元数据。 */
  assetRepo: AttachmentAssetRepository;
  /** v0.2 Gate 6 §8.4：消息变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

/** 消息写入入参：content 与 attachment_ids 至少其一（Gate 3b §4.3）。 */
export interface AppendMessageInput {
  content?: string;
  attachmentIds?: string[];
}

/** 批量装载消息的附件元数据（一次性，避免 N+1）；无关联 → 空数组。 */
export async function loadAttachmentsByMessages(
  deps: Pick<MessageRouteDeps, 'messageAttachmentRepo' | 'assetRepo'>,
  messages: MessageRow[],
): Promise<Map<string, AttachmentAssetRow[]>> {
  const map = new Map<string, AttachmentAssetRow[]>();
  if (messages.length === 0) return map;
  const links = await deps.messageAttachmentRepo.listByMessages(messages.map((m) => m.id));
  if (links.length === 0) return map;
  const assetIds = [...new Set(links.map((l) => l.attachmentId))];
  const assets = await deps.assetRepo.listByIds(assetIds);
  const assetMap = new Map(assets.map((a) => [a.id, a]));
  for (const m of messages) {
    const atts = links
      .filter((l) => l.messageId === m.id)
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((l) => assetMap.get(l.attachmentId))
      .filter((a): a is AttachmentAssetRow => a !== undefined);
    map.set(m.id, atts);
  }
  return map;
}

/**
 * 会话内消息批量写入（单条 / batch 共用）：
 * - 事务内先锁 conversation 行（`SELECT ... FOR UPDATE`），再取 `MAX(seq)+1`，
 *   保证单条与 batch 并发时不会读到同一 next seq（第三关 §5.9）；
 * - `last_message_at` 与消息写入同事务更新（第三关 §5.6）；
 * - Gate 3b：attachment_ids 存在性/权限域（status<>deleted）/ 状态校验与消息落库 +
 *   message_attachment 关联**同一事务**原子完成（防并发软删竞态——校验与落库同连接）；
 * - content 与 attachment_ids 不得同时为空；content 为空时（纯附件消息）落 `content=''`；
 * - 只落库，不触发生成（触发在 5.3）。
 */
async function appendUserMessages(
  deps: Pick<MessageRouteDeps, 'tx'>,
  conversationId: string,
  inputs: AppendMessageInput[],
): Promise<MessageRow[]> {
  const normalized = inputs.map((inp) => ({
    content: inp.content?.trim() ?? '',
    attachmentIds: [...new Set(inp.attachmentIds ?? [])],
  }));
  if (normalized.some((n) => n.content === '' && n.attachmentIds.length === 0)) {
    throw new AppError('validation_error', { message: 'content 与 attachment_ids 至少其一' });
  }

  return deps.tx.tx(async (client) => {
    const convRepo = new ConversationRepository(client);
    const msgRepo = new MessageRepository(client);
    const assetRepo = new AttachmentAssetRepository(client);
    const linkRepo = new MessageAttachmentRepository(client);

    const conv = await convRepo.lockById(conversationId);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${conversationId}` });
    }
    // 历史只读（5.1 最终 Review）：deleted Conversation 拒绝一切业务写入。
    // 在已持有 conversation 行锁内判定，与并发软删互斥（POST 单条 / batch 共用本路径）。
    if (conv.deletedAt !== null) {
      throw new AppError('invalid_state', {
        message: 'conversation is deleted (read-only)',
        userMessage: '会话已删除，历史只读，不可继续写入',
      });
    }

    // 校验所有 attachment_ids：存在 + 未被软删（同一事务内，与落库同连接，防并发删除竞态）。
    const flatIds = [...new Set(normalized.flatMap((n) => n.attachmentIds))];
    if (flatIds.length > 0) {
      const assets = await assetRepo.listByIds(flatIds);
      const assetMap = new Map(assets.map((a) => [a.id, a]));
      for (const id of flatIds) {
        const asset = assetMap.get(id);
        if (asset === undefined) {
          throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
        }
        if (asset.status === 'deleted') {
          throw new AppError('attachment_not_found', {
            message: `attachment 已删除：${id}`,
            userMessage: '附件已被删除，不可用于新消息',
          });
        }
      }
    }

    const base = await msgRepo.nextConversationSeq(conversationId);
    const now = new Date();
    const created: MessageRow[] = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const n = normalized[i]!;
      const row = await msgRepo.create({
        id: ulid(),
        conversationId,
        conversationSeq: base + i,
        authorKind: 'user',
        role: 'user',
        contentType: 'text',
        content: n.content,
        status: 'complete',
        createdAt: now,
      });
      for (let ordinal = 0; ordinal < n.attachmentIds.length; ordinal += 1) {
        await linkRepo.create({
          id: ulid(),
          createdAt: now,
          messageId: row.id,
          attachmentId: n.attachmentIds[ordinal]!,
          ordinal,
          role: 'user',
        });
      }
      created.push(row);
    }

    await convRepo.update(conversationId, { lastMessageAt: now });
    return created;
  });
}

/**
 * 消息 API（第三关 §5.7 / 顺序书 5.1 · 输入侧）：
 * - POST 单条（幂等 201，`{ content?, attachment_ids? }`，author_kind=user，seq 自动分配，
 *   只落库不触发生成；content 与 attachment_ids 至少其一）；
 * - POST `messages:batch`（幂等、原子写入、seq 连续递增，与单条共享同一锁语义；
 *   逐条支持 content?/attachment_ids?）；
 * - GET 分页（API newest-first，游标按 conversation_seq；软删消息仍返回并携带 deleted_at；
 *   每条消息携带 attachments 元数据数组）；
 * - DELETE 软删（历史 API 仍返回该消息 + deleted_at；由 5.2 ContextAssembler 排除出未来上下文）；
 * - GET /api/v1/messages/:mid/revisions（只读修订历史）。
 */
export function registerMessageRoutes(app: FastifyInstance, deps: MessageRouteDeps): void {
  app.post(
    '/api/v1/conversations/:id/messages',
    {
      config: { idempotent: true, resourceType: 'message' },
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            content: { type: 'string' },
            attachment_ids: {
              type: 'array',
              maxItems: 20,
              items: { type: 'string', minLength: 1, maxLength: 64 },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { content?: string; attachment_ids?: string[] };
      const [message] = await appendUserMessages(deps, id, [{ content: body.content, attachmentIds: body.attachment_ids }]);
      const attachments = await loadAttachmentsByMessages(deps, [message!]);
      req.idemResourceId = message!.id;
      deps.syncNotifier?.bump();
      reply.code(201);
      return { message: toMessageDto(message!, attachments.get(message!.id) ?? []) };
    },
  );

  app.post(
    // find-my-way 双冒号 `::` = 静态冒号字面量：外部 API 仍为 `/messages:batch`，
    // 精确匹配，`/messagesXYZ` → 404（不把 `:batch` 当路径参数）。
    '/api/v1/conversations/:id/messages::batch',
    {
      config: { idempotent: true, resourceType: 'message' },
      schema: {
        body: {
          type: 'object',
          required: ['messages'],
          additionalProperties: false,
          properties: {
            messages: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  content: { type: 'string' },
                  attachment_ids: {
                    type: 'array',
                    maxItems: 20,
                    items: { type: 'string', minLength: 1, maxLength: 64 },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { messages: Array<{ content?: string; attachment_ids?: string[] }> };
      const created = await appendUserMessages(
        deps,
        id,
        body.messages.map((m) => ({ content: m.content, attachmentIds: m.attachment_ids })),
      );
      const attachments = await loadAttachmentsByMessages(deps, created);
      req.idemResourceId = created[0]!.id;
      deps.syncNotifier?.bump();
      reply.code(201);
      return {
        messages: created.map((m) => toMessageDto(m, attachments.get(m.id) ?? [])),
        count: created.length,
      };
    },
  );

  app.get('/api/v1/conversations/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    const query = req.query as { limit?: string; cursor?: string };
    const conv = await deps.conversationRepo.findById(id);
    if (conv === undefined) {
      throw new AppError('not_found', { message: `conversation not found: ${id}` });
    }
    guardCursor(query.cursor, 'seq');
    const page = await deps.messageRepo.listByConversation(id, {
      order: 'desc',
      limit: parseIntQuery(query.limit, 50),
      cursor: query.cursor,
      includeDeleted: true,
    });
    const attachments = await loadAttachmentsByMessages(deps, page.items);
    return {
      messages: page.items.map((m) => toMessageDto(m, attachments.get(m.id) ?? [])),
      next_cursor: page.next_cursor,
    };
  });

  app.delete('/api/v1/conversations/:id/messages/:mid', async (req) => {
    const { id, mid } = req.params as { id: string; mid: string };
    const msg = await deps.messageRepo.findById(mid);
    if (msg === undefined || msg.conversationId !== id) {
      throw new AppError('not_found', { message: 'message not found' });
    }
    // 历史只读（5.1 最终 Review）：deleted Conversation 下消息软删统一拒绝（软删属业务写入）。
    const conv = await deps.conversationRepo.findById(id);
    if (conv !== undefined && conv.deletedAt !== null) {
      throw new AppError('invalid_state', {
        message: 'conversation is deleted (read-only)',
        userMessage: '会话已删除，历史只读，不可删除消息',
      });
    }
    if (msg.deletedAt !== null) {
      return { message: toMessageDto(msg) }; // 幂等软删：已删返回当前状态
    }
    const deleted = await deps.messageRepo.softDelete(mid);
    const attachments = await loadAttachmentsByMessages(deps, [deleted!]);
    // 同步 watermark：消息软删推进会话 updated_at。
    await deps.conversationRepo.touch(deleted!.conversationId);
    deps.syncNotifier?.bump();
    return { message: toMessageDto(deleted!, attachments.get(mid) ?? []) };
  });

  app.get('/api/v1/messages/:mid/revisions', async (req) => {
    const { mid } = req.params as { mid: string };
    const msg = await deps.messageRepo.findById(mid);
    if (msg === undefined) {
      throw new AppError('not_found', { message: `message not found: ${mid}` });
    }
    const revisions = await deps.revisionRepo.listByMessage(mid);
    return { revisions: revisions.map(toRevisionDto) };
  });
}
