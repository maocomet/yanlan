import type{FastifyInstance}from'fastify';
import{requireSession}from'../routes/session-guard.js';
import{MemoryCheckService}from'./service.js';
export function registerMemoryCheckRoutes(app:FastifyInstance,s:MemoryCheckService){
 const base='/api/v1/agents/:agentId';
 async function auth(req:Parameters<typeof requireSession>[0]&{params:unknown},reply:{header:(k:string,v:string)=>unknown}){const u=requireSession(req),p=req.params as{agentId:string;id?:string};await s.authorize(u.userId,p.agentId);reply.header('cache-control','private, no-store');reply.header('vary','Cookie');return{...p,user:u.userId};}
 app.get(base+'/memory-checks',async(req,reply)=>{const p=await auth(req,reply);return s.view(p.agentId);});
 app.put(base+'/memory-checks',async(req,reply)=>{const p=await auth(req,reply);return s.save(p.agentId,req.body);});
 app.get(base+'/memory-todos',async(req,reply)=>{const p=await auth(req,reply);return s.list(p.agentId,req.query as Record<string,unknown>,'active_today');});
 app.get(base+'/memory-todos/today',async(req,reply)=>{const p=await auth(req,reply);return s.list(p.agentId,{limit:20},true);});
 app.get(base+'/memory-todos/:id',async(req,reply)=>{const p=await auth(req,reply);return s.get(p.agentId,p.id!,'active_today');});
 app.post(base+'/memory-todos/:id/resolve',async(req,reply)=>{const p=await auth(req,reply);return s.resolve(p.agentId,{...(req.body as object),id:p.id},'user:'+p.user,'active_today');});
}
