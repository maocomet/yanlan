import {createHash,randomBytes} from 'node:crypto';
import {sql} from 'drizzle-orm';
import {ManagedMemoryService} from '../managed-memory/service.js';
import type {Database,DbClient} from '../db/db.js';
import type {SecretStore} from '../secret/SecretStore.js';
import type {DeviceSessionRow} from '../repository/index.js';
import {ulid} from '../types/ulid.js';
import {AppError} from '../errors/AppError.js';
import {PushSendError,type PushSender} from './fcm.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const bad=()=>new AppError('validation_error',{message:'Invalid Android push configuration',userMessage:'通知配置不完整或无效'});
interface Device extends Record<string,unknown> {id:string;owner_id:string;session_id:string|null;token_ciphertext:string;version:number;enabled:boolean;privacy:'hidden'|'name'|'preview'}
export class AndroidPushService {
 constructor(readonly db:Database,readonly secrets:SecretStore,readonly sender:PushSender,readonly enabled:boolean){}
 /** Current product is single-owner; use the same primary-account boundary as private memory routes. */
 async markRead(session:DeviceSessionRow,conversation:string,seq:unknown){
  await new ManagedMemoryService(this.db).authorizeUser(session.userId);
  if(!Number.isSafeInteger(seq)||Number(seq)<0)throw bad();
  const found=(await this.db.execute(sql`SELECT c.id FROM conversation c WHERE c.id=${conversation} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL AND (${seq}=0 OR EXISTS(SELECT 1 FROM message m WHERE m.conversation_id=c.id AND m.conversation_seq=${seq} AND NOT m.hidden AND m.deleted_at IS NULL AND m.status='complete'))`)).rows[0];
  if(!found)throw new AppError('not_found',{message:'Visible message not found'});
  const row=(await this.db.execute(sql`INSERT INTO conversation_read_v1(owner_id,conversation_id,read_seq) VALUES(${session.userId},${conversation},${seq}) ON CONFLICT(owner_id,conversation_id) DO UPDATE SET read_seq=greatest(conversation_read_v1.read_seq,excluded.read_seq),updated_at=now() RETURNING read_seq`)).rows[0];return row;
 }
 async unread(session:DeviceSessionRow){
  await new ManagedMemoryService(this.db).authorizeUser(session.userId);
  return (await this.db.execute(sql`SELECT c.id AS conversation_id,c.agent_id,count(m.id)::int AS unread,max(m.conversation_seq)::int AS last_message_seq,max(m.created_at) AS latest_at FROM conversation c JOIN message m ON m.conversation_id=c.id LEFT JOIN conversation_read_v1 r ON r.owner_id=${session.userId} AND r.conversation_id=c.id WHERE c.deleted_at IS NULL AND c.internal_task_id IS NULL AND m.author_kind='ai' AND m.status='complete' AND NOT m.hidden AND m.deleted_at IS NULL AND m.conversation_seq>coalesce(r.read_seq,0) AND EXISTS(SELECT 1 FROM generation_message_link l JOIN generation g ON g.id=l.generation_id WHERE l.message_id=m.id AND l.direction='output' AND g.status='completed') GROUP BY c.id,c.agent_id ORDER BY latest_at DESC LIMIT 200`)).rows;
 }
 /** Run inside Generation completion transaction, after outputs and terminal status are durable. */
 async enqueueGeneration(db:DbClient,generationId:string){
  if(!this.enabled)return;
  const event=(await db.execute<{id:string;owner_id:string}>(sql`INSERT INTO android_notification_v1(id,owner_id,source,generation_id,agent_id,conversation_id,last_message_seq) SELECT ${ulid()},u.id,'generation',g.id,c.agent_id,c.id,(SELECT max(m.conversation_seq) FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='output' AND m.author_kind='ai' AND m.status='complete' AND NOT m.hidden AND m.deleted_at IS NULL) FROM generation g JOIN conversation c ON c.id=g.conversation_id CROSS JOIN user_account u WHERE g.id=${generationId} AND g.status='completed' AND u.id=(SELECT id FROM user_account ORDER BY created_at,id LIMIT 1) AND c.deleted_at IS NULL AND c.internal_task_id IS NULL AND NOT EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.status IN ('pending','running')) AND NOT (g.runtime_snapshot ? 'maintenance_task_id') AND NOT (g.runtime_snapshot ? 'wakeup') AND EXISTS(SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='output' AND m.author_kind='ai' AND m.status='complete' AND NOT m.hidden AND m.deleted_at IS NULL) ON CONFLICT(generation_id) WHERE generation_id IS NOT NULL DO NOTHING RETURNING id,owner_id`)).rows[0];
  if(event)await this.targets(db,event.id,event.owner_id);
 }
 async register(session:DeviceSessionRow,raw:unknown){
  if(!this.enabled)throw new AppError('invalid_state',{message:'Push disabled',userMessage:'后端尚未启用 Android 推送'});
  const r=raw as {installation_id?:string;token?:string;app_id?:string;enabled?:boolean;privacy?:string};
  if(!r||typeof r.installation_id!=='string'||!/^[a-zA-Z0-9_-]{16,100}$/.test(r.installation_id)||typeof r.token!=='string'||r.token.length<16||r.token.length>4096||!/^[\x21-\x7e]+$/.test(r.token)||!['im.maomao.yanlan','im.maomao.yanlan.preview','im.maomao.yanlan.debug'].includes(r.app_id??'')||!['hidden','name','preview'].includes(r.privacy??'')||typeof r.enabled!=='boolean')throw bad();
  const installation=hash(r.app_id+':'+r.installation_id),token=hash(r.token),cipher=await this.secrets.encrypt(r.token),refresh=randomBytes(32).toString('base64url');
  const id=await this.db.transaction(async tx=>{
   await tx.execute(sql`SELECT id FROM user_account WHERE id=${session.userId} FOR UPDATE`);
   const old=(await tx.execute<Device>(sql`SELECT * FROM android_push_device_v1 WHERE installation_hash=${installation} FOR UPDATE`)).rows[0];
   if(old&&old.owner_id!==session.userId)throw new AppError('invalid_state',{message:'Installation belongs to another account'});
   const collision=(await tx.execute(sql`SELECT id FROM android_push_device_v1 WHERE token_hash=${token} AND id IS DISTINCT FROM ${old?.id??null}`)).rows[0];if(collision)throw bad();
   if(!old&&Number((await tx.execute(sql`SELECT count(*)::int n FROM android_push_device_v1 WHERE owner_id=${session.userId}`)).rows[0]?.n)>=32)throw bad();
   const key=old?.id??ulid();
   if(old)await tx.execute(sql`UPDATE android_push_device_v1 SET session_id=${session.id},token_hash=${token},token_ciphertext=${cipher},refresh_hash=${hash(refresh)},version=version+1,enabled=${r.enabled},privacy=${r.privacy},invalidated_at=NULL,updated_at=now() WHERE id=${key}`);
   else await tx.execute(sql`INSERT INTO android_push_device_v1(id,owner_id,session_id,installation_hash,app_id,token_hash,token_ciphertext,refresh_hash,enabled,privacy) VALUES(${key},${session.userId},${session.id},${installation},${r.app_id},${token},${cipher},${hash(refresh)},${r.enabled},${r.privacy})`);
   return key;
  });
  return {device:await this.device(session,id),refresh_secret:refresh};
 }
 async refresh(id:string,secret:string,token:string){
  if(!this.enabled||typeof token!=='string'||token.length<16||token.length>4096||!/^[\x21-\x7e]+$/.test(token)||secret.length<32||secret.length>100)throw new AppError('session_invalid',{message:'Push renewal rejected'});
  const cipher=await this.secrets.encrypt(token);
  const rows=await this.db.execute(sql`UPDATE android_push_device_v1 d SET token_hash=${hash(token)},token_ciphertext=${cipher},version=version+1,updated_at=now() FROM device_session s WHERE d.id=${id} AND d.refresh_hash=${hash(secret)} AND d.enabled AND d.invalidated_at IS NULL AND s.id=d.session_id AND s.user_id=d.owner_id AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT EXISTS(SELECT 1 FROM android_push_device_v1 other WHERE other.id<>d.id AND other.token_hash=${hash(token)}) RETURNING d.id`);
  if(!rows.rows.length)throw new AppError('session_invalid',{message:'Push renewal rejected'});
  return {registered:true};
 }
 async device(session:DeviceSessionRow,id?:string){
  const rows=await this.db.execute(sql`SELECT id,app_id,enabled,privacy,version,updated_at,invalidated_at FROM android_push_device_v1 WHERE owner_id=${session.userId} AND session_id=${session.id} AND ${id?sql`id=${id}`:sql`true`} ORDER BY updated_at DESC LIMIT 32`);return id?rows.rows[0]??null:rows.rows;
 }
 async unregister(session:DeviceSessionRow,id:string){
  await this.db.execute(sql`UPDATE android_push_device_v1 SET enabled=false,refresh_hash='',version=version+1,updated_at=now() WHERE id=${id} AND owner_id=${session.userId} AND session_id=${session.id}`);return {registered:false};
 }
 /** Called in the exact transaction that commits wakeup.status=sent. No success event exists before that. */
 async enqueueWake(db:DbClient,runId:string){
  if(!this.enabled)return;
  const event=(await db.execute<{id:string;owner_id:string}>(sql`INSERT INTO android_notification_v1(id,owner_id,source,wakeup_run_id,generation_id,agent_id,conversation_id) SELECT ${ulid()},r.owner_id,'wakeup',r.id,g.id,r.agent_id,r.conversation_id FROM wakeup_run_v1 r JOIN generation g ON g.id=r.generation_id WHERE r.id=${runId} AND r.status='sent' AND r.decision='send' AND NOT r.cancel_requested AND g.status='completed' AND NOT EXISTS(SELECT 1 FROM tool_call t WHERE t.generation_id=g.id AND t.status<>'completed') AND EXISTS(SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='output' AND m.author_kind='ai' AND NOT m.hidden AND m.deleted_at IS NULL) ON CONFLICT(wakeup_run_id) DO UPDATE SET wakeup_run_id=excluded.wakeup_run_id RETURNING id,owner_id`)).rows[0];
  if(event){await db.execute(sql`UPDATE android_notification_v1 e SET last_message_seq=(SELECT max(m.conversation_seq) FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=e.generation_id AND l.direction='output' AND NOT m.hidden AND m.deleted_at IS NULL) WHERE e.id=${event.id}`);await this.targets(db,event.id,event.owner_id);}
 }
 private async targets(db:DbClient,id:string,owner:string,deviceId?:string){
  await db.execute(sql`INSERT INTO android_push_outbox_v1(id,event_id,device_id,available_at) SELECT ${id}||':'||d.id,${id},d.id,now()+interval '2 seconds' FROM android_push_device_v1 d JOIN device_session s ON s.id=d.session_id WHERE d.owner_id=${owner} AND s.user_id=d.owner_id AND d.enabled AND d.invalidated_at IS NULL AND s.revoked_at IS NULL AND s.expires_at>now() AND ${deviceId?sql`d.id=${deviceId}`:sql`true`} ON CONFLICT(event_id,device_id) DO NOTHING`);
 }
 async test(session:DeviceSessionRow,deviceId:string){
  if(!this.enabled)throw new AppError('invalid_state',{message:'Push disabled'});
  const d=await this.device(session,deviceId);if(!d||Array.isArray(d)||!d.enabled)throw new AppError('not_found',{message:'Push device not found'});
  const id=ulid();await this.db.transaction(async tx=>{await tx.execute(sql`SELECT id FROM android_push_device_v1 WHERE id=${deviceId} FOR UPDATE`);if((await tx.execute(sql`SELECT 1 FROM android_notification_v1 e JOIN android_push_outbox_v1 o ON o.event_id=e.id WHERE o.device_id=${deviceId} AND e.source='test' AND e.created_at>now()-interval '1 minute' LIMIT 1`)).rows.length)throw new AppError('invalid_state',{message:'Test notification cooldown',userMessage:'请稍等一分钟再测试通知'});await tx.execute(sql`INSERT INTO android_notification_v1(id,owner_id,source) VALUES(${id},${session.userId},'test')`);await this.targets(tx,id,session.userId,deviceId);});return {event_id:id,model_called:false};
 }
 async event(session:DeviceSessionRow,id:string){
  const row=(await this.db.execute(sql`SELECT e.id,e.source,e.agent_id,e.conversation_id,e.generation_id,e.created_at,e.wakeup_run_id,e.last_message_seq,coalesce((SELECT r.read_seq>=e.last_message_seq FROM conversation_read_v1 r WHERE r.owner_id=e.owner_id AND r.conversation_id=e.conversation_id),false) AS already_read FROM android_notification_v1 e WHERE e.id=${id} AND e.owner_id=${session.userId} AND EXISTS(SELECT 1 FROM android_push_outbox_v1 o JOIN android_push_device_v1 d ON d.id=o.device_id WHERE o.event_id=e.id AND d.session_id=${session.id} AND d.owner_id=e.owner_id)`)).rows[0];
  if(!row)throw new AppError('not_found',{message:'Notification not found'});return row;
 }
 async receipt(session:DeviceSessionRow,id:string,deviceId:string,state:string){
  if(!['received','displayed','opened'].includes(state))throw bad();
  const column=sql.raw(state+'_at');await this.db.execute(sql`UPDATE android_push_outbox_v1 o SET ${column}=coalesce(${column},now()),updated_at=now() FROM android_push_device_v1 d WHERE o.event_id=${id} AND o.device_id=${deviceId} AND d.id=o.device_id AND d.session_id=${session.id} AND d.owner_id=${session.userId}`);return {recorded:true};
 }
 async statuses(userId:string,runId:string){if(!this.enabled)return [];return (await this.db.execute(sql`SELECT o.status,o.attempts,o.error_code,o.accepted_at,o.received_at,o.displayed_at,o.opened_at FROM android_push_outbox_v1 o JOIN android_notification_v1 e ON e.id=o.event_id WHERE e.owner_id=${userId} AND e.wakeup_run_id=${runId} ORDER BY o.created_at LIMIT 32`)).rows;}
 async tick(now=new Date()){
  if(!this.enabled||!this.sender.available)return;
  const row=await this.db.transaction(async tx=>{
   await tx.execute(sql`UPDATE android_push_outbox_v1 o SET status='expired',lease_until=NULL,updated_at=now() FROM android_notification_v1 e WHERE e.id=o.event_id AND e.expires_at<=${now} AND o.status IN ('pending','leased')`);
   await tx.execute(sql`UPDATE android_push_outbox_v1 SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,error_code='delivery_outcome_unknown',lease_until=NULL WHERE status='leased' AND lease_until<${now}`);
   const r=(await tx.execute<{id:string;event_id:string;device_id:string}>(sql`SELECT id,event_id,device_id FROM android_push_outbox_v1 WHERE status='pending' AND available_at<=${now} ORDER BY available_at,id FOR UPDATE SKIP LOCKED LIMIT 1`)).rows[0];if(!r)return null;
   const lease=ulid();await tx.execute(sql`UPDATE android_push_outbox_v1 SET status='leased',lease_token=${lease},lease_until=${new Date(now.getTime()+90000)},attempts=attempts+1,updated_at=now() WHERE id=${r.id}`);return {...r,lease};
  });if(!row)return;
  const live=(await this.db.execute<Device & {event_id:string;source:string;agent_id:string;generation_id:string;conversation_id:string|null;last_message_seq:number|null}>(sql`SELECT d.*,e.id AS event_id,e.source,e.agent_id,e.generation_id,e.conversation_id,e.last_message_seq FROM android_push_device_v1 d JOIN device_session s ON s.id=d.session_id JOIN android_notification_v1 e ON e.id=${row.event_id} WHERE d.id=${row.device_id} AND d.enabled AND d.invalidated_at IS NULL AND s.user_id=d.owner_id AND e.owner_id=d.owner_id AND s.revoked_at IS NULL AND s.expires_at>now() AND e.expires_at>now() AND NOT EXISTS(SELECT 1 FROM conversation_read_v1 r WHERE r.owner_id=e.owner_id AND r.conversation_id=e.conversation_id AND r.read_seq>=e.last_message_seq) AND (e.source='test' OR EXISTS(SELECT 1 FROM generation g JOIN conversation c ON c.id=g.conversation_id WHERE g.id=e.generation_id AND g.status='completed' AND c.deleted_at IS NULL AND EXISTS(SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='output' AND m.author_kind='ai' AND m.status='complete' AND NOT m.hidden AND m.deleted_at IS NULL) AND (e.source='generation' OR EXISTS(SELECT 1 FROM wakeup_run_v1 r WHERE r.id=e.wakeup_run_id AND r.status='sent'))))`)).rows[0];
  let status='cancelled',error:string|null='device_or_message_unavailable',messageId:string|null=null;
  if(live)try{
   let title='檐岚',body=live.source==='test'?'这是一条测试通知':'有一条新的伙伴消息';
   if(live.privacy!=='hidden'&&live.source!=='test'){
    const actor=(await this.db.execute(sql`SELECT name FROM ai_actor WHERE id=${live.agent_id}`)).rows[0];if(actor)title=String(actor.name).slice(0,80);
    if(live.privacy==='preview'){const m=(await this.db.execute(sql`SELECT m.content FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=${live.generation_id} AND l.direction='output' AND NOT m.hidden AND m.deleted_at IS NULL ORDER BY m.conversation_seq DESC LIMIT 1`)).rows[0];if(m)body=String(m.content).replace(/[\r\n\t]+/g,' ').slice(0,100);}
   }
   const token=await this.secrets.decrypt(live.token_ciphertext);
   let timer:ReturnType<typeof setTimeout>|undefined;
   try {messageId=await Promise.race([this.sender.send({token,eventId:row.event_id,deviceId:live.id,title,body,...(live.conversation_id?{conversationId:live.conversation_id,...(live.last_message_seq?{lastMessageSeq:live.last_message_seq}:{})}:{})}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new PushSendError('fcm_timeout')),20000);})]);}finally{if(timer)clearTimeout(timer);}
   status='accepted';error=null;
  }catch(e){
   const failure=e instanceof PushSendError?e:new PushSendError('push_internal_error',true);error=failure.code;
   const attempts=Number((await this.db.execute(sql`SELECT attempts FROM android_push_outbox_v1 WHERE id=${row.id}`)).rows[0]?.attempts);
   status=failure.permanent||attempts>=5?'failed':'pending';
   if(failure.invalidToken){const invalidated=await this.db.execute(sql`UPDATE android_push_device_v1 SET enabled=false,invalidated_at=now(),version=version+1 WHERE id=${live.id} AND version=${live.version} RETURNING id`);if(!invalidated.rows.length&&attempts<5){status='pending';error='token_rotated_during_delivery';}}
  }
  await this.db.execute(sql`UPDATE android_push_outbox_v1 SET status=${status},error_code=${error},fcm_message_id=${messageId},accepted_at=CASE WHEN ${status}='accepted' THEN now() ELSE accepted_at END,available_at=now()+least(1800,power(2,attempts)*15)*interval '1 second',lease_until=NULL,updated_at=now() WHERE id=${row.id} AND status='leased' AND lease_token=${row.lease}`);
 }
}
