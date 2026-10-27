import type{FastifyInstance}from'fastify';
/** Explicit, reviewed GET allowlist. POST login/refresh and GET OAuth callbacks are deliberately disabled. */
export function applyReadOnlyGuard(app:FastifyInstance):void{
 app.addHook('onRequest',async(req,reply)=>{
  const path=req.url.split('?')[0]??'';
  const allowed=/^\/api\/v1\/agents\/[^/]+\/(?:wakeups(?:\/[^/]+\/runs)?|wakeup-runs\/[^/]+)$/.test(path)||/^\/api\/v1\/agents\/[^/]+\/(?:rotation(?:\/runs(?:\/[^/]+)?)?|memory-review(?:\/[^/]+)?)$/.test(path)||/^\/api\/v1\/(?:skills(?:\/[^/]+(?:\/resource)?)?|agents\/[^/]+\/skills)$/.test(path)||/^\/(?:healthz|readyz|meta)$/.test(path)||
   /^\/api\/v1\/(?:auth\/(?:status|session|devices)|me(?:\/(?:avatar|preferences))?|preferences|user-preferences|agents(?:\/[^/]+(?:\/(?:profile|runtime|settings|avatar|memories(?:\/[^/]+(?:\/(?:history(?:\/[^/]+)?|append-history))?)?|memory-proposals))?)?|conversations(?:\/[^/]+(?:\/(?:messages|last-turn|generation-state|generations(?:\/[^/]+\/memory-snapshot)?))?)?|generations\/[^/]+|messages\/[^/]+\/revisions|attachments(?:\/(?:storage|limits|[^/]+(?:\/(?:content|thumbnail))?))?|avatar-assets(?:\/[^/]+\/content)?)$/.test(path);
  if(!['GET','HEAD'].includes(req.method)||!allowed){
   return reply.code(503).header('cache-control','no-store').header('retry-after','60').send({error:{code:'read_only_mode',user_message:'当前处于安全只读降级：聊天和记忆已保留，暂不能发送、修改、上传或执行工具。'}});
  }
  reply.header('x-yanlan-mode','read-only');
 });
}
