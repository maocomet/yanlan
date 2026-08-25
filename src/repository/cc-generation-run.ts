import { eq } from 'drizzle-orm';
import { ccGenerationRun } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

export type CcGenerationRunRow = typeof ccGenerationRun.$inferSelect;
export type CcGenerationRunNew = typeof ccGenerationRun.$inferInsert;

export class CcGenerationRunRepository extends BaseRepository {
  async create(input: CcGenerationRunNew): Promise<CcGenerationRunRow> {
    const [row] = await this.db.insert(ccGenerationRun).values(input).returning();
    return row!;
  }

  async findByGeneration(generationId: string): Promise<CcGenerationRunRow | undefined> {
    const [row] = await this.db.select().from(ccGenerationRun)
      .where(eq(ccGenerationRun.generationId, generationId)).limit(1);
    return row;
  }

  async update(generationId: string, patch: Partial<CcGenerationRunNew>): Promise<CcGenerationRunRow | undefined> {
    const [row] = await this.db.update(ccGenerationRun).set(patch)
      .where(eq(ccGenerationRun.generationId, generationId)).returning();
    return row;
  }
}

