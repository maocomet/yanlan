import { asc, eq } from 'drizzle-orm';
import { searchProviderConfig } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** search_provider_config 行（第二关 §5.18）。 */
export type SearchProviderConfigRow = typeof searchProviderConfig.$inferSelect;
export type SearchProviderConfigNew = typeof searchProviderConfig.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * SearchProviderConfigRepository：搜索 Provider 配置（api_key_ref 只存 secret_ref）。
 */
export class SearchProviderConfigRepository extends BaseRepository {
  async create(input: SearchProviderConfigNew): Promise<SearchProviderConfigRow> {
    const ts = now();
    const [row] = await this.db
      .insert(searchProviderConfig)
      .values({
        id: input.id ?? ulid(),
        provider: input.provider,
        name: input.name,
        apiKeyRef: input.apiKeyRef,
        defaultMaxResults: input.defaultMaxResults ?? 5,
        status: input.status ?? 'untested',
        enabled: input.enabled ?? 1,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<SearchProviderConfigRow | undefined> {
    const [row] = await this.db.select().from(searchProviderConfig).where(eq(searchProviderConfig.id, id)).limit(1);
    return row;
  }

  /** 某 provider 的配置（asc）。 */
  async listByProvider(provider: string): Promise<SearchProviderConfigRow[]> {
    return this.db
      .select()
      .from(searchProviderConfig)
      .where(eq(searchProviderConfig.provider, provider))
      .orderBy(asc(searchProviderConfig.name));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<SearchProviderConfigNew, 'name' | 'apiKeyRef' | 'defaultMaxResults' | 'status' | 'enabled'>
    >,
  ): Promise<SearchProviderConfigRow | undefined> {
    const [row] = await this.db
      .update(searchProviderConfig)
      .set({ ...patch, updatedAt: now() })
      .where(eq(searchProviderConfig.id, id))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(searchProviderConfig).where(eq(searchProviderConfig.id, id)).returning({ id: searchProviderConfig.id });
    return row !== undefined;
  }
}
