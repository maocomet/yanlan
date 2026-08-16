import { asc, eq } from 'drizzle-orm';
import { externalRuntimeConfig } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** external_runtime_config 行（第二关 §5.19）。 */
export type ExternalRuntimeConfigRow = typeof externalRuntimeConfig.$inferSelect;
export type ExternalRuntimeConfigNew = typeof externalRuntimeConfig.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * ExternalRuntimeConfigRepository：外部 Runtime 配置（`UNIQUE(name)`）。
 * auth_token_ref 只存 secret_ref。
 */
export class ExternalRuntimeConfigRepository extends BaseRepository {
  async create(input: ExternalRuntimeConfigNew): Promise<ExternalRuntimeConfigRow> {
    const ts = now();
    const [row] = await this.db
      .insert(externalRuntimeConfig)
      .values({
        id: input.id ?? ulid(),
        name: input.name,
        baseUrl: input.baseUrl,
        authTokenRef: input.authTokenRef,
        capabilities: input.capabilities ?? {},
        status: input.status ?? 'unknown',
        enabled: input.enabled ?? 1,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<ExternalRuntimeConfigRow | undefined> {
    const [row] = await this.db
      .select()
      .from(externalRuntimeConfig)
      .where(eq(externalRuntimeConfig.id, id))
      .limit(1);
    return row;
  }

  async findByName(name: string): Promise<ExternalRuntimeConfigRow | undefined> {
    const [row] = await this.db
      .select()
      .from(externalRuntimeConfig)
      .where(eq(externalRuntimeConfig.name, name))
      .limit(1);
    return row;
  }

  async listEnabled(): Promise<ExternalRuntimeConfigRow[]> {
    return this.db
      .select()
      .from(externalRuntimeConfig)
      .where(eq(externalRuntimeConfig.enabled, 1))
      .orderBy(asc(externalRuntimeConfig.name));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<ExternalRuntimeConfigNew, 'name' | 'baseUrl' | 'authTokenRef' | 'capabilities' | 'status' | 'enabled'>
    >,
  ): Promise<ExternalRuntimeConfigRow | undefined> {
    const [row] = await this.db
      .update(externalRuntimeConfig)
      .set({ ...patch, updatedAt: now() })
      .where(eq(externalRuntimeConfig.id, id))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db
      .delete(externalRuntimeConfig)
      .where(eq(externalRuntimeConfig.id, id))
      .returning({ id: externalRuntimeConfig.id });
    return row !== undefined;
  }
}
