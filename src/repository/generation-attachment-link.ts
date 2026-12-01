import { eq, inArray } from 'drizzle-orm';
import { generationAttachmentLink } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** generation_attachment_link 行（v0.2 Gate 3 §4.1 / Gate 4 快照）。 */
export type GenerationAttachmentLinkRow = typeof generationAttachmentLink.$inferSelect;
export type GenerationAttachmentLinkNew = typeof generationAttachmentLink.$inferInsert;

export type AttachmentLinkDirection = 'input' | 'output';

/**
 * GenerationAttachmentLinkRepository：冻结本代实际使用的附件与校验和（同级快照）。
 * 被 Generation 引用（FK restrict）→ 附件不可物理删除，只可软删（历史可审计）。
 */
export class GenerationAttachmentLinkRepository extends BaseRepository {
  async create(input: GenerationAttachmentLinkNew): Promise<GenerationAttachmentLinkRow> {
    const [row] = await this.db
      .insert(generationAttachmentLink)
      .values({
        id: input.id ?? ulid(),
        generationId: input.generationId,
        attachmentId: input.attachmentId,
        direction: input.direction,
        snapshot: input.snapshot,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();
    return row!;
  }

  /** Insert one batch inside the caller's generation transaction. */
  async createMany(entries: GenerationAttachmentLinkNew[]): Promise<void> {
    for (let start = 0; start < entries.length; start += 256) {
      const batch = entries.slice(start, start + 256);
      await this.db.insert(generationAttachmentLink).values(batch.map(input => ({
        ...input,
        id: input.id ?? ulid(),
        createdAt: input.createdAt ?? new Date(),
      })));
    }
  }

  /** 某 Generation 的全部附件快照（Gate 4 retry 复用原快照用）。 */
  async listByGeneration(generationId: string): Promise<GenerationAttachmentLinkRow[]> {
    return this.db
      .select()
      .from(generationAttachmentLink)
      .where(eq(generationAttachmentLink.generationId, generationId));
  }

  async listByGenerations(generationIds: string[]): Promise<GenerationAttachmentLinkRow[]> {
    if (generationIds.length === 0) return [];
    return this.db.select().from(generationAttachmentLink)
      .where(inArray(generationAttachmentLink.generationId, generationIds));
  }

  /** 某附件被多少 Generation 引用；>0 → 只可软删（FK restrict 兜底）。 */
  async countByAttachment(attachmentId: string): Promise<number> {
    const rows = await this.db
      .select({ id: generationAttachmentLink.id })
      .from(generationAttachmentLink)
      .where(eq(generationAttachmentLink.attachmentId, attachmentId));
    return rows.length;
  }
}
