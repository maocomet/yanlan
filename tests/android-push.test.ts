import {beforeEach,describe,expect,it,vi} from 'vitest';
const sdk=vi.hoisted(()=>({send:vi.fn(),initialize:vi.fn(()=>({name:'yanlan-notifications'}))}));
vi.mock('firebase-admin/app',()=>({initializeApp:sdk.initialize,applicationDefault:()=>({}),getApps:()=>[]}));
vi.mock('firebase-admin/messaging',()=>({getMessaging:()=>({send:sdk.send})}));
import {FirebasePushSender} from '../src/android-push/fcm.js';
const envelope={token:'fictional-token-0000000',eventId:'01K00000000000000000000001',deviceId:'01K00000000000000000000002',title:'檐岚',body:'有一条新的伙伴消息',conversationId:'01K00000000000000000000003'};
describe('official FCM adapter without credentials or live network',()=>{
 beforeEach(()=>vi.clearAllMocks());
 it('credential discovery failures are sanitized before entering notification retry handling',async()=>{
  sdk.initialize.mockImplementationOnce(()=>{throw Object.assign(new Error('private credential path and key detail'),{code:'app/invalid-credential'});});
  await expect(new FirebasePushSender('fiction',true).send(envelope)).rejects.toMatchObject({code:'fcm_credentials_unavailable',permanent:true,message:'Notification send failed'});
  expect(sdk.send).not.toHaveBeenCalled();
 });
 it('disabled or missing project never initializes credentials or sends',async()=>{for(const sender of [new FirebasePushSender('fiction',false),new FirebasePushSender(undefined,true)]){expect(sender.available).toBe(false);await expect(sender.send(envelope)).rejects.toMatchObject({code:'not_configured'});}expect(sdk.initialize).not.toHaveBeenCalled();expect(sdk.send).not.toHaveBeenCalled();});
 it('uses registration token HTTP-v1 data payload, bounded TTL and no remote navigation URL',async()=>{sdk.send.mockResolvedValue('fiction-fcm-response');await expect(new FirebasePushSender('fiction',true).send(envelope)).resolves.toBe('fiction-fcm-response');const payload=sdk.send.mock.calls[0][0];expect(payload).toEqual({token:envelope.token,data:{event_id:envelope.eventId,device_id:envelope.deviceId,kind:'yanlan_message',title:'檐岚',body:envelope.body,conversation_id:envelope.conversationId},android:{priority:'high',ttl:3600000,collapseKey:envelope.eventId}});expect(payload.notification).toBeUndefined();});
 it.each([['messaging/registration-token-not-registered','token_unregistered',true,true],['messaging/authentication-error','fcm_configuration_or_payload',true,false],['messaging/server-unavailable','fcm_unavailable',false,false]])('maps %s to safe code only',async(code,mapped,permanent,invalidToken)=>{sdk.send.mockRejectedValue({code,message:'fiction private upstream detail'});await expect(new FirebasePushSender('fiction',true).send(envelope)).rejects.toMatchObject({code:mapped,permanent,invalidToken,message:'Notification send failed'});});
});

it('disabled notification status and wake completion never query additive tables on legacy deployments',async()=>{
 const {AndroidPushService}=await import('../src/android-push/service.js');
 const execute=vi.fn(()=>{throw Error('No notification schema in legacy fixture');});
 const db={execute} as unknown as import('../src/db/db.js').Database;
 const secrets={} as import('../src/secret/SecretStore.js').SecretStore;
 const service=new AndroidPushService(db,secrets,{available:true,send:sdk.send},false);
 expect(await service.statuses('fiction-user','fiction-run')).toEqual([]);await service.enqueueWake(db,'fiction-run');await service.enqueueGeneration(db,'fiction-generation');await service.tick();expect(execute).not.toHaveBeenCalled();
});
