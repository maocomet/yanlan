import { and, eq } from 'drizzle-orm';
import { kiroGenerationRun, kiroSessionBinding } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

export type KiroSessionBindingRow = typeof kiroSessionBinding.$inferSelect;
export type KiroSessionBindingNew = typeof kiroSessionBinding.$inferInsert;
export type KiroGenerationRunRow = typeof kiroGenerationRun.$inferSelect;
export type KiroGenerationRunNew = typeof kiroGenerationRun.$inferInsert;

/**
 * Isolated Kiro CLI session binding repository (never shared with Claude Code cc_session_binding).
 */
export class KiroSessionBindingRepository extends BaseRepository {
  async findByConversation(conversationId: string): Promise<KiroSessionBindingRow | undefined> {
    const [row] = await this.db
      .select()
      .from(kiroSessionBinding)
      .where(eq(kiroSessionBinding.conversationId, conversationId))
      .limit(1);
    return row;
  }

  async upsert(input: KiroSessionBindingNew): Promise<KiroSessionBindingRow> {
    const [row] = await this.db
      .insert(kiroSessionBinding)
      .values(input)
      .onConflictDoUpdate({
        target: kiroSessionBinding.conversationId,
        set: {
          kiroSessionId: input.kiroSessionId,
          cwd: input.cwd,
          configHash: input.configHash,
          contextEpochId: input.contextEpochId,
          lastMessageId: input.lastMessageId,
          status: input.status,
          activeGenerationId: input.activeGenerationId,
          processId: input.processId,
          lastSeenAt: input.lastSeenAt,
          updatedAt: input.updatedAt,
        },
      })
      .returning();
    return row!;
  }

  async captureIfActive(
    conversationId: string,
    generationId: string,
    patch: Partial<KiroSessionBindingNew>,
  ): Promise<KiroSessionBindingRow | undefined> {
    const [row] = await this.db
      .update(kiroSessionBinding)
      .set(patch)
      .where(
        and(
          eq(kiroSessionBinding.conversationId, conversationId),
          eq(kiroSessionBinding.activeGenerationId, generationId),
        ),
      )
      .returning();
    return row;
  }

  async finishIfActive(
    conversationId: string,
    generationId: string,
    patch: Partial<KiroSessionBindingNew>,
  ): Promise<KiroSessionBindingRow | undefined> {
    return this.captureIfActive(conversationId, generationId, patch);
  }

  async invalidate(conversationId: string, now = new Date()): Promise<KiroSessionBindingRow | undefined> {
    const [row] = await this.db
      .update(kiroSessionBinding)
      .set({
        kiroSessionId: null,
        processId: null,
        activeGenerationId: null,
        status: 'invalidated',
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(eq(kiroSessionBinding.conversationId, conversationId))
      .returning();
    return row;
  }
}

/**
 * Isolated Kiro CLI per-generation audit run repository.
 */
export class KiroGenerationRunRepository extends BaseRepository {
  async create(input: KiroGenerationRunNew): Promise<KiroGenerationRunRow> {
    const [row] = await this.db.insert(kiroGenerationRun).values(input).returning();
    return row!;
  }

  async findByGeneration(generationId: string): Promise<KiroGenerationRunRow | undefined> {
    const [row] = await this.db
      .select()
      .from(kiroGenerationRun)
      .where(eq(kiroGenerationRun.generationId, generationId))
      .limit(1);
    return row;
  }

  async update(
    generationId: string,
    patch: Partial<KiroGenerationRunNew>,
  ): Promise<KiroGenerationRunRow | undefined> {
    const [row] = await this.db
      .update(kiroGenerationRun)
      .set(patch)
      .where(eq(kiroGenerationRun.generationId, generationId))
      .returning();
    return row;
  }
}
