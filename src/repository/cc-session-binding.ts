import { and, eq } from 'drizzle-orm';
import { ccSessionBinding } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

export type CcSessionBindingRow = typeof ccSessionBinding.$inferSelect;
export type CcSessionBindingNew = typeof ccSessionBinding.$inferInsert;

export class CcSessionBindingRepository extends BaseRepository {
  async findByConversation(conversationId: string): Promise<CcSessionBindingRow | undefined> {
    const [row] = await this.db.select().from(ccSessionBinding)
      .where(eq(ccSessionBinding.conversationId, conversationId)).limit(1);
    return row;
  }

  async upsert(input: CcSessionBindingNew): Promise<CcSessionBindingRow> {
    const [row] = await this.db.insert(ccSessionBinding).values(input)
      .onConflictDoUpdate({
        target: ccSessionBinding.conversationId,
        set: {
          contextEpochId:input.contextEpochId,
          ccSessionId: input.ccSessionId,
          processId: input.processId,
          configHash: input.configHash,
          status: input.status,
          activeGenerationId: input.activeGenerationId,
          forkedFromConversationId: input.forkedFromConversationId,
          forkedFromSessionId: input.forkedFromSessionId,
          lastSeenAt: input.lastSeenAt,
          updatedAt: input.updatedAt,
        },
      }).returning();
    return row!;
  }

  async markInterrupted(conversationId: string, now = new Date()): Promise<CcSessionBindingRow | undefined> {
    const [row] = await this.db.update(ccSessionBinding).set({
      status: 'interrupted', processId: null, activeGenerationId: null, lastSeenAt: now, updatedAt: now,
    }).where(eq(ccSessionBinding.conversationId, conversationId)).returning();
    return row;
  }

  async captureIfActive(conversationId: string, generationId: string, patch: Partial<CcSessionBindingNew>): Promise<CcSessionBindingRow | undefined> {
    const [row] = await this.db.update(ccSessionBinding).set(patch)
      .where(and(eq(ccSessionBinding.conversationId, conversationId), eq(ccSessionBinding.activeGenerationId, generationId)))
      .returning();
    return row;
  }

  async finishIfActive(conversationId: string, generationId: string, patch: Partial<CcSessionBindingNew>): Promise<CcSessionBindingRow | undefined> {
    return this.captureIfActive(conversationId, generationId, patch);
  }
}
