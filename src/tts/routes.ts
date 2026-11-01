import type {FastifyInstance} from 'fastify';
import {sql} from 'drizzle-orm';
import {requireSession} from '../routes/session-guard.js';
import type {VoiceService} from './service.js';
import {AppError} from '../errors/AppError.js';
export function registerVoiceRoutes(app:FastifyInstance,s:VoiceService){
 const auth=async(req:Parameters<typeof requireSession>[0],reply:{header:(k:string,v:string)=>unknown})=>{const user=requireSession(req).userId;await s.authorize(user);reply.header('cache-control','private, no-store');return user;};
 app.get('/api/v1/agents/:id/voice',async(req,reply)=>{await auth(req,reply);return s.settings((req.params as {id:string}).id);});
 app.put('/api/v1/agents/:id/voice',{schema:{body:{type:'object',required:['version','voice_id'],additionalProperties:false,properties:{version:{type:'integer',minimum:0},voice_id:{type:'string',maxLength:160},connection_id:{anyOf:[{type:'null'},{type:'string',maxLength:100}]}}}}},async(req,reply)=>{await auth(req,reply);return s.save((req.params as {id:string}).id,req.body as Parameters<typeof s.save>[1]);});
 app.get('/api/v1/messages/:id/voice',async(req,reply)=>{await auth(req,reply);const id=(req.params as {id:string}).id;return{segments:(await s.views([id])).get(id)??[]};});
 app.get('/api/v1/voice-media/:id',async(req,reply)=>{
  await auth(req,reply);const bytes=await s.media((req.params as {id:string}).id);
  reply.header('content-type','audio/mpeg').header('accept-ranges','bytes').header('x-content-type-options','nosniff');
  const range=req.headers.range;if(!range)return reply.header('content-length',String(bytes.length)).send(bytes);
  const match=/^bytes=(\d*)-(\d*)$/.exec(range);if(!match||!match[1]&&!match[2])return reply.code(416).header('content-range','bytes */'+bytes.length).send();
  const start=match[1]?Number(match[1]):Math.max(0,bytes.length-Number(match[2])),end=match[1]?match[2]?Math.min(bytes.length-1,Number(match[2])):bytes.length-1:bytes.length-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=bytes.length)return reply.code(416).header('content-range','bytes */'+bytes.length).send();
  return reply.code(206).header('content-range',`bytes ${start}-${end}/${bytes.length}`).header('content-length',String(end-start+1)).send(bytes.subarray(start,end+1));
 });
 app.get('/api/v1/function-models/stt',async(req,reply)=>{const owner=await auth(req,reply);return(await s.db.execute(sql`SELECT selection,version FROM voice_preferences_v1 WHERE owner_id=${owner}`)).rows[0]??{selection:null,version:0};});
 app.put('/api/v1/function-models/stt',{schema:{body:{type:'object',required:['version','selection'],additionalProperties:false,properties:{version:{type:'integer',minimum:0},selection:{anyOf:[{type:'null'},{type:'object',required:['connection_id','model'],additionalProperties:false,properties:{connection_id:{type:'string',maxLength:100},model:{type:'string',maxLength:200}}}]}}}}},async(req,reply)=>{
  const owner=await auth(req,reply),body=req.body as {version:number;selection:{connection_id:string;model:string}|null};
  if(body.selection&&!await s.connections.findById(body.selection.connection_id))throw new AppError('validation_error',{message:'连接不存在'});
  return s.db.transaction(async db=>{await db.execute(sql`SELECT id FROM user_account WHERE id=${owner} FOR UPDATE`);const previous=(await db.execute(sql`SELECT version FROM voice_preferences_v1 WHERE owner_id=${owner}`)).rows[0];if(Number(previous?.version??0)!==body.version)throw new AppError('conflict',{message:'配置已更新'});return(await db.execute(sql`INSERT INTO voice_preferences_v1(owner_id,selection,version) VALUES(${owner},${body.selection?JSON.stringify(body.selection):null}::jsonb,1) ON CONFLICT(owner_id) DO UPDATE SET selection=excluded.selection,version=voice_preferences_v1.version+1 RETURNING selection,version`)).rows[0];});
 });
}
