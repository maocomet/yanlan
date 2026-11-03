import { eq } from 'drizzle-orm';
import { agentAvatarState } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** agent_avatar_state 行（第二关 §5.4）。 */
export type AgentAvatarStateRow = typeof agentAvatarState.$inferSelect;
export type AgentAvatarStateNew = typeof agentAvatarState.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * AgentAvatarStateRepository：AI 当前头像状态（`PK(agent_id)`，7-3 用户配置 API 不可直接写，
 * 唯一入口 = set_my_avatar 工具 changed_by='ai' / system 直接操作）。
 */
export class AgentAvatarStateRepository extends BaseRepository {
  async getByAgent(agentId: string): Promise<AgentAvatarStateRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentAvatarState)
      .where(eq(agentAvatarState.agentId, agentId))
      .limit(1);
    return row;
  }

  /** 助手头像清空的引用方行锁；调用方必须先锁当前 avatar_asset。 */
  async getByAgentForUpdate(agentId: string): Promise<AgentAvatarStateRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentAvatarState)
      .where(eq(agentAvatarState.agentId, agentId))
      .limit(1)
      .for('update');
    return row;
  }

  /**
   * 按 agent_id 覆盖当前头像（`ON CONFLICT(agent_id) DO UPDATE`）。avatarAssetId 可空——
   * 清空当前头像用 null；`agent_avatar_state.avatar_asset_id` FK restrict 指向 avatar_asset。
   */
  async upsertByAgent(input: {
    agentId: string;
    avatarAssetId?: string | null;
    changedBy: 'ai' | 'system';
    changedAt?: Date;
  }): Promise<AgentAvatarStateRow> {
    const changedAt = input.changedAt ?? now();
    const [row] = await this.db
      .insert(agentAvatarState)
      .values({
        agentId: input.agentId,
        avatarAssetId: input.avatarAssetId ?? null,
        changedBy: input.changedBy,
        changedAt,
      })
      .onConflictDoUpdate({
        target: agentAvatarState.agentId,
        set: {
          avatarAssetId: input.avatarAssetId ?? null,
          changedBy: input.changedBy,
          changedAt,
        },
      })
      .returning();
    return row!;
  }

  /** 7.1 软删边界（7-5）：某资源被多少 agent 状态引用；>0 → 不得删除（409 avatar_in_use）。 */
  async countByAsset(avatarAssetId: string): Promise<number> {
    const rows = await this.db
      .select({ agentId: agentAvatarState.agentId })
      .from(agentAvatarState)
      .where(eq(agentAvatarState.avatarAssetId, avatarAssetId));
    return rows.length;
  }
}
