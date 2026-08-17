import type { FastifyInstance } from 'fastify';
import { TransactionManager } from '../db/db.js';
import { AppError } from '../errors/AppError.js';
import {
  ConversationRepository,
  MessageRepository,
  MessageRevisionRepository,
  type MessageRow,
} from '../repository/index.js';
import { ulid } from '../types/ulid.js';
import { guardCursor, parseIntQuery, toMessageDto, toRevisionDto } from './dto.js';

export interface MessageRouteDeps {
  conversationRepo: ConversationRepository;
  messageRepo: MessageRepository;
  revisionRepo: MessageRevisionRepository;
  tx: TransactionManager;
}

/**
 * 会话内消息批量写入（单条 / batch 共用）：
 * - 事务内先锁 conversation 行（`SELECT ... FOR UPDATE`），再取 `MAX(seq)+1`，
 *   保证单条与 batch 并发时不会读到同一 next seq（第三关 §5.9）；
 * - `last_message_at` 与消息写入同事务更新（第三关 §5.6）；
 * - 只落库，不触发生成（触发在 5.3）。
 */
async function appendUserMessages(
  deps: Pick<MessageRouteDeps, 'tx'>,
  conversationId: string,
  contents: string[],
): Promise<MessageRow[]> {
  const nonEmpty = contents.filter((c) => c.trim() !== '');
  if (nonEmpty.length === 0) {
    throw new AppError('validation_error', { message: 'messages 至少包含一条非空 content' });
  }

  return deps.tx.tx(async (client) => {
    const convRepo = new ConversationRepository(client);
    const msgRepo = new MessageRepository(client);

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

    const base = await msgRepo.nextConversationSeq(conversationId);
    const now = new Date();
    const created: MessageRow[] = [];
    for (let i = 0; i < nonEmpty.length; i += 1) {
      const row = await msgRepo.create({
        id: ulid(),
        conversationId,
        conversationSeq: base + i,
        authorKind: 'user',
        role: 'user',
        contentType: 'text',
        content: nonEmpty[i]!,
        status: 'complete',
        createdAt: now,
      });
      created.push(row);
    }

    await convRepo.update(conversationId, { lastMessageAt: now });
    return created;
  });
}

/**
 * 消息 API（第三关 §5.7 / 顺序书 5.1 · 输入侧）：
 * - POST 单条（幂等 201，`{ content }`，author_kind=user，seq 自动分配，只落库不触发生成）；
 * - POST `messages:batch`（幂等、原子写入、seq 连续递增，与单条共享同一锁语义）；
 * - GET 分页（API newest-first，游标按 conversation_seq；软删消息仍返回并携带 deleted_at）；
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
          required: ['content'],
          additionalProperties: false,
          properties: { content: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { content: string };
      const [message] = await appendUserMessages(deps, id, [body.content]);
      req.idemResourceId = message!.id;
      reply.code(201);
      return { message: toMessageDto(message!) };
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
                required: ['content'],
                additionalProperties: false,
                properties: { content: { type: 'string', minLength: 1 } },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { messages: Array<{ content: string }> };
      const created = await appendUserMessages(
        deps,
        id,
        body.messages.map((m) => m.content),
      );
      req.idemResourceId = created[0]!.id;
      reply.code(201);
      return { messages: created.map(toMessageDto), count: created.length };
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
    return { messages: page.items.map(toMessageDto), next_cursor: page.next_cursor };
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
    return { message: toMessageDto(deleted!) };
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
