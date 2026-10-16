import { and, asc, eq, notInArray, sql } from 'drizzle-orm';
import { providerModel } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** provider_model 行（第二关 §5.12 建表 / Gate 1 扩展兼容字段）。 */
export type ProviderModelRow = typeof providerModel.$inferSelect;
export type ProviderModelNew = typeof providerModel.$inferInsert;

/**
 * 批量 upsert 的单条模型输入（由 Discovery Service 规范化 DTO 转换；model_id 必须原样保存）。
 * 字段可空 / 空数组 = "未声明" → 按不支持处理（任务书 §2.1 / Gate 0 D1，不猜测）。
 */
export interface ProviderModelUpsertInput {
  modelId: string;
  displayName?: string | null;
  contextLength?: number | null;
  inputModalities?: unknown[] | null;
  outputModalities?: unknown[] | null;
  supportedParameters?: unknown[] | null;
  pricing?: Record<string, unknown> | null;
  rawMetadata?: unknown;
  supportsStreaming?: boolean;
  supportsTools?: boolean;
}

/**
 * ProviderModelRepository：Provider 模型列表（动态发现结果）。
 *
 * **可用性语义（Gate 0 D1 / 任务书 §2.1）**：
 * - 刷新成功：`upsertMany`（唯一键 `provider_model_uq(provider_connection_id, model_id)` 批量 upsert），
 *   本次返回的模型 → `available=1` + `last_seen_at=本次刷新时间`；
 * - 刷新后：`markMissingUnavailable` 把**本次未返回**的模型置 `available=0`（软标记，**禁止 DELETE 行**——
 *   即使仍被 `runtime_config` 引用，也只软标记不硬删，保证快照/引用不悬空）；
 * - 连接被删 → provider_model 随 FK `ON DELETE cascade` 清理（既有行为，属合理）。
 */
export class ProviderModelRepository extends BaseRepository {
  /** 按 connection_id 列全部模型（asc；含 available=0）。 */
  async listByConnectionId(connectionId: string): Promise<ProviderModelRow[]> {
    return this.db
      .select()
      .from(providerModel)
      .where(eq(providerModel.providerConnectionId, connectionId))
      .orderBy(asc(providerModel.modelId));
  }

  /** 按 connection_id 列当前可用模型（available=1，asc）。 */
  async listAvailableByConnectionId(connectionId: string): Promise<ProviderModelRow[]> {
    return this.db
      .select()
      .from(providerModel)
      .where(and(eq(providerModel.providerConnectionId, connectionId), eq(providerModel.available, 1)))
      .orderBy(asc(providerModel.modelId));
  }

  async findById(id: string): Promise<ProviderModelRow | undefined> {
    const [row] = await this.db.select().from(providerModel).where(eq(providerModel.id, id)).limit(1);
    return row;
  }

  /** 按 (connection_id, model_id) 查单条（upsert 冲突判定 / 校验辅助）。 */
  async findByConnectionAndModel(connectionId: string, modelId: string): Promise<ProviderModelRow | undefined> {
    const [row] = await this.db
      .select()
      .from(providerModel)
      .where(and(eq(providerModel.providerConnectionId, connectionId), eq(providerModel.modelId, modelId)))
      .limit(1);
    return row;
  }

  /**
   * 批量 upsert：唯一键 `(provider_connection_id, model_id)`；存在则整体更新（含 available=1 恢复，
   * 若该模型此前被标记 unavailable 但本次重新出现）。返回影响行数。
   *
   * 批量值冲突更新用 `excluded.*`（本次欲插入的行值）——drizzle 对 `set` 中传列引用会生成
   * `SET col = col`（同表列 = 既有值，no-op），因此这里显式用 `sql` 引用 excluded 伪表。
   */
  async upsertMany(connectionId: string, models: ProviderModelUpsertInput[], fetchedAt: Date): Promise<number> {
    if (models.length === 0) return 0;
    const rows = await this.db
      .insert(providerModel)
      .values(
        models.map((m) => ({
          id: ulid(),
          providerConnectionId: connectionId,
          modelId: m.modelId,
          displayName: m.displayName ?? null,
          contextLength: m.contextLength ?? null,
          inputModalities: (m.inputModalities ?? []) as unknown[],
          outputModalities: (m.outputModalities ?? []) as unknown[],
          supportedParameters: (m.supportedParameters ?? []) as unknown[],
          pricing: m.pricing ?? null,
          rawMetadata: m.rawMetadata ?? null,
          available: 1,
          lastSeenAt: fetchedAt,
          supportsStreaming: m.supportsStreaming === false ? 0 : 1,
          supportsTools: m.supportsTools === true ? 1 : 0,
          fetchedAt,
        })),
      )
      .onConflictDoUpdate({
        target: [providerModel.providerConnectionId, providerModel.modelId],
        set: {
          displayName: sql`excluded.display_name`,
          contextLength: sql`excluded.context_length`,
          inputModalities: sql`excluded.input_modalities`,
          outputModalities: sql`excluded.output_modalities`,
          supportedParameters: sql`excluded.supported_parameters`,
          pricing: sql`excluded.pricing`,
          rawMetadata: sql`excluded.raw_metadata`,
          available: 1,
          lastSeenAt: fetchedAt,
          supportsStreaming: sql`excluded.supports_streaming`,
          supportsTools: sql`excluded.supports_tools`,
          fetchedAt,
        },
      })
      .returning({ id: providerModel.id });
    return rows.length;
  }

  /**
   * 把本次未返回的模型软标记为不可用：`available=0` + `last_seen_at=本次刷新时间`。
   * **只软标记，不 DELETE**（Gate 0 R1：provider_model 可能仍被 runtime_config.model 引用，
   * 自由文本无 FK 保护，硬删会导致运行时引用悬空）。返回受影响行数。
   */
  async markMissingUnavailable(connectionId: string, seenModelIds: string[], assessedAt: Date): Promise<number> {
    const rows = await this.db
      .update(providerModel)
      .set({ available: 0, lastSeenAt: assessedAt })
      .where(
        and(
          eq(providerModel.providerConnectionId, connectionId),
          eq(providerModel.available, 1),
          sql`coalesce(${providerModel.rawMetadata}->>'source','') <> 'manual'`,
          // 无返回模型（空列表）→ 全部置不可用；否则排除本次观测到的 model_id
          seenModelIds.length === 0 ? undefined : notInArray(providerModel.modelId, seenModelIds),
        ),
      )
      .returning({ id: providerModel.id });
    return rows.length;
  }

  /** 按 connection_id 删除（仅供测试/运维；provider_connection 删除时 FK cascade 已覆盖生产路径）。 */
  async deleteByConnection(connectionId: string): Promise<number> {
    const rows = await this.db
      .delete(providerModel)
      .where(eq(providerModel.providerConnectionId, connectionId))
      .returning({ id: providerModel.id });
    return rows.length;
  }

  /** 按 id 硬删（仅供测试）。 */
  async deleteById(id: string): Promise<boolean> {
    const [row] = await this.db.delete(providerModel).where(eq(providerModel.id, id)).returning({ id: providerModel.id });
    return row !== undefined;
  }
}
