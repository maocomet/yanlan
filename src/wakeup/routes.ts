import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { requireSession, optionalSession } from "../routes/session-guard.js";
import { AppError } from "../errors/AppError.js";
import type { WakeupService } from "./service.js";
import type { WakeupRunner } from "./runner.js";
export function registerWakeupRoutes(
  app: FastifyInstance,
  service: WakeupService,
  runner: () => WakeupRunner | undefined,
  notifications?: (user:string,runId:string)=>Promise<unknown[]>,
) {
  const base = "/api/v1/agents/:agentId/wakeups";
  async function auth(req: FastifyRequest, reply: FastifyReply) {
    const user = requireSession(req).userId,
      agent = (req.params as { agentId: string }).agentId;
    await service.authorize(agent, user);
    reply
      .header("cache-control", "private, no-store")
      .header("pragma", "no-cache")
      .header("vary", "Cookie");
    return { agent, user };
  }
  app.get(base, async (req, reply) => {
    const { agent, user } = await auth(req, reply);
    return service.settings(agent, user);
  });
  app.post(base, async (req, reply) => {
    const { agent, user } = await auth(req, reply);
    return { plan: await service.save(agent, user, req.body) };
  });
  app.put(base + "/:id", async (req, reply) => {
    const { agent, user } = await auth(req, reply);
    const id = (req.params as { id: string }).id;
    const plan = await service.save(agent, user, req.body, id);
    await runner()?.cancelChangedPlan(agent, id);
    return { plan };
  });
  app.delete(base + "/:id", async (req, reply) => {
    const { agent } = await auth(req, reply);
    const id = (req.params as { id: string }).id;
    await service.remove(agent, id);
    await runner()?.cancelChangedPlan(agent, id);
    return { deleted: true };
  });
  app.post(base + "/:id/test", async (req, reply) => {
    const { agent } = await auth(req, reply);
    if (!runner())
      throw new AppError("invalid_state", {
        message: "wakeup runtime unavailable",
        userMessage: "生成运行环境尚未就绪",
      });
    const body = req.body as { confirm_usage?: boolean; request_key?: string };
    if (body?.confirm_usage !== true)
      throw new AppError("validation_error", {
        message: "real usage confirmation required",
        userMessage: "测试唤醒会使用真实模型额度，请明确确认",
      });
    return {
      run: service.publicRun(
        (await service.test(
          agent,
          (req.params as { id: string }).id,
          body.request_key ?? "",
        ))!,
      ),
    };
  });
  app.get(base + "/:id/runs", async (req, reply) => {
    const { agent } = await auth(req, reply);
    await service.plan(agent, (req.params as { id: string }).id);
    return service.histories(
      agent,
      (req.params as { id: string }).id,
      (req.query as { before?: string }).before,
    );
  });
  app.get("/api/v1/agents/:agentId/wakeup-runs/:id", async (req, reply) => {
    const { agent } = await auth(req, reply);
    const id=(req.params as { id:string }).id;
    const result=await service.details(agent,id);
    return {...result,...(notifications?{notifications:await notifications(requireSession(req).userId,id)}:{})};
  });
  app.post(
    "/api/v1/agents/:agentId/wakeup-runs/:id/cancel",
    async (req, reply) => {
      const { agent } = await auth(req, reply);
      await runner()?.cancel(agent, (req.params as { id: string }).id);
      return { cancel_requested: true };
    },
  );
  app.addHook("preHandler", async (req) => {
    if (req.method !== "POST") return;
    const path = new URL(req.url, "http://localhost").pathname;
    const m =
      /^\/api\/v1\/conversations\/([0-9A-HJKMNP-TV-Z]{26})\/messages(?::batch)?$/.exec(
        path,
      );
    if (m) {
      // Global onRequest authentication has already accepted a device session or legacy Bearer.
      const user = optionalSession(req)?.userId;
      const row = (
        await service.db.execute(
          sql`SELECT agent_id FROM conversation WHERE id=${m[1]!}`,
        )
      ).rows[0];
      if (user && row?.agent_id) await service.authorize(String(row.agent_id), user);
      await runner()?.beforeNormal(m[1]!);
    }
  });
}
