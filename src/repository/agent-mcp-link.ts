import { and, eq } from 'drizzle-orm';
import { agentMcpLink } from '../db/schema/index.js';
import { BaseRepository } from './base.js';

/** agent_mcp_link 行（第二关 §5.17）。PK 为复合键 (agent_id, mcp_server_id)。 */
export type AgentMCPLinkRow = typeof agentMcpLink.$inferSelect;
export type AgentMCPLinkNew = typeof agentMcpLink.$inferInsert;

/**
 * AgentMCPLinkRepository：Agent ↔ MCP 归属与启用开关（`UNIQUE(agent_id, mcp_server_id)`）。
 */
export class AgentMCPLinkRepository extends BaseRepository {
  async create(input: AgentMCPLinkNew): Promise<AgentMCPLinkRow> {
    const [row] = await this.db
      .insert(agentMcpLink)
      .values({
        agentId: input.agentId,
        mcpServerId: input.mcpServerId,
        enabled: input.enabled ?? 1,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();
    return row!;
  }

  /** 某 Agent 的全部 MCP 链接。 */
  async listByAgent(agentId: string): Promise<AgentMCPLinkRow[]> {
    return this.db
      .select()
      .from(agentMcpLink)
      .where(eq(agentMcpLink.agentId, agentId));
  }

  async findByAgentAndServer(agentId: string, mcpServerId: string): Promise<AgentMCPLinkRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentMcpLink)
      .where(and(eq(agentMcpLink.agentId, agentId), eq(agentMcpLink.mcpServerId, mcpServerId)))
      .limit(1);
    return row;
  }

  /** 启用开关切换。 */
  async setEnabled(agentId: string, mcpServerId: string, enabled: 0 | 1): Promise<AgentMCPLinkRow | undefined> {
    const [row] = await this.db
      .update(agentMcpLink)
      .set({ enabled })
      .where(and(eq(agentMcpLink.agentId, agentId), eq(agentMcpLink.mcpServerId, mcpServerId)))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维）。 */
  async delete(agentId: string, mcpServerId: string): Promise<boolean> {
    const [row] = await this.db
      .delete(agentMcpLink)
      .where(and(eq(agentMcpLink.agentId, agentId), eq(agentMcpLink.mcpServerId, mcpServerId)))
      .returning({ agentId: agentMcpLink.agentId });
    return row !== undefined;
  }

  /** 某 Agent 启用中的 MCP 服务器 id 列表（供 Tool Runtime 选择）。 */
  async listEnabledServerIds(agentId: string): Promise<string[]> {
    const rows = await this.db
      .select({ mcpServerId: agentMcpLink.mcpServerId })
      .from(agentMcpLink)
      .where(and(eq(agentMcpLink.agentId, agentId), eq(agentMcpLink.enabled, 1)));
    return rows.map((r) => r.mcpServerId);
  }
}
