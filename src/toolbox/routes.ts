import type {FastifyInstance} from 'fastify';
import {requireSession} from '../routes/session-guard.js';
import type {ToolboxService,SearchSelection} from './service.js';
export function registerToolboxRoutes(app:FastifyInstance,service:ToolboxService,changed:()=>void){
 app.put('/api/v1/agents/:agentId/toolbox',async(req,reply)=>{const user=requireSession(req).userId;const settings=await service.setModes(user,(req.params as {agentId:string}).agentId,(req.body as {tools:Record<string,boolean>})?.tools);changed();reply.header('cache-control','private, no-store');return {settings};});
 app.get('/api/v1/function-models',async(req,reply)=>{reply.header('cache-control','private, no-store');return service.view(requireSession(req).userId);});
 app.put('/api/v1/function-models',{schema:{body:{type:'object',required:['selection','version'],additionalProperties:false,properties:{version:{type:'integer',minimum:0},selection:{anyOf:[{type:'null'},{type:'object',required:['connection_id','model'],additionalProperties:false,properties:{connection_id:{type:'string',minLength:1,maxLength:100},model:{type:'string',minLength:1,maxLength:200}}}]}}}}},async(req,reply)=>{const body=req.body as {selection:SearchSelection|null;version:number};const result=await service.save(requireSession(req).userId,body.selection,body.version);changed();reply.header('cache-control','private, no-store');return result;});
}
