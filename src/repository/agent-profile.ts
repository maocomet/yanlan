import { eq } from 'drizzle-orm';
import { agentProfile } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** agent_profile 行（第二关 §5.2）。 */
export type AgentProfileRow = typeof agentProfile.$inferSelect;
export type AgentProfileNew = typeof agentProfile.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * AgentProfileRepository：Agent 身份/资料 + System Prompt 读写。
 * 4.6 仅定义 schema（agent_profile），未建该仓储；第五关 5.2 ContextAssembler 需要读
 * `system_prompt`，5.7 Agent API 需要写（PATCH profile）。本仓储在此补建。
 */
export class AgentProfileRepository extends BaseRepository {
  async getByAgent(agentId: string): Promise<AgentProfileRow | undefined> {
    const [row] = await this.db.select().from(agentProfile).where(eq(agentProfile.agentId, agentId)).limit(1);
    return row;
  }

  /** 配置状态变更串行点；必须仅在事务内调用。 */
  async getByAgentForUpdate(agentId: string): Promise<AgentProfileRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentProfile)
      .where(eq(agentProfile.agentId, agentId))
      .limit(1)
      .for('update');
    return row;
  }

  /**
   * UPSERT：按 agent_id 覆盖资料字段。`system_prompt` 缺省空串；
   * 覆写 `last_edited_by`（'user' | 'ai' | 'system'）与 `updated_at`。
   */
  async upsert(input: AgentProfileNew): Promise<AgentProfileRow> {
    const values = {
      agentId: input.agentId,
      tagline: input.tagline,
      about: input.about,
      avatarEmoji: input.avatarEmoji,
      systemPrompt: input.systemPrompt ?? '',
      aiManaged: input.aiManaged ?? {},
      userManaged: input.userManaged ?? {},
      lastEditedBy: input.lastEditedBy ?? 'system',
      updatedAt: input.updatedAt ?? now(),
    };
    const [row] = await this.db
      .insert(agentProfile)
      .values(values)
      .onConflictDoUpdate({
        target: agentProfile.agentId,
        set: {
          tagline: values.tagline,
          about: values.about,
          avatarEmoji: values.avatarEmoji,
          systemPrompt: values.systemPrompt,
          aiManaged: values.aiManaged,
          userManaged: values.userManaged,
          lastEditedBy: values.lastEditedBy,
          updatedAt: values.updatedAt,
        },
      })
      .returning();
    return row!;
  }

  /** 硬删除（仅测试/运维）。 */
  async delete(agentId: string): Promise<boolean> {
    const [row] = await this.db
      .delete(agentProfile)
      .where(eq(agentProfile.agentId, agentId))
      .returning({ agentId: agentProfile.agentId });
    return row !== undefined;
  }
}
