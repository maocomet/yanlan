import { and, asc, eq } from 'drizzle-orm';
import { mcpServer } from '../db/schema/index.js';
import { ulid } from '../types/ulid.js';
import { BaseRepository } from './base.js';

/** mcp_server 行（第二关 §5.16）。 */
export type MCPServerRow = typeof mcpServer.$inferSelect;
export type MCPServerNew = typeof mcpServer.$inferInsert;

function now(): Date {
  return new Date();
}

/**
 * MCPServerRepository：MCP 服务器配置（`UNIQUE(name)`）。
 * auth_token_ref 只存 secret_ref，不存明文 token。
 */
export class MCPServerRepository extends BaseRepository {
  async create(input: MCPServerNew): Promise<MCPServerRow> {
    const ts = now();
    const [row] = await this.db
      .insert(mcpServer)
      .values({
        id: input.id ?? ulid(),
        name: input.name,
        description: input.description,
        url: input.url,
        transport: input.transport ?? 'streamable-http',
        authType: input.authType ?? 'none',
        authTokenRef: input.authTokenRef,
        // 6.4：真实 MCP auth token 密文（BYTEA；auth_type=none 时为 null，5.7/6.3 同模式）
        authTokenCiphertext: input.authTokenCiphertext,
        cachedTools: input.cachedTools,
        status: input.status ?? 'disconnected',
        enabled: input.enabled ?? 1,
        createdAt: input.createdAt ?? ts,
        updatedAt: input.updatedAt ?? ts,
      })
      .returning();
    return row!;
  }

  async findById(id: string): Promise<MCPServerRow | undefined> {
    const [row] = await this.db.select().from(mcpServer).where(eq(mcpServer.id, id)).limit(1);
    return row;
  }

  async findByName(name: string): Promise<MCPServerRow | undefined> {
    const [row] = await this.db.select().from(mcpServer).where(eq(mcpServer.name, name)).limit(1);
    return row;
  }

  /** 启用中的服务器列表（按名称升序）。 */
  async listEnabled(): Promise<MCPServerRow[]> {
    return this.db
      .select()
      .from(mcpServer)
      .where(eq(mcpServer.enabled, 1))
      .orderBy(asc(mcpServer.name));
  }

  async listAll(): Promise<MCPServerRow[]> {
    return this.db.select().from(mcpServer).orderBy(asc(mcpServer.name));
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        MCPServerNew,
        | 'name'
        | 'description'
        | 'url'
        | 'transport'
        | 'authType'
        | 'authTokenRef'
        | 'authTokenCiphertext'
        | 'cachedTools'
        | 'status'
        | 'enabled'
      >
    >,
  ): Promise<MCPServerRow | undefined> {
    const [row] = await this.db
      .update(mcpServer)
      .set({ ...patch, updatedAt: now() })
      .where(eq(mcpServer.id, id))
      .returning();
    return row;
  }

  /** 硬删除（仅测试/运维；agent_mcp_link CASCADE、tool_call SET NULL）。 */
  async delete(id: string): Promise<boolean> {
    const [row] = await this.db.delete(mcpServer).where(eq(mcpServer.id, id)).returning({ id: mcpServer.id });
    return row !== undefined;
  }

  /** 断言 name 唯一（约束测试辅助）。 */
  async countByName(name: string): Promise<number> {
    const rows = await this.db
      .select({ id: mcpServer.id })
      .from(mcpServer)
      .where(and(eq(mcpServer.name, name)));
    return rows.length;
  }
}
