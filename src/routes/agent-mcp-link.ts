import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import {
  ActorRepository,
  AgentMCPLinkRepository,
  AuditLogRepository,
  MCPServerRepository,
} from '../repository/index.js';
import { toAgentMcpLinkDto } from './dto.js';

export interface AgentMcpLinkRouteDeps {
  actorRepo: Pick<ActorRepository, 'findById'>;
  mcpServerRepo: Pick<MCPServerRepository, 'findById'>;
  linkRepo: AgentMCPLinkRepository;
  auditRepo: AuditLogRepository;
  /** v0.2 Gate 6 §8.4 P1-3：Agent–MCP 绑定变更 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

/**
 * Agent ↔ MCP Server 绑定 API（顺序书 6.4 · agent_mcp_link）：
 * - GET /api/v1/agents/:agentId/mcp-links：某 Agent 的全部绑定；
 * - PUT /api/v1/agents/:agentId/mcp-links/:mcpServerId：body `{ enabled }` —— upsert
 *   （已存在 → setEnabled；不存在 → create）；校验 agent / mcp_server 存在（FK 兜底）。
 * Agent 工具集解析（6.0 `resolveAgentTools`）已消费 `listEnabledServerIds`，本路由仅管理绑定关系。
 */
export function registerAgentMcpLinkRoutes(app: FastifyInstance, deps: AgentMcpLinkRouteDeps): void {
  app.get('/api/v1/agents/:agentId/mcp-links', async (req) => {
    const { agentId } = req.params as { agentId: string };
    const links = await deps.linkRepo.listByAgent(agentId);
    return { mcp_links: links.map(toAgentMcpLinkDto) };
  });

  app.put(
    '/api/v1/agents/:agentId/mcp-links/:mcpServerId',
    {
      schema: {
        body: {
          type: 'object',
          required: ['enabled'],
          additionalProperties: false,
          properties: {
            enabled: { anyOf: [{ type: 'boolean' }, { type: 'integer', minimum: 0, maximum: 1 }] },
          },
        },
      },
    },
    async (req, reply) => {
      const { agentId, mcpServerId } = req.params as { agentId: string; mcpServerId: string };
      const body = req.body as { enabled?: boolean | number };
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : body.enabled === 1;
      const agent = await deps.actorRepo.findById(agentId);
      if (agent === undefined) {
        throw new AppError('not_found', { message: `agent not found: ${agentId}` });
      }
      const server = await deps.mcpServerRepo.findById(mcpServerId);
      if (server === undefined) {
        throw new AppError('not_found', { message: `mcp_server not found: ${mcpServerId}` });
      }
      const existing = await deps.linkRepo.findByAgentAndServer(agentId, mcpServerId);
      const row =
        existing === undefined
          ? await deps.linkRepo.create({ agentId, mcpServerId, enabled: enabled ? 1 : 0, createdAt: new Date() })
          : await deps.linkRepo.setEnabled(agentId, mcpServerId, enabled ? 1 : 0);
      await deps.auditRepo.create({
        actor: 'user',
        action: 'agent_mcp_link.update',
        targetType: 'agent_mcp_link',
        targetId: `${agentId}:${mcpServerId}`,
        before: existing === undefined ? undefined : toAgentMcpLinkDto(existing),
        after: toAgentMcpLinkDto(row!),
        requestId: req.id,
        ip: req.ip,
      });
      deps.syncNotifier?.bump();
      reply.code(200);
      return { mcp_link: toAgentMcpLinkDto(row!) };
    },
  );
}
