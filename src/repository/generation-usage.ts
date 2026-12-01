import { eq, sql } from 'drizzle-orm';
import { generationUsage } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** generation_usage 行（第二关 §5.11 / 第三关 §6.6）。 */
export type GenerationUsageRow = typeof generationUsage.$inferSelect;
export type GenerationUsageNew = typeof generationUsage.$inferInsert;

/**
 * GenerationUsageRepository：每 Generation 一条用量（PK = generation_id，UPSERT）。
 * derived_fields / estimated_fields 为 JSONB 数组（官方/估算字段清单）。
 */
export class GenerationUsageRepository extends BaseRepository {
  /** UPSERT：同 generation 重复写入覆盖（usage 更新语义）。 */
  async upsert(input: GenerationUsageNew): Promise<GenerationUsageRow> {
    const values = {
      generationId: input.generationId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      totalTokens: input.totalTokens,
      reasoningTokens: input.reasoningTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheCreationTokens: input.cacheCreationTokens,
      costAmount: input.costAmount,
      // 5.8 Review A：currency 缺省存 NULL（Provider 不返回货币时**不伪造 USD**）。
      costCurrency: input.costCurrency ?? null,
      provider: input.provider ?? null,
      credits: input.credits ?? null,
      runtimeElapsedMs: input.runtimeElapsedMs ?? null,
      contextUsagePercent: input.contextUsagePercent ?? null,
      usageProvenance: input.usageProvenance ?? null,
      accuracy: input.accuracy ?? 'official',
      derivedFields: input.derivedFields ?? [],
      estimatedFields: input.estimatedFields ?? [],
      createdAt: input.createdAt ?? new Date(),
    };
    const [row] = await this.db
      .insert(generationUsage)
      .values(values)
      .onConflictDoUpdate({
        target: generationUsage.generationId,
        set: {
          inputTokens: values.inputTokens,
          outputTokens: values.outputTokens,
          totalTokens: values.totalTokens,
          reasoningTokens: values.reasoningTokens,
          cacheReadTokens: values.cacheReadTokens,
          cacheCreationTokens: values.cacheCreationTokens,
          costAmount: values.costAmount,
          costCurrency: values.costCurrency,
          provider: values.provider,
          credits: values.credits,
          runtimeElapsedMs: values.runtimeElapsedMs,
          contextUsagePercent: values.contextUsagePercent,
          usageProvenance: values.usageProvenance,
          accuracy: values.accuracy,
          derivedFields: values.derivedFields,
          estimatedFields: values.estimatedFields,
        },
      })
      .returning();
    return row!;
  }

  async getByGeneration(generationId: string): Promise<GenerationUsageRow | undefined> {
    const [row] = await this.db
      .select()
      .from(generationUsage)
      .where(eq(generationUsage.generationId, generationId))
      .limit(1);
    return row;
  }

  /** 用量存在性（终态快照判定辅助）。 */
  async exists(generationId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ generationId: generationUsage.generationId })
      .from(generationUsage)
      .where(eq(generationUsage.generationId, generationId))
      .limit(1);
    return row !== undefined;
  }

  async deleteByGeneration(generationId: string): Promise<boolean> {
    const [row] = await this.db
      .delete(generationUsage)
      .where(eq(generationUsage.generationId, generationId))
      .returning({ generationId: generationUsage.generationId });
    return row !== undefined;
  }

  async totalCount(): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)` }).from(generationUsage);
    return Number(row?.n ?? 0);
  }
}
