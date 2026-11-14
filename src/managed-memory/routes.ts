import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { requireSession } from "../routes/session-guard.js";
import { ManagedMemoryService } from "./service.js";

export function registerManagedMemoryRoutes(
  app: FastifyInstance,
  service: ManagedMemoryService,
): void {
  const authorize=async(req:FastifyRequest,reply:FastifyReply)=>{
    const session=requireSession(req);await service.authorizeUser(session.userId);
    reply.header('cache-control','private, no-store').header('pragma','no-cache');return session;
  };
  const base = "/api/v1/agents/:agentId";
  const params = (raw: unknown) => raw as { agentId: string; id: string };
  app.get(base + "/settings", async (req,reply) => {
    await authorize(req,reply);
    return { settings: await service.settings(params(req.params).agentId) };
  });
  app.put(base + "/settings", async (req,reply) => {
    await authorize(req,reply);
    return {
      settings: await service.saveSettings(
        params(req.params).agentId,
        req.body,
      ),
    };
  });
  app.get(base+'/memories/page',async(req,reply)=>{await authorize(req,reply);return service.listPage(params(req.params).agentId,String((req.query as {after?:string}).after??''));});
  app.get(base+'/memory-relations/page',async(req,reply)=>{await authorize(req,reply);return service.relationsPage(params(req.params).agentId,String((req.query as {after?:string}).after??''));});
  app.get(base + "/memories", async (req,reply) => {
    await authorize(req,reply);
    const id = params(req.params).agentId;
    return {
      memories: await service.list(
        id,
        String((req.query as { query?: string }).query ?? ""),
        (req.query as {include_deleted?:string}).include_deleted==='true',
      ),
    };
  });
  app.get(base+"/memory-relations",async(req,reply)=>{await authorize(req,reply);const p=params(req.params);return {relations:await service.relations(p.agentId)};});
  app.get(base + "/memories/anchors",async (req,reply)=>{
    await authorize(req,reply);
    return {memories:await service.anchors(params(req.params).agentId)};
  });
  app.get(base+'/memories/:id/append-history',async(req,reply)=>{
    await authorize(req,reply);const p=params(req.params),q=req.query as {before?:string;limit?:string};
    return service.appendHistory(p.agentId,p.id,q.before,Number(q.limit??20));
  });
  app.get(base+'/memories/:id/history',async(req,reply)=>{
    await authorize(req,reply);const p=params(req.params),q=req.query as {before?:string;limit?:string};
    return service.history(p.agentId,p.id,q.before,Number(q.limit??20));
  });
  app.get(base+'/memories/:id/history/:historyId',async(req,reply)=>{
    await authorize(req,reply);const p=req.params as {agentId:string;id:string;historyId:string};
    return {history:await service.historyDetail(p.agentId,p.id,p.historyId)};
  });
  app.post(base+'/memories/:id/restore',async(req,reply)=>{
    const session=await authorize(req,reply),p=params(req.params);
    return {memory:await service.mutate(p.agentId,'restore',{...(req.body as object),id:p.id},'user:'+session.userId)};
  });
  app.get(base+'/memory-proposals',async(req,reply)=>{
    await authorize(req,reply);return {proposals:await service.proposals(params(req.params).agentId)};
  });
  app.post(base+'/memory-proposals/:id/reject',async(req,reply)=>{
    const session=await authorize(req,reply),p=params(req.params);
    return service.rejectProposal(p.agentId,p.id,session.userId);
  });
  app.post(base+'/memory-proposals/:id/confirm',async(req,reply)=>{
    const session=await authorize(req,reply),p=params(req.params);
    return {memory:await service.confirmProposal(p.agentId,p.id,session.userId)};
  });
  app.get(base + "/memories/:id", async (req,reply) => {
    await authorize(req,reply);
    const p = params(req.params);
    await service.settings(p.agentId);
    return { memory: await service.get(p.agentId, p.id) };
  });
  app.post(base + "/memories/:action", async (req,reply) => {
    await authorize(req,reply);
    const p = req.params as { agentId: string; action: string };
    return { memory: await service.mutate(p.agentId, p.action, req.body,"user:"+requireSession(req).userId) };
  });
  app.post(base + "/social/:action", async (req,reply) => {
    await authorize(req,reply);
    const p = req.params as { agentId: string; action: string };
    return { result: await service.social(p.agentId, p.action, req.body,"user:"+requireSession(req).userId) };
  });
}
