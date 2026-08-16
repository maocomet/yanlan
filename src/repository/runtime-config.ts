import { eq } from 'drizzle-orm';
import { runtimeConfig } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** runtime_config 行（第二关 §5.14）。 */
export type RuntimeConfigRow = typeof runtimeConfig.$inferSelect;
export type RuntimeConfigNew = typeof runtimeConfig.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * RuntimeConfigRepository：Agent 的 Runtime 配置（每 Agent 至多一条，`UNIQUE(agent_id)`）。
 * provider_connection_id / external_runtime_config_id 可空（SET NULL）。
 */
export class RuntimeConfigRepository extends BaseRepository {
  async create(input: RuntimeConfigNew): Promise<RuntimeConfigRow> {
    const ts = now();
    const [row] = await this.db
      .insert(runtimeConfig)
      .values({
        id: input.id ?? ulid(),
        agentId: input.agentId,
        runtimeType: input.runtimeType,
        providerConnectionId: input.providerConnectionId,
        externalRuntimeConfigId: input.externalRuntimeConfigId,
        model: input.model,
        params: input.params ?? {},
        capabilities: input.capabilities ?? {},
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<RuntimeConfigRow | undefined> {
    const [row] = await this.db.select().from(runtimeConfig).where(eq(runtimeConfig.id, id)).limit(1);
    return row;
  }

  /** 按 Agent 查询（`runtime_config_agent_id_uq` 唯一）。 */
  async findByAgent(agentId: string): Promise<RuntimeConfigRow | undefined> {
    const [row] = await this.db.select().from(runtimeConfig).where(eq(runtimeConfig.agentId, agentId)).limit(1);
    return row;
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        RuntimeConfigNew,
        'runtimeType' | 'providerConnectionId' | 'externalRuntimeConfigId' | 'model' | 'params' | 'capabilities'
      >
    >,
  ): Promise<RuntimeConfigRow | undefined> {
    const [row] = await this.db
      .update(runtimeConfig)
      .set({ ...patch, updatedAt: now() })
      .where(eq(runtimeConfig.id, id))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维；generation.runtime_config_id 会 SET NULL）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(runtimeConfig).where(eq(runtimeConfig.id, id)).returning({ id: runtimeConfig.id });
    return row !== undefined;
  }
}
