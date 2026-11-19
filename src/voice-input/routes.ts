import type {FastifyInstance} from 'fastify';
import {requireSession} from '../routes/session-guard.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import type {VoiceInputService} from './service.js';
export function registerVoiceInputRoutes(app:FastifyInstance,service:VoiceInputService){
 const auth=async(req:Parameters<typeof requireSession>[0],reply:{header:(k:string,v:string)=>unknown})=>{const owner=requireSession(req).userId;await new ManagedMemoryService(service.db).authorizeUser(owner);reply.header('cache-control','private, no-store');return owner;};
 app.get('/api/v1/voice-input/status',async(req,reply)=>({owner_id:await auth(req,reply),max_seconds:60,max_bytes:8*1024*1024}));
 app.get('/api/v1/attachments/:id/voice-input',async(req,reply)=>service.result(await auth(req,reply),(req.params as {id:string}).id));
 app.post('/api/v1/attachments/:id/voice-input',{schema:{body:{type:'object',required:['mode'],additionalProperties:false,properties:{mode:{enum:['voice','stt']}}}}},async(req,reply)=>service.process(await auth(req,reply),(req.params as {id:string}).id,(req.body as {mode:'voice'|'stt'}).mode));
}
