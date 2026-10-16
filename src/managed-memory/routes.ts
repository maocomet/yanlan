import type { FastifyInstance } from "fastify";
import { requireSession } from "../routes/session-guard.js";
import { ManagedMemoryService } from "./service.js";

export function registerManagedMemoryRoutes(
  app: FastifyInstance,
  service: ManagedMemoryService,
): void {
  const base = "/api/v1/agents/:agentId";
  const params = (raw: unknown) => raw as { agentId: string; id: string };
  app.get(base + "/settings", async (req) => {
    requireSession(req);
    return { settings: await service.settings(params(req.params).agentId) };
  });
  app.put(base + "/settings", async (req) => {
    requireSession(req);
    return {
      settings: await service.saveSettings(
        params(req.params).agentId,
        req.body,
      ),
    };
  });
  app.get(base + "/memories", async (req) => {
    requireSession(req);
    const id = params(req.params).agentId;
    return {
      memories: await service.list(
        id,
        String((req.query as { query?: string }).query ?? ""),
      ),
    };
  });
  app.get(base + "/memories/anchors",async req=>{
    requireSession(req);
    return {memories:await service.anchors(params(req.params).agentId)};
  });
  app.get(base + "/memories/:id", async (req) => {
    requireSession(req);
    const p = params(req.params);
    await service.settings(p.agentId);
    return { memory: await service.get(p.agentId, p.id) };
  });
  app.post(base + "/memories/:action", async (req) => {
    requireSession(req);
    const p = req.params as { agentId: string; action: string };
    return { memory: await service.mutate(p.agentId, p.action, req.body) };
  });
  app.post(base + "/social/:action", async (req) => {
    requireSession(req);
    const p = req.params as { agentId: string; action: string };
    return { result: await service.social(p.agentId, p.action, req.body) };
  });
}
