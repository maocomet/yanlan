import {sql} from 'drizzle-orm';
import type {Database} from '../db/db.js';
import type {ProviderConnectionSecretService} from '../secret/index.js';
import {AttachmentAssetRepository,AttachmentDerivativeRepository} from '../repository/index.js';
import type {AttachmentStorage} from '../attachment/storage.js';
import {AppError} from '../errors/AppError.js';
import {readFile} from 'node:fs/promises';
import {MAX_VOICE_BYTES,processVoice,VoiceInputError,earsFromEnvironment,sttFromEnvironment,type VoiceTransport,type VoiceInputResult} from './adapter.js';
import {probeRecordedAudio} from './probe.js';
export class VoiceInputService {
 constructor(readonly db:Database,readonly connections:ProviderConnectionSecretService,readonly storage:AttachmentStorage,readonly options:{transport?:VoiceTransport}={}){}
 async result(owner:string,id:string){
  const asset=await new AttachmentAssetRepository(this.db).findReadyByIdAndOwner(id,owner);if(!asset)throw new AppError('not_found',{message:'voice attachment not found'});
  const d=(await new AttachmentDerivativeRepository(this.db).listByAttachment(id)).find(d=>d.kind==='audio_transcript');
  const meta=(d?.metadata??{}) as Record<string,unknown>;
  const bound=(await this.db.execute(sql`SELECT m.id,m.conversation_id FROM message_attachment ma JOIN message m ON m.id=ma.message_id WHERE ma.attachment_id=${id} AND m.role='user' ORDER BY m.created_at LIMIT 1`)).rows[0];
  return{bound_message:bound?{id:String(bound.id),conversation_id:String(bound.conversation_id)}:null,status:d?.status??'pending',text:d?.status==='ready'?d.textContent:null,tone:meta.tone??null,tone_status:meta.tone_status??null,source:meta.source??null,retry_safe:meta.retry_safe===true,error_code:d?.status==='processing'&&Date.now()-d.updatedAt.getTime()>90000?'voice_outcome_unknown':d?.errorCode??null,attachment_id:id};
 }
 async process(owner:string,id:string,mode:'voice'|'stt'){
  // User + asset lock serializes claims against deletion/linking; durable claim precedes every paid request.
  const claimed=await this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM user_account WHERE id=${owner} FOR UPDATE`);
   const asset=await new AttachmentAssetRepository(db).lockById(id);
   if(!asset||asset.ownerUserId!==owner||asset.status!=='ready')throw new AppError('not_found',{message:'voice attachment not found'});
   const repo=new AttachmentDerivativeRepository(db),d=(await repo.listByAttachment(id)).find(d=>d.kind==='audio_transcript');
   if(d?.status==='ready')return null;
   if(d?.status==='processing'||d?.status==='failed'&&(d.metadata as Record<string,unknown>)?.retry_safe!==true)throw new AppError('invalid_state',{message:'voice outcome requires review',userMessage:d.status==='processing'?'录音正在处理，或上次结果尚待核对；不会重复转写':'转写失败，原音频仍保留；请重新录制或保留草稿'});
   if(Number(asset.sizeBytes)>MAX_VOICE_BYTES||!(asset.metadata as Record<string,unknown>)?.duration_seconds)throw new AppError('validation_error',{message:'voice audio not verified',userMessage:'录音格式或时长未验证，请重新录制（最长一分钟）'});
   const linked=(await db.execute(sql`SELECT 1 FROM message_attachment WHERE attachment_id=${id} LIMIT 1`)).rows.length;
   if(linked)throw new AppError('invalid_state',{message:'linked audio is immutable'});
   const busy=(await db.execute(sql`SELECT 1 FROM attachment_derivative d JOIN attachment_asset a ON a.id=d.attachment_id WHERE a.owner_user_id=${owner} AND d.kind='audio_transcript' AND d.status='processing' AND d.updated_at>now()-interval '2 minutes' LIMIT 1`)).rows.length;
   if(busy)throw new AppError('invalid_state',{message:'voice processing busy',userMessage:'上一段语音仍在转写，请稍后'});
   const patch={status:'processing' as const,metadata:{voice_input_v1:true,mode}};
   const row=d?await repo.update(d.id,patch):await repo.create({attachmentId:id,kind:'audio_transcript',...patch});return{asset,derivative:row!};
  });
  if(!claimed)return this.result(owner,id);
  try{
   const probe=await probeRecordedAudio(this.storage.resolvePath(claimed.asset.storageKey));if(!probe)throw new VoiceInputError('voice_invalid_audio');
   let transport=this.options.transport;
   if(!transport){
    const row=(await this.db.execute(sql`SELECT selection FROM voice_preferences_v1 WHERE owner_id=${owner}`)).rows[0],selection=row?.selection as {connection_id?:string;model?:string}|undefined;
    let stt:VoiceTransport['stt'];
    if(selection?.connection_id&&selection.model){const c=await this.connections.findById(selection.connection_id);if(c?.enabled&&c.provider==='openai-compatible'&&c.baseUrl&&c.keyRef)stt={baseUrl:c.baseUrl,key:await this.connections.resolveApiKeyByRefOrThrow(c.keyRef),model:selection.model};}
    transport={stt:stt??await sttFromEnvironment(),ears:mode==='voice'?await earsFromEnvironment():undefined};
   }
   const result:VoiceInputResult=await processVoice(await readFile(this.storage.resolvePath(claimed.asset.storageKey)),probe.mime,mode,transport);
   await this.db.transaction(async db=>{
    const asset=await new AttachmentAssetRepository(db).lockById(id);if(asset?.status!=='ready'||asset.ownerUserId!==owner)throw new VoiceInputError('voice_attachment_removed');
    if((await db.execute(sql`SELECT 1 FROM message_attachment WHERE attachment_id=${id} LIMIT 1`)).rows.length)throw new VoiceInputError('voice_attachment_already_linked');
    await new AttachmentDerivativeRepository(db).update(claimed.derivative.id,{status:'ready',textContent:result.text,metadata:{voice_input_v1:true,mode,source:result.source,tone_status:result.tone_status,tone:result.tone??null},errorCode:null});
   });
   return this.result(owner,id);
  }catch(error){const reason=error instanceof VoiceInputError?error.reason:'voice_processing_failed';await new AttachmentDerivativeRepository(this.db).update(claimed.derivative.id,{status:'failed',errorCode:reason,metadata:{voice_input_v1:true,mode,retry_safe:['stt_not_configured','stt_configuration_invalid','ears_configuration_invalid'].includes(reason)}});throw new AppError('provider_error',{message:reason,userMessage:reason==='voice_identity_unavailable'?'Ears 声纹模型尚未就绪，未绕过身份验证；录音和草稿仍保留':reason==='stt_not_configured'?'请在设置 → 功能模型中选择支持纯转写的 OpenAI 兼容语音转文字模型':reason==='voice_outcome_unknown'?'转写结果未知，原音频已保留；不会自动重复付费请求':reason.includes('reject')||reason==='voice_access_denied'?'语音验证未通过，未转发给其他服务':'语音转写未完成，原音频和草稿已保留',technicalDetails:{stage:'voice_input',reason}});}
 }
}
