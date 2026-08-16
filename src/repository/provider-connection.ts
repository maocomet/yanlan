import { asc, desc, eq } from 'drizzle-orm';
import { providerConnection } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** provider_connection 行（第二关 §5.12）。apiKeyCiphertext 为 BYTEA（Buffer），不透出明文。 */
export type ProviderConnectionRow = typeof providerConnection.$inferSelect;
export type ProviderConnectionNew = typeof providerConnection.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * ProviderConnectionRepository：Provider 连接配置。
 * **Secret 边界**：api_key_ciphertext 只存密文（BYTEA），仓储绝不解密 / 不返回明文；
 * 明文读取经 SecretStore（4.3），归第五/六关接线。
 */
export class ProviderConnectionRepository extends BaseRepository {
  async create(input: ProviderConnectionNew): Promise<ProviderConnectionRow> {
    const ts = now();
    const [row] = await this.db
      .insert(providerConnection)
      .values({
        id: input.id ?? ulid(),
        provider: input.provider,
        name: input.name,
        baseUrl: input.baseUrl,
        apiKeyCiphertext: input.apiKeyCiphertext,
        keyRef: input.keyRef,
        status: input.status ?? 'untested',
        enabled: input.enabled ?? 1,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<ProviderConnectionRow | undefined> {
    const [row] = await this.db.select().from(providerConnection).where(eq(providerConnection.id, id)).limit(1);
    return row;
  }

  /** 按 provider 列出（asc，可含 enabled=0）。 */
  async listByProvider(provider: string): Promise<ProviderConnectionRow[]> {
    return this.db
      .select()
      .from(providerConnection)
      .where(eq(providerConnection.provider, provider))
      .orderBy(asc(providerConnection.name));
  }

  /** 仅启用的连接（按名称升序）。 */
  async listEnabled(): Promise<ProviderConnectionRow[]> {
    return this.db
      .select()
      .from(providerConnection)
      .where(eq(providerConnection.enabled, 1))
      .orderBy(asc(providerConnection.name));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<ProviderConnectionNew, 'name' | 'baseUrl' | 'apiKeyCiphertext' | 'keyRef' | 'status' | 'enabled'>
    >,
  ): Promise<ProviderConnectionRow | undefined> {
    const [row] = await this.db
      .update(providerConnection)
      .set({ ...patch, updatedAt: now() })
      .where(eq(providerConnection.id, id))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维；provider_model 会 CASCADE）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(providerConnection).where(eq(providerConnection.id, id)).returning({ id: providerConnection.id });
    return row !== undefined;
  }

  async listAll(): Promise<ProviderConnectionRow[]> {
    return this.db.select().from(providerConnection).orderBy(desc(providerConnection.createdAt));
  }
}
