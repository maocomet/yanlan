import { and, asc, eq } from 'drizzle-orm';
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
 * auth_token_ref 只存 secret_ref；7.3 起 ciphertext（BYTEA）与 ref 一并落库，ref 指向本行不可变版本。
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
        // 7.3：真实 external auth token 密文（BYTEA；5.7/6.3/6.4 同模式）
        authTokenCiphertext: input.authTokenCiphertext,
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

  /** 全部配置（按名称升序；管理 API GET list 用）。 */
  async listAll(): Promise<ExternalRuntimeConfigRow[]> {
    return this.db.select().from(externalRuntimeConfig).orderBy(asc(externalRuntimeConfig.name));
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

  /** 断言 name 唯一（约束测试辅助；7.3 服务层预检 409）。 */
  async countByName(name: string): Promise<number> {
    const rows = await this.db
      .select({ id: externalRuntimeConfig.id })
      .from(externalRuntimeConfig)
      .where(and(eq(externalRuntimeConfig.name, name)));
    return rows.length;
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
