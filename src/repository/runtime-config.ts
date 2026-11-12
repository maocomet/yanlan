import { eq } from 'drizzle-orm';
import { runtimeConfig } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';
import { ProviderModelRepository } from './provider-model.js';
import { ExternalRuntimeConfigRepository } from './external-runtime-config.js';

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
    if (!row) return row;
    // The old per-agent `tools` field was a UI master switch. New reads use the
    // actual provider contract; existing Generation snapshots remain immutable.
    const caps = row.capabilities as Record<string, unknown>;
    let support: boolean | undefined;
    if (row.externalRuntimeConfigId) {
      const ext = await new ExternalRuntimeConfigRepository(this.db).findById(row.externalRuntimeConfigId);
      const declared = (ext?.capabilities as Record<string, unknown> | undefined)?.tools;
      if (typeof declared === 'boolean') support = declared;
    } else if (row.providerConnectionId) {
      const model = await new ProviderModelRepository(this.db).findByConnectionAndModel(row.providerConnectionId, row.model);
      if (model?.supportsTools === 1) support = true;
      else if (model) {
        // Discovery's integer 0 also means "not declared" for DS/GLM. Do not
        // invent a negative contract from that default, or undo verified legacy
        // capability declarations. Explicit provider metadata remains decisive.
        const raw = model.rawMetadata as Record<string, unknown> | null;
        const declared = raw?.supported_parameters ?? raw?.supportedParameters;
        if (raw?.source === 'manual' || raw?.supports_tools === false || raw?.supportsTools === false || Array.isArray(declared) && !declared.includes('tools')) support = false;
      }
    }
    return support === undefined ? row : { ...row, capabilities: { ...caps, tools: support } };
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
