import { eq, inArray } from 'drizzle-orm';
import { attachmentDerivative } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** attachment_derivative 行（v0.2 Gate 3 §4.1）。 */
export type AttachmentDerivativeRow = typeof attachmentDerivative.$inferSelect;
export type AttachmentDerivativeNew = typeof attachmentDerivative.$inferInsert;
/** create 入参：id / createdAt / updatedAt 由仓储生成，调用方可省略。 */
export type AttachmentDerivativeCreate = Omit<AttachmentDerivativeNew, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

function now(): Date {
  return new Date();
}

/**
 * AttachmentDerivativeRepository：PDF 提取文本 / 缩略图 / 音频转写等派生物。
 * 每种派生每附件至多一条（`attachment_derivative_uq`）；解析失败 status='failed' + error_code，
 * 不影响原文件可下载。
 */
export class AttachmentDerivativeRepository extends BaseRepository {
  async create(input: AttachmentDerivativeCreate): Promise<AttachmentDerivativeRow> {
    const ts = now();
    const [row] = await this.db
      .insert(attachmentDerivative)
      .values({
        id: input.id ?? ulid(),
        attachmentId: input.attachmentId,
        kind: input.kind,
        status: input.status ?? 'pending',
        textContent: input.textContent,
        storageKey: input.storageKey,
        metadata: input.metadata ?? {},
        errorCode: input.errorCode,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  /** 按附件列出全部派生，按 kind 升序。 */
  async listByAttachment(attachmentId: string): Promise<AttachmentDerivativeRow[]> {
    return this.db
      .select()
      .from(attachmentDerivative)
      .where(eq(attachmentDerivative.attachmentId, attachmentId))
      .orderBy(attachmentDerivative.kind);
  }

  /** 批量按附件列出全部派生（Gate 4a：ContextAssembler 一次装载多个附件派生，避免 N+1）。 */
  async listByAttachments(attachmentIds: string[]): Promise<AttachmentDerivativeRow[]> {
    if (attachmentIds.length === 0) return [];
    return this.db
      .select()
      .from(attachmentDerivative)
      .where(inArray(attachmentDerivative.attachmentId, attachmentIds))
      .orderBy(attachmentDerivative.attachmentId, attachmentDerivative.kind);
  }

  /** 更新派生状态（Gate 4 文本提取 / 转写推进用）。 */
  async update(
    id: string,
    patch: Partial<Pick<AttachmentDerivativeNew, 'status' | 'textContent' | 'metadata' | 'errorCode'>>,
  ): Promise<AttachmentDerivativeRow | undefined> {
    const [row] = await this.db
      .update(attachmentDerivative)
      .set({ ...patch, updatedAt: now() })
      .where(eq(attachmentDerivative.id, id))
      .returning();
    return row;
  }
}
