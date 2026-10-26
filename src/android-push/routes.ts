import type {FastifyInstance} from 'fastify';
import {requireSession} from '../routes/session-guard.js';
import {extractBearerToken} from '../auth/authenticator.js';
import {AppError} from '../errors/AppError.js';
import type {AndroidPushService} from './service.js';
export function registerAndroidPushRoutes(app:FastifyInstance,s:AndroidPushService){
 const base='/api/v1/android-push';
 app.addHook('onSend',async(req,reply,payload)=>{if(req.url.startsWith(base)){reply.header('Cache-Control','private, no-store');reply.header('Vary','Cookie');}return payload;});
 app.get(base+'/unread',async req=>({conversations:await s.unread(requireSession(req))}));
 app.put(base+'/read/:id',async req=>s.markRead(requireSession(req),(req.params as {id:string}).id,(req.body as {seq?:unknown})?.seq));
 app.get(base+'/status',async req=>{const session=requireSession(req);return{enabled:s.enabled,server_configured:s.sender.available,devices:s.enabled?await s.device(session):[]};});
 app.put(base+'/devices',async req=>s.register(requireSession(req),req.body));
 app.delete(base+'/devices/:id',async req=>s.unregister(requireSession(req),(req.params as {id:string}).id));
 // Narrow native registration credential; cannot read chats, event content, or change settings.
 app.post(base+'/refresh',async req=>{
  const body=req.body as {device_id?:string;token?:string},secret=extractBearerToken(req.headers.authorization);
  if(!secret||typeof body?.device_id!=='string'||typeof body.token!=='string')throw new AppError('session_invalid',{message:'Push renewal rejected'});
  return s.refresh(body.device_id,secret,body.token);
 });
 app.post(base+'/devices/:id/test',async req=>s.test(requireSession(req),(req.params as {id:string}).id));
 app.get(base+'/events/:id',async req=>({event:await s.event(requireSession(req),(req.params as {id:string}).id)}));
 app.post(base+'/events/:id/receipt',async req=>{const session=requireSession(req),body=req.body as {device_id?:string;state?:string};return s.receipt(session,(req.params as {id:string}).id,body?.device_id??'',body?.state??'');});
}
export class AndroidPushLoop {
 private timer?:ReturnType<typeof setInterval>;private work?:Promise<void>;
 constructor(private readonly service:AndroidPushService){}
 start(){if(this.timer||!this.service.enabled||!this.service.sender.available)return;this.timer=setInterval(()=>{if(!this.work)this.work=this.service.tick().catch(()=>undefined).finally(()=>{this.work=undefined;});},2000);this.timer.unref();}
 async close(){if(this.timer)clearInterval(this.timer);await this.work;}
}
