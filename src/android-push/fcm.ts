import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
export interface PushEnvelope { token:string; eventId:string; deviceId:string; title:string; body:string; conversationId?:string;lastMessageSeq?:number }
export interface PushSender { readonly available:boolean; send(input:PushEnvelope):Promise<string> }
export class PushSendError extends Error { constructor(readonly code:string,readonly permanent=false,readonly invalidToken=false){super('Notification send failed');} }
/** Official Admin SDK / HTTPv1 only. No credential in frontend or per-message logs. */
export class FirebasePushSender implements PushSender {
 readonly available:boolean;
 constructor(private projectId:string|undefined, enabled:boolean){this.available=enabled&&!!projectId;}
 async send(p:PushEnvelope):Promise<string>{
  if(!this.available)throw new PushSendError('not_configured',true);
  try {
   // Credential discovery/initialization can fail before send; keep its private details
   // inside the same sanitization boundary as HTTP-v1 failures.
   const app=getApps().find(a=>a.name==='yanlan-notifications')??initializeApp({credential:applicationDefault(),projectId:this.projectId},'yanlan-notifications');
   // Data-only allows foreground suppression, logout checks and durable event deduplication.
   // Android may delay delivery; PostgreSQL remains authoritative. No chat/control URLs in payload.
   return await getMessaging(app).send({token:p.token,data:{event_id:p.eventId,device_id:p.deviceId,kind:'yanlan_message',title:p.title,body:p.body,...(p.conversationId?{conversation_id:p.conversationId}:{}),...(p.lastMessageSeq?{last_message_seq:String(p.lastMessageSeq)}:{})},android:{priority:'high',ttl:3600000,collapseKey:p.eventId}});
  }catch(e){
   const code=(e as {code?:unknown}).code;
   if(code==='app/invalid-credential'||code==='app/invalid-app-options')throw new PushSendError('fcm_credentials_unavailable',true);
   if(code==='messaging/registration-token-not-registered'||code==='messaging/invalid-registration-token')throw new PushSendError('token_unregistered',true,true);
   if(code==='messaging/mismatched-credential'||code==='messaging/authentication-error'||code==='messaging/invalid-argument')throw new PushSendError('fcm_configuration_or_payload',true);
   throw new PushSendError('fcm_unavailable');
  }
 }
}
