import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { requireSession } from "../routes/session-guard.js";
import { AttachmentAssetRepository } from "../repository/index.js";
import { toAttachmentSummaryDto } from "../routes/dto.js";
import { AppError } from "../errors/AppError.js";
import type { ArtifactService } from "./service.js";
export function registerArtifactRoutes(
  app: FastifyInstance,
  service: ArtifactService,
) {
  const auth = async (
    req: FastifyRequest,
    reply: FastifyReply,
    agent: string,
  ) => {
    const user = requireSession(req).userId;
    await service.authorize(user, agent);
    reply
      .header("cache-control", "private, no-store")
      .header("pragma", "no-cache");
    return user;
  };
  app.get("/api/v1/agents/:agentId/artifacts", async (req, reply) => {
    const { agentId } = req.params as {
      agentId: string;
    };
    await auth(req, reply, agentId);
    return service.state(agentId);
  });
  app.put("/api/v1/agents/:agentId/artifacts", async (req, reply) => {
    const { agentId } = req.params as {
      agentId: string;
    };
    return service.save(await auth(req, reply, agentId), agentId, req.body);
  });
  // Stable recovery surface when the model produced files but no final assistant message.
  app.get("/api/v1/conversations/:id/artifacts", async (req, reply) => {
    const { id } = req.params as {
      id: string;
    };
    const c = (
      await service.db.execute<{
        agent_id: string;
      }>(
        sql`SELECT agent_id FROM conversation WHERE id=${id} AND deleted_at IS NULL AND internal_task_id IS NULL`,
      )
    ).rows[0];
    if (!c) throw new AppError("not_found", { message: "对话不存在" });
    const user = await auth(req, reply, c.agent_id);
    const before = (req.query as { before?: unknown }).before;
    if (
      before !== undefined &&
      (typeof before !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(before))
    )
      throw new AppError("validation_error", { message: "文件分页游标无效" });
    const rows = (
      await service.db.execute<{
        id: string;
        generation_id: string;
        asset_id: string;
        message_id: string | null;
      }>(
        sql`SELECT d.id,d.generation_id,d.asset_id,NULL::text message_id FROM artifact_draft_v1 d JOIN generation g ON g.id=d.generation_id JOIN attachment_asset a ON a.id=d.asset_id WHERE g.conversation_id=${id} AND d.owner_user_id=${user} AND d.status='ready' AND a.status='ready' AND ${before ? sql`d.id<${before as string}` : sql`true`} AND NOT EXISTS(SELECT 1 FROM message_attachment ma JOIN message m ON m.id=ma.message_id WHERE ma.attachment_id=d.asset_id AND m.conversation_id=${id} AND m.deleted_at IS NULL AND NOT m.hidden) ORDER BY d.id DESC LIMIT 101`,
      )
    ).rows;
    const page = rows.slice(0, 100);
    const assets = await new AttachmentAssetRepository(service.db).listByIds(
      page.map((r) => r.asset_id),
    );
    return {
      next_cursor: rows.length > 100 ? page.at(-1)!.id : null,
      artifacts: page.map((r) => ({
        generation_id: r.generation_id,
        message_id: r.message_id,
        attachment: toAttachmentSummaryDto(
          assets.find((a) => a.id === r.asset_id)!,
        ),
      })),
    };
  });
}
