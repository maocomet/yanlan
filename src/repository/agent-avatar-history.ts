import { asc, eq } from 'drizzle-orm';
import { agentAvatarHistory } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** agent_avatar_history 行（第二关 §5.5）。 */
export type AgentAvatarHistoryRow = typeof agentAvatarHistory.$inferSelect;
export type AgentAvatarHistoryNew = typeof agentAvatarHistory.$inferInsert;
/** 7.1 create 入参：id 由仓储生成（`?? ulid()`），调用方可省略。 */
export type AgentAvatarHistoryCreate = Omit<AgentAvatarHistoryNew, 'id'> & { id?: string };

function now(): Date {
  return new Date();
}

/**
 * AgentAvatarHistoryRepository：头像变更历史（每次 set_my_avatar / system 变更 append 一行，
 * changed_by / reason / changed_at 可追溯；7-5 历史保留）。
 */
export class AgentAvatarHistoryRepository extends BaseRepository {
  async create(input: AgentAvatarHistoryCreate): Promise<AgentAvatarHistoryRow> {
    const [row] = await this.db
      .insert(agentAvatarHistory)
      .values({
        id: input.id ?? ulid(),
        agentId: input.agentId,
        avatarAssetId: input.avatarAssetId,
        changedBy: input.changedBy,
        reason: input.reason,
        changedAt: input.changedAt ?? now(),
      })
      .returning();
    return row!;
  }

  /** 某 Agent 的变更历史（changed_at 升序；供追溯 / 测试断言）。 */
  async listByAgent(agentId: string): Promise<AgentAvatarHistoryRow[]> {
    return this.db
      .select()
      .from(agentAvatarHistory)
      .where(eq(agentAvatarHistory.agentId, agentId))
      .orderBy(asc(agentAvatarHistory.changedAt));
  }
}
