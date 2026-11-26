import {readFile,stat} from 'node:fs/promises';
import {normalizePublicBaseUrl,publicProviderFetch} from '../network/public-fetch.js';
export const MAX_VOICE_BYTES=8*1024*1024;
export interface VoiceInputResult {text:string;tone?:{emotion?:string;hint?:string};source:'ears'|'stt';tone_status:'available'|'not_requested'|'unavailable'}
export class VoiceInputError extends Error {constructor(readonly reason:string,readonly quality?:Record<string,number>[]){super(reason);}}
/** Never persist arbitrary upstream errors, response bodies, relative baselines or credentials. */
async function boundedJson(response:Response){
 if(!response.ok){if(response.status===503){let body:unknown;try{body=await boundedJson(new Response(response.body,{status:200}));}catch{/* Ignore non-JSON diagnostics. */}if(body&&typeof body==='object'&&(body as Record<string,unknown>).detail==='voiceprint_model_not_configured'){throw new VoiceInputError('voice_identity_unavailable');}}if(!response.bodyUsed)await response.body?.cancel();throw new VoiceInputError(response.status>=400&&response.status<500&&response.status!==429?'voice_access_denied':'voice_upstream_'+response.status);}
 const reader=response.body?.getReader();if(!reader)throw new VoiceInputError('voice_empty_response');
 const chunks:Uint8Array[]=[];let count=0;
 try{for(;;){const p=await reader.read();if(p.done)break;count+=p.value.length;if(count>128*1024)throw new VoiceInputError('voice_response_too_large');chunks.push(p.value);}return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string,unknown>;}finally{await reader.cancel().catch(()=>{});}
}
const clean=(s:unknown,n:number)=>typeof s==='string'?s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,n):'';
function callAsrError(response:Record<string,unknown>) {
 const quality=Array.isArray(response.segments_quality)?response.segments_quality.slice(0,32).map(segment=>{
   const scores:Record<string,number>={};
   for(const key of ['no_speech_prob','avg_logprob','compression_ratio']){
     const value=segment?.[key];
     if(typeof value==='number' && Number.isFinite(value))scores[key]=value;
   }
   return scores;
 }):undefined;
 return new VoiceInputError(String(response.status),quality);
}
export interface VoiceTransport {fetchImpl?:typeof fetch;ears?:{url:string;token:string;ownerLabel?:string;protocol?:'upstream'|'authenticated-adapter'};stt?:{baseUrl:string;key:string;model:string;protocol?:'openai-compatible'|'authenticated-adapter'}}
export async function processVoice(bytes:Buffer,mime:string,mode:'voice'|'stt',options:VoiceTransport,callCandidate=false):Promise<VoiceInputResult>{
 if(!bytes.length||bytes.length>MAX_VOICE_BYTES)throw new VoiceInputError('voice_size_invalid');
 const fetcher=options.fetchImpl??publicProviderFetch;
 const request=async(url:string,key:string,model?:string,earsFlags?:'voice'|'stt')=>{
  normalizePublicBaseUrl(url);const form=new FormData();const ext=({'audio/webm':'webm','audio/ogg':'ogg','audio/mp4':'m4a','audio/wav':'wav','audio/mpeg':'mp3'} as Record<string,string>)[mime]??'audio';
  // Yanlan voice mode requests tone only; speaker enrollment is not enabled.
  if(earsFlags){form.append('tone',String(earsFlags==='voice'));form.append('voiceprint','false');if(callCandidate)form.append('call_candidate','true');}
  form.append('file',new Blob([new Uint8Array(bytes)],{type:mime}),'voice.'+ext);if(model){form.append('model',model);form.append('response_format','json');}
  return boundedJson(await fetcher(url,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key},body:form,signal:AbortSignal.timeout(60000)}));
 };
 if(mode==='voice'&&options.ears){
  let response:Record<string,unknown>;
  try{response=await request(normalizePublicBaseUrl(options.ears.url)+'/api/listen',options.ears.token,undefined,options.ears.protocol==='authenticated-adapter'?'voice':undefined);}
  catch(e){if(e instanceof VoiceInputError&&['voice_upstream_503','voice_upstream_429'].includes(e.reason))response={transport_failed:true};else if(e instanceof VoiceInputError)throw e;else throw new VoiceInputError('voice_outcome_unknown');}
  // Any explicit application error or negative identity verdict is fail-closed, never sent to a second service.
  if(typeof response.speaker==='string'&&response.speaker!==options.ears.ownerLabel)throw new VoiceInputError('voice_identity_or_analysis_rejected');
  if(response.error||response.accepted===false||response.owner_verified===false||response.voiceprint_match===false||response.rejected===true)throw new VoiceInputError('voice_identity_or_analysis_rejected');
  if(callCandidate && (response.status==='no_speech'||response.status==='low_confidence'))throw callAsrError(response);
  if(callCandidate && !response.transport_failed && !clean(response.text,20000))throw new VoiceInputError('stt_empty_result');
  const inferred=options.ears.protocol==='authenticated-adapter'&&response.inference&&typeof response.inference==='object'?response.inference as Record<string,unknown>:response;
  const text=clean(response.text,20000);
  if(typeof response.text==='string'&&response.text.length>20000)throw new VoiceInputError('stt_result_too_large');
  if(text){const valid=!response.analysis_error&&typeof inferred.emotion==='string'&&inferred.emotion.trim()&&Number(inferred.confidence)>0;return{text,tone:valid?{emotion:clean(inferred.emotion,120)||undefined,hint:clean(inferred.hint,400)||undefined}:undefined,source:'ears',tone_status:valid?'available':'unavailable'};}
 }
 if(!options.stt)throw new VoiceInputError('stt_not_configured');
 let response:Record<string,unknown>;
 try{response=options.stt.protocol==='authenticated-adapter'?await request(normalizePublicBaseUrl(options.stt.baseUrl)+'/api/listen',options.stt.key,undefined,'stt'):await request(normalizePublicBaseUrl(options.stt.baseUrl)+'/audio/transcriptions',options.stt.key,options.stt.model);}catch(e){if(e instanceof VoiceInputError)throw e;throw new VoiceInputError('voice_outcome_unknown');}
 if(response.error||response.accepted===false||response.rejected===true)throw new VoiceInputError('stt_rejected');
 if(callCandidate && (response.status==='no_speech'||response.status==='low_confidence'))throw callAsrError(response);
 const text=clean(response.text,20000);
 if(typeof response.text==='string'&&response.text.length>20000)throw new VoiceInputError('stt_result_too_large');
 if(!text)throw new VoiceInputError('stt_empty_result');
 return{text,source:'stt',tone_status:mode==='voice'?'unavailable':'not_requested'};
}
const TOKEN_CACHE_TTL_MS = 30_000;
const tokenCache = new Map<string, { token: string; mtimeMs: number; expiresAt: number }>();

async function readCachedToken(file: string, errorCode: string): Promise<string> {
 const now = Date.now();
 let fileStat;
 try { fileStat = await stat(file); } catch { throw new VoiceInputError(errorCode); }
 const cached = tokenCache.get(file);
 if (cached && cached.mtimeMs === fileStat.mtimeMs && now < cached.expiresAt) {
  return cached.token;
 }
 let token: string;
 try { token = (await readFile(file, 'utf8')).trim(); } catch { throw new VoiceInputError(errorCode); }
 if (!token || token.length > 4096 || /[\r\n]/.test(token)) throw new VoiceInputError(errorCode);
 tokenCache.set(file, { token, mtimeMs: fileStat.mtimeMs, expiresAt: now + TOKEN_CACHE_TTL_MS });
 return token;
}

export async function earsFromEnvironment():Promise<VoiceTransport['ears']>{
 const url=process.env.YANLAN_EARS_URL,file=process.env.YANLAN_EARS_TOKEN_FILE;if(!url||!file)return;
 normalizePublicBaseUrl(url);const token=await readCachedToken(file,'ears_configuration_invalid');const protocol=process.env.YANLAN_EARS_PROTOCOL??'upstream';if(!['upstream','authenticated-adapter'].includes(protocol))throw new VoiceInputError('ears_configuration_invalid');return{url,token,ownerLabel:process.env.YANLAN_EARS_OWNER_LABEL,protocol:protocol as 'upstream'|'authenticated-adapter'};
}

/** Server-only independent STT fallback; never enables tone, speaker analysis or a chat model. */
export async function sttFromEnvironment():Promise<VoiceTransport['stt']>{
 const url=process.env.YANLAN_STT_URL,file=process.env.YANLAN_STT_TOKEN_FILE;if(!url&&!file)return;
 if(!url||!file)throw new VoiceInputError('stt_configuration_invalid');
 normalizePublicBaseUrl(url);const key=await readCachedToken(file,'stt_configuration_invalid');
 return{baseUrl:url,key,model:'',protocol:'authenticated-adapter'};
}
/** GET-only probes: no multipart, audio, cloud ASR or baseline mutations. */
export async function checkEarsConnection(ears:NonNullable<VoiceTransport['ears']>,fetcher:typeof fetch=publicProviderFetch){
 const base=normalizePublicBaseUrl(ears.url);
 const health=await boundedJson(await fetcher(base+'/health',{redirect:'error',signal:AbortSignal.timeout(10000)}));
 const result=await fetcher(base+'/api/listen',{method:'GET',redirect:'error',headers:{Authorization:'Bearer '+ears.token},signal:AbortSignal.timeout(10000)});await result.body?.cancel();
 return{authenticated:result.status===405,authentication_status:result.status,transcription_ready:health.transcription_ready===true,voiceprint_ready:health.voiceprint_ready===true};
}
