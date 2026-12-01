import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { generationMessageLink, message } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** generation_message_link 行（第二关 §5.10 / 第三关 §6.8）。 */
export type GenerationMessageLinkRow = typeof generationMessageLink.$inferSelect;
export type GenerationMessageLinkNew = typeof generationMessageLink.$inferInsert;

export type LinkDirection = 'input' | 'output';

/** 历史重建行：link 快照 + message 当前 `deleted_at`（ContextAssembler 排除已删消息）。 */
export interface LinkWithMessageStatus extends GenerationMessageLinkRow {
  messageDeletedAt: Date | null;
  messageHidden?:boolean;
  messageCreatedAt?: Date;
  messageTimeContextV1?: unknown;
  messageAuthorKind?: string;
  messageSourceEvent?: unknown;
  messageConversationSeq?: number;
}

/**
 * GenerationMessageLinkRepository：Generation ↔ Message 关联（输入/输出快照）。
 * 只记录 ContextAssembler 截断后真正提交的最终输入 + `is_trigger`（第三关 §6.8）。
 */
export class GenerationMessageLinkRepository extends BaseRepository {
  async create(input: GenerationMessageLinkNew): Promise<GenerationMessageLinkRow> {
    const [row] = await this.db
      .insert(generationMessageLink)
      .values({
        id: input.id ?? ulid(),
        generationId: input.generationId,
        messageId: input.messageId,
        direction: input.direction,
        seqInGeneration: input.seqInGeneration,
        isTrigger: input.isTrigger ?? false,
        roleSnapshot: input.roleSnapshot,
        contentSnapshot: input.contentSnapshot,
      })
      .returning();
    return row!;
  }

  /** Insert one batch inside the caller's generation transaction. */
  async createMany(entries: GenerationMessageLinkNew[]): Promise<void> {
    for (let start = 0; start < entries.length; start += 256) {
      const batch = entries.slice(start, start + 256);
      await this.db.insert(generationMessageLink).values(batch.map(input => ({
        ...input,
        id: input.id ?? ulid(),
        isTrigger: input.isTrigger ?? false,
      })));
    }
  }

  async findById(id: string): Promise<GenerationMessageLinkRow | undefined> {
    const [row] = await this.db.select().from(generationMessageLink).where(eq(generationMessageLink.id, id)).limit(1);
    return row;
  }

  /** 某 Generation 的全部关联，按 `seq_in_generation` 升序（保留提交顺序）。 */
  async listByGeneration(generationId: string): Promise<GenerationMessageLinkRow[]> {
    return this.db
      .select()
      .from(generationMessageLink)
      .where(eq(generationMessageLink.generationId, generationId))
      .orderBy(asc(generationMessageLink.seqInGeneration));
  }

  /** 任务书 4.6：按 generation 拉取 input snapshot（含 `is_trigger`），按提交顺序。 */
  async listInputsByGeneration(generationId: string): Promise<GenerationMessageLinkRow[]> {
    return this.db
      .select()
      .from(generationMessageLink)
      .where(
        and(eq(generationMessageLink.generationId, generationId), eq(generationMessageLink.direction, 'input')),
      )
      .orderBy(asc(generationMessageLink.seqInGeneration));
  }

  /** 按 generation 拉取 output links（assistant 消息），按 `seq_in_generation` 升序（5.4 落库 / 终态快照）。 */
  async listOutputsByGeneration(generationId: string): Promise<GenerationMessageLinkRow[]> {
    return this.db
      .select()
      .from(generationMessageLink)
      .where(
        and(eq(generationMessageLink.generationId, generationId), eq(generationMessageLink.direction, 'output')),
      )
      .orderBy(asc(generationMessageLink.seqInGeneration));
  }

  /**
   * 历史重建原语（第三关 §6.8 / 顺序书 5.2）：某 Generation 的 **input(仅 is_trigger=true) + 全部 output**
   * links，按 `seq_in_generation` 升序，join message 带出当前 `deleted_at`。
   * 只取"本轮真正的新消息 + 对应回复"；`is_trigger=false` 的 input（本轮实际看到的审计事实）
   * **绝不**再次进入下一轮历史。
   */
  async listContextLinksByGeneration(generationId: string): Promise<LinkWithMessageStatus[]> {
    return this.listContextLinksByGenerations([generationId]);
  }

  async listContextLinksByGenerations(generationIds: string[]): Promise<LinkWithMessageStatus[]> {
    if (generationIds.length === 0) return [];
    return this.db
      .select({
        id: generationMessageLink.id,
        generationId: generationMessageLink.generationId,
        messageId: generationMessageLink.messageId,
        direction: generationMessageLink.direction,
        seqInGeneration: generationMessageLink.seqInGeneration,
        isTrigger: generationMessageLink.isTrigger,
        roleSnapshot: generationMessageLink.roleSnapshot,
        contentSnapshot: generationMessageLink.contentSnapshot,
        messageDeletedAt: message.deletedAt,
        messageHidden:message.hidden,
        messageCreatedAt: message.createdAt,
        messageTimeContextV1: message.timeContextV1,
        messageAuthorKind: message.authorKind,
        messageSourceEvent: message.sourceEvent,
        messageConversationSeq: message.conversationSeq,
      })
      .from(generationMessageLink)
      .innerJoin(message, eq(message.id, generationMessageLink.messageId))
      .where(
        and(
          inArray(generationMessageLink.generationId, generationIds),
          or(
            eq(generationMessageLink.direction, 'output'),
            and(eq(generationMessageLink.direction, 'input'), eq(generationMessageLink.isTrigger, true)),
          ),
        ),
      )
      .orderBy(asc(generationMessageLink.seqInGeneration));
  }

  /** 某 Message 参与过的全部关联（未答复 Trigger 判定等业务在此之上）。 */
  async listByMessage(messageId: string): Promise<GenerationMessageLinkRow[]> {
    return this.db
      .select()
      .from(generationMessageLink)
      .where(eq(generationMessageLink.messageId, messageId))
      .orderBy(asc(generationMessageLink.seqInGeneration));
  }

  /** 是否已作为 `is_trigger=true` 的 input 关联到某 Generation（只读原语）。 */
  async hasTriggerLink(messageId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: generationMessageLink.id })
      .from(generationMessageLink)
      .where(and(eq(generationMessageLink.messageId, messageId), eq(generationMessageLink.isTrigger, true)))
      .limit(1);
    return row !== undefined;
  }

  /** 硬删除（仅测试/运维）。 */
  async deleteByGeneration(generationId: string): Promise<number> {
    const rows = await this.db
      .delete(generationMessageLink)
      .where(eq(generationMessageLink.generationId, generationId))
      .returning({ id: generationMessageLink.id });
    return rows.length;
  }
}
