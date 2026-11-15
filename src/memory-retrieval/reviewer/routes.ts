import type {FastifyInstance} from 'fastify';
import {requireSession} from '../../routes/session-guard.js';
import type {RecallReviewerService} from './service.js';
export function registerReviewerRoutes(app:FastifyInstance,s:RecallReviewerService){
 const path='/api/v1/agents/:agentId/memory-recall-reviewer';
 async function auth(req:Parameters<typeof requireSession>[0],reply:{header:(k:string,v:string)=>unknown},agent:string){await s.retrieval.authorize(requireSession(req).userId,agent);reply.header('cache-control','private, no-store');reply.header('vary','Cookie');}
 app.get(path,async(req,reply)=>{const agent=(req.params as{agentId:string}).agentId;await auth(req,reply,agent);return s.view(agent,String((req.query as {before?:string})?.before??''));});
 app.put(path,async(req,reply)=>{const agent=(req.params as{agentId:string}).agentId;await auth(req,reply,agent);return s.save(agent,req.body as Parameters<typeof s.save>[1]);});
}
