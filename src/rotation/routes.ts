import type{FastifyInstance,FastifyRequest,FastifyReply}from'fastify';
import{sql}from'drizzle-orm';
import{requireSession}from'../routes/session-guard.js';
import{AppError}from'../errors/AppError.js';
import{MemoryReviewService}from'./review.js';
import type{RotationService}from'./service.js';
import type{RotationRunner}from'./runner.js';
export function sharedReadingResourceQuery(ids: string[]) {
 return sql`
  WITH requested AS MATERIALIZED (SELECT unnest(${sql.param(ids)}::text[]) AS id),
  candidates AS MATERIALIZED (
   SELECT id FROM requested
   UNION SELECT t.generation_id FROM requested JOIN tool_call t ON t.id = requested.id
   UNION SELECT l.generation_id FROM requested JOIN generation_message_link l ON l.message_id = requested.id
     WHERE l.direction = 'output'
  )
  SELECT shared.id FROM candidates
  CROSS JOIN LATERAL (
   SELECT g.id FROM generation g WHERE g.id = candidates.id
     AND CASE WHEN g.context_indexed THEN g.context_is_shared_reading
       ELSE g.runtime_snapshot #>> '{reading,sharedConversation}' = 'true' END
   LIMIT 1
  ) AS shared
  LIMIT 1
 `;
}

export function registerRotationRoutes(app:FastifyInstance,service:RotationService,getRunner:()=>RotationRunner|undefined){
 const review=new MemoryReviewService(service.db),base='/api/v1/agents/:agentId';
 async function auth(req:FastifyRequest,reply:FastifyReply){const user=requireSession(req).userId,agent=(req.params as {agentId:string}).agentId;await service.authorize(agent,user);reply.header('cache-control','private, no-store').header('pragma','no-cache').header('vary','Cookie');return{agent,user};}
 app.get(base+'/rotation',async(req,reply)=>{const{agent,user}=await auth(req,reply);return service.settings(agent,user);});
 app.put(base+'/rotation',async(req,reply)=>{const{agent,user}=await auth(req,reply);await service.save(agent,req.body);await getRunner()?.cancelCurrent();return service.settings(agent,user);});
 app.post(base+'/rotation/run',async(req,reply)=>{
  const{agent}=await auth(req,reply);
  const res=await service.enqueueManual(agent,req.body);
  if(res.ok&&!res.deduplicated)getRunner()?.kick();
  return res;
 });
 app.get(base+'/rotation/runs',async(req,reply)=>{const{agent}=await auth(req,reply);return service.runs(agent,(req.query as {before?:string}).before);});
 app.get(base+'/rotation/runs/:id',async(req,reply)=>{const{agent}=await auth(req,reply),t=await service.task((req.params as {id:string}).id);if(t.agent_id!==agent)throw new AppError('not_found',{message:'整理记录不存在'});return{task:service.dto(t)};});
 app.post(base+'/rotation/runs/:id/cancel',async(req,reply)=>{const{agent}=await auth(req,reply);await service.cancel(agent,(req.params as {id:string}).id);void getRunner()?.cancelCurrent().catch(()=>undefined);return{cancel_requested:true};});
 app.get(base+'/memory-review',async(req,reply)=>{const{agent}=await auth(req,reply),q=req.query as {before?:string;kind?:string;limit?:string};return review.list(agent,q.before,Number(q.limit??40),q.kind);});
 app.get(base+'/memory-review/:id',async(req,reply)=>{const{agent}=await auth(req,reply);return{proposal:review.view(await review.get(agent,(req.params as {id:string}).id))};});
 app.patch(base+'/memory-review/:id',async(req,reply)=>{const{agent,user}=await auth(req,reply);return{proposal:await review.edit(agent,(req.params as {id:string}).id,req.body,user)};});
 for(const decision of ['approve','reject'] as const)app.post(base+'/memory-review/:id/'+decision,async(req,reply)=>{const{agent,user}=await auth(req,reply);return review.decide(agent,(req.params as {id:string}).id,req.body,user,decision==='approve');});
 // Defense in depth: internal conversations and their persisted Generation/tool/attachment inputs are never public chat resources.
 app.addHook('preHandler',async(req)=>{
  const url=new URL(req.url,'http://localhost'),segments=url.pathname.split('/').filter(Boolean);
  if(!url.pathname.startsWith('/api/v1/'))return;
  if(['conversations','generations','messages','tool-calls'].some(s=>segments.includes(s))){
   const body=req.body&&typeof req.body==='object'?req.body as Record<string,unknown>:{};
   const ids=[...segments,...['forked_from_conversation_id','generation_id','message_id'].map(k=>body[k]),...(Array.isArray(body.message_ids)?body.message_ids:[]),...url.searchParams.values()].filter((v):v is string=>typeof v==='string'&&/^[0-9A-HJKMNP-TV-Z]{26}$/.test(v));
   const uniqueIds=[...new Set(ids)];
   if(uniqueIds.length){
    const values=sql.join(uniqueIds.map(id=>sql`${id}`),sql`,`);
    const hidden=await service.db.execute(sql`SELECT id FROM (SELECT c.id FROM conversation c WHERE c.id IN (${values}) AND c.internal_task_id IS NOT NULL UNION ALL SELECT c.id FROM message m JOIN conversation c ON c.id=m.conversation_id WHERE m.id IN (${values}) AND c.internal_task_id IS NOT NULL UNION ALL SELECT c.id FROM generation g JOIN conversation c ON c.id=g.conversation_id WHERE g.id IN (${values}) AND c.internal_task_id IS NOT NULL UNION ALL SELECT c.id FROM tool_call t JOIN generation g ON g.id=t.generation_id JOIN conversation c ON c.id=g.conversation_id WHERE t.id IN (${values}) AND c.internal_task_id IS NOT NULL) h LIMIT 1`);
    const shared=await service.db.execute(sharedReadingResourceQuery(uniqueIds));
    if(hidden.rows.length||shared.rows.length)throw new AppError('not_found',{message:'资源不存在'});
   }
  }
  if(req.method==='DELETE'){
   const match=/^\/api\/v1\/(agents|conversations)\/([0-9A-HJKMNP-TV-Z]{26})(?:\/permanent)?$/.exec(url.pathname);
   if(match){const isAgent=match[1]==='agents',id=match[2]!;
    const running=await service.db.execute(sql`SELECT id FROM rotation_task_v1 WHERE ${isAgent?sql`agent_id=${id}`:sql`conversation_id=${id}`} AND status='running' LIMIT 1`);if(running.rows.length)throw new AppError('invalid_state',{message:'整理进行中，请先取消或等待完成后再删除'});
    if(isAgent&&(await service.db.execute(sql`SELECT id FROM memory_review_v1 WHERE agent_id=${id} AND status='pending' LIMIT 1`)).rows.length)throw new AppError('invalid_state',{message:'湖泊里还有待审核提案，请先通过或拒绝，再删除伙伴'});
   }
  }
 });
}
