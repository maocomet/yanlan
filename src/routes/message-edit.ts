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
  SettingsRepository,
} from '../repository/index.js';
import { readEditWindowSeconds } from '../settings/edit-window.js';
import { ulid } from '../types/ulid.js';
import { toMessageDto } from './dto.js';
import { loadAttachmentsByMessages } from './message.js';

export interface MessageEditRouteDeps {
  stickers?: import('../stickers/service.js').StickerService;
  conversationRepo: ConversationRepository;
  messageRepo: MessageRepository;
  revisionRepo: MessageRevisionRepository;
  settingsRepo: SettingsRepository;
  tx: TransactionManager;
  /** v0.2 Gate 3b：编辑响应携带消息附件元数据。 */
  messageAttachmentRepo: MessageAttachmentRepository;
  assetRepo: AttachmentAssetRepository;
  /** v0.2 Gate 6 §8.4：消息编辑 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

/**
 * 限时编辑（第三关 §5.7 / 顺序书 5.1 · 任务书第五关 QQ 式消息语义）：
 * - 仅 `author_kind=user`、未软删的消息可编辑；
 * - 窗口 `settings.message_edit_window_seconds`（默认候选 300s，可配），自 `created_at` 起算；
 *   超窗 → `409 edit_window_expired`；
 * - 旧内容写入 `message_revision`（`revision_seq` 递增），`message.content` 更新 + `edited_at` 置位；
 * - 已提交 Generation 用 `generation_message_link.content_snapshot`（不可变），编辑只影响未来，
 *   不篡改历史快照（本路由不触碰任何 link）；
 * - **不扩展 Idempotency-Key 协议**：PATCH 带/不带 `Idempotency-Key` 均正常执行，不判重。
 */
export function registerMessageEditRoutes(app: FastifyInstance, deps: MessageEditRouteDeps): void {
  app.patch(
    '/api/v1/conversations/:id/messages/:mid',
    {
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
      const { id, mid } = req.params as { id: string; mid: string };
      const body = req.body as { content: string };
      if (body.content.trim() === '') {
        throw new AppError('validation_error', { message: 'content 不能为空' });
      }

      const msg = await deps.messageRepo.findById(mid);
      if (msg === undefined || msg.conversationId !== id) {
        throw new AppError('not_found', { message: 'message not found' });
      }
      if (msg.authorKind !== 'user') {
        throw new AppError('invalid_state', { message: 'only user messages are editable' });
      }
      if (msg.deletedAt !== null) {
        throw new AppError('not_found', { message: 'message not found' });
      }

      // 限时编辑窗口（决策：自 created_at 起算；created_at 不可变，事务外判断即可。
      // 缺失/非法值回退默认 300s 并记 warning，见 edit-window.ts）。
      const windowSeconds = await readEditWindowSeconds(deps.settingsRepo, req.log);
      const ageSeconds = (new Date().getTime() - msg.createdAt.getTime()) / 1000;
      if (ageSeconds > windowSeconds) {
        throw new AppError('edit_window_expired', {
          message: 'edit window expired',
          userMessage: '消息已超过限时编辑窗口',
          technicalDetails: { window_seconds: windowSeconds },
        });
      }

      const now = new Date();
      const updated = await deps.tx.tx(async (client) => {
        const convRepo = new ConversationRepository(client);
        const msgRepo = new MessageRepository(client);
        const revRepo = new MessageRevisionRepository(client);

        // 历史只读（5.1 最终 Review）：锁 conversation 行校验 deleted 状态，
        // 与消息写入路径同一锁语义（防并发软删竞态）。
        const conv = await convRepo.lockById(id);
        if (conv === undefined) {
          throw new AppError('not_found', { message: `conversation not found: ${id}` });
        }
        if (conv.deletedAt !== null) {
          throw new AppError('invalid_state', {
            message: 'conversation is deleted (read-only)',
            userMessage: '会话已删除，历史只读，不可编辑消息',
          });
        }

        // 锁 message 行：并发编辑下 revision_seq 分配互斥（`message_revision_uq` 兜底）。
        const locked = await msgRepo.lockById(mid);
        if (locked === undefined || locked.deletedAt !== null) {
          throw new AppError('not_found', { message: 'message not found' });
        }

        const revisionSeq = await revRepo.nextRevisionSeq(mid);
        await revRepo.create({
          id: ulid(),
          messageId: mid,
          revisionSeq,
          contentBefore: locked.content,
          editedAt: now,
          editedBy: 'user',
        });
        const row = await msgRepo.update(mid, { content: body.content, editedAt: now });
        return row;
      });

      const attachments = await loadAttachmentsByMessages(deps, [updated!]);
      const stickerSegments = await deps.stickers?.resolveAndPersistMessage({
        messageId: updated!.id,
        conversationId: id,
        role: 'user',
        content: updated!.content,
      });
      // 同步 watermark：消息编辑推进会话 updated_at（否则另一设备 sync/changes 感知不到编辑）。
      await deps.conversationRepo.touch(updated!.conversationId);
      deps.syncNotifier?.bump();
      reply.code(200);
      return {
        message: {
          ...toMessageDto(updated!, attachments.get(mid) ?? []),
          ...(stickerSegments && stickerSegments.length > 0 ? { sticker_segments: stickerSegments } : {}),
        },
      };
    },
  );
}
