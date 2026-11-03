import {Agent,WebSocket} from 'undici';
import {createPublicLookup} from '../network/public-fetch.js';
import {publicProviderFetch} from '../network/public-fetch.js';
import {normalizeProviderBaseUrl} from '../provider-endpoint-policy.js';
export interface VoiceConfig {provider:'elevenlabs'|'fish-audio';connection_id:string;key_ref:string;base_url:string;voice_id:string;model:string;synthesis_version?:1;format?:'mp3';sample_rate?:44100;bitrate?:128}
/** Reject non-MP3/truncated data; sum actual MPEG frame durations, never invent text-based duration. */
export function mp3Duration(data:Buffer):number{
 let i=0,ms=0,frames=0;
 if(data.subarray(0,3).toString()==='ID3'){if(data.length<10)throw Error('tts_invalid_audio');const size=((data[6]!&127)<<21)|((data[7]!&127)<<14)|((data[8]!&127)<<7)|(data[9]!&127);i=10+size+((data[5]!&16)?10:0);}
 for(;i+4<=data.length;){
  if(data.subarray(i,i+3).toString()==='TAG'&&data.length-i===128)break;
  const a=data[i]!,b=data[i+1]!,c=data[i+2]!;
  if(a!==255||(b&224)!==224)throw Error('tts_invalid_audio');
  const ver=(b>>3)&3,layer=(b>>1)&3,rate=(c>>2)&3,bit=c>>4;
  if(ver===1||layer!==1||rate===3||bit===0||bit===15)throw Error('tts_invalid_audio');
  const hz=[44100,48000,32000][rate]!/(ver===3?1:ver===2?2:4),kb=(ver===3?[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]:[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[bit]!;
  const bytes=Math.floor((ver===3?144:72)*kb*1000/hz)+((c>>1)&1);
  if(i+bytes>data.length)throw Error('tts_invalid_audio');
  ms+=(ver===3?1152:576)*1000/hz;frames++;i+=bytes;
 }
 if(!frames||i<data.length&&data.length-i!==128)throw Error('tts_invalid_audio');return Math.round(ms);
}
export type VoiceSocket=Pick<WebSocket,'addEventListener'|'removeEventListener'|'send'|'close'|'readyState'>;
export type VoiceSocketFactory=(url:string)=>VoiceSocket;
const socketDispatcher=new Agent({connect:{lookup:createPublicLookup()}});
const officialSocket:VoiceSocketFactory=url=>new WebSocket(url,{dispatcher:socketDispatcher});
export const ELEVEN_MODELS=['eleven_multilingual_v2','eleven_flash_v2_5','eleven_turbo_v2_5','eleven_v3','eleven_v4','eleven_v4_turbo'] as const;
export interface SynthesisOptions{fetchImpl?:typeof fetch;socketFactory?:VoiceSocketFactory;maxBytes?:number;timeoutMs?:number;signal?:AbortSignal}
/** One registered voice/one closed segment. No key in URL; never reconnect/reissue a paid request. */
async function dialogueSocket(config:VoiceConfig,text:string,key:string,signal:AbortSignal,options:SynthesisOptions){
 if(signal.aborted)throw Error('tts_cancelled');
 const socket=(options.socketFactory??officialSocket)('wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128');
 return new Promise<Buffer>((resolve,reject)=>{
  const chunks:Buffer[]=[];let bytes=0,settled=false;
  const finish=(error?:Error)=>{if(settled)return;settled=true;signal.removeEventListener('abort',abort);for(const [name,fn]of listeners)socket.removeEventListener(name,fn);socket.close();if(error)reject(error);else resolve(Buffer.concat(chunks));};
  const abort=()=>finish(Error('tts_cancelled'));
  const open=()=>{try{socket.send(JSON.stringify({voices:[config.voice_id],xi_api_key:key}));socket.send(JSON.stringify({inputs:[{text,voice_id:config.voice_id}]}));socket.send(JSON.stringify({close_socket:true}));}catch{finish(Error('tts_socket_error'));}};
  const message=(event:Event)=>{try{
   const raw=(event as MessageEvent).data as unknown;
   if(typeof raw!=='string'||raw.length>Math.ceil((options.maxBytes??8388608)*4/3)+4096)throw Error('tts_invalid_socket_frame');
   const frame=JSON.parse(raw) as {error?:unknown;audio?:unknown;is_final?:boolean};
   if(frame.error)throw Error('tts_socket_error');
   if(frame.audio!==undefined){if(typeof frame.audio!=='string'||frame.audio.length%4!==0||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.audio))throw Error('tts_invalid_audio');const chunk=Buffer.from(frame.audio,'base64');bytes+=chunk.length;if(bytes>(options.maxBytes??8388608))throw Error('tts_audio_too_large');chunks.push(chunk);}
   if(frame.is_final===true)finish();
  }catch(error){finish(error instanceof Error?error:Error('tts_invalid_socket_frame'));}};
  const error=()=>finish(Error('tts_socket_error')),close=()=>finish(Error('tts_incomplete_audio'));
  const listeners:[string,(event:Event)=>void][]=[['open',open],['message',message],['error',error],['close',close]];
  for(const[name,fn]of listeners)socket.addEventListener(name,fn);
  signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
 });
}
export async function synthesize(config:VoiceConfig,text:string,key:string,options:SynthesisOptions={}){
 if(!['elevenlabs','fish-audio'].includes(config.provider)||config.synthesis_version!==undefined&&config.synthesis_version!==1||config.format!==undefined&&config.format!=='mp3'||config.sample_rate!==undefined&&config.sample_rate!==44100||config.bitrate!==undefined&&config.bitrate!==128||! /^[A-Za-z0-9_-]{1,160}$/.test(config.voice_id))throw Error('tts_invalid_configuration');
 const base=normalizeProviderBaseUrl(config.provider,config.base_url);let url:string,headers:Record<string,string>,body:unknown;
 if(config.provider==='elevenlabs'&&!ELEVEN_MODELS.includes(config.model as typeof ELEVEN_MODELS[number]))throw Error('tts_invalid_configuration');
 if(config.provider==='elevenlabs'&&config.model==='eleven_v4'){url=base+'/text-to-dialogue/stream';headers={'xi-api-key':key};body={inputs:[{text,voice_id:config.voice_id}],model_id:config.model};}
 else if(config.provider==='elevenlabs'){url=base+'/text-to-speech/'+encodeURIComponent(config.voice_id)+'/stream?output_format=mp3_44100_128';headers={'xi-api-key':key};body={text,model_id:config.model};}
 else{url=base+'/tts';headers={Authorization:'Bearer '+key,model:config.model};body={text,reference_id:config.voice_id,format:config.format??'mp3',sample_rate:config.sample_rate??44100,mp3_bitrate:config.bitrate??128};}
 // The URL/query are built by this adapter, never supplied by a model. Public lookup blocks DNS rebinding.
 const fetcher=options.fetchImpl??publicProviderFetch;
 // publicProviderFetch forbids queries; ElevenLabs' default output is already mp3_44100_128.
 if(!options.fetchImpl&&config.provider==='elevenlabs')url=url.split('?')[0]!;
 const controller=new AbortController(),cancel=()=>controller.abort();options.signal?.addEventListener('abort',cancel,{once:true});if(options.signal?.aborted)cancel();const timer=setTimeout(()=>controller.abort(),options.timeoutMs??30000);
 try{
  if(controller.signal.aborted)throw Error('tts_cancelled');
  if(config.provider==='elevenlabs'&&config.model==='eleven_v4_turbo'){const audio=await dialogueSocket(config,text,key,controller.signal,options);return{audio,mime:'audio/mpeg',durationMs:mp3Duration(audio)};}
  const r=await fetcher(url,{method:'POST',redirect:'error',signal:controller.signal,headers:{...headers,'content-type':'application/json',accept:'audio/mpeg'},body:JSON.stringify(body)});
  if(!r.ok){await r.body?.cancel();throw Error('tts_http_'+r.status);}
  if(!/^audio\/(mpeg|mp3)(;|$)/i.test(r.headers.get('content-type')??'')){await r.body?.cancel();throw Error('tts_invalid_audio');}
  const chunks:Uint8Array[]=[];let bytes=0;const reader=r.body?.getReader();if(!reader)throw Error('tts_empty_audio');
  for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.length;if(bytes>(options.maxBytes??8*1024*1024)){await reader.cancel();throw Error('tts_audio_too_large');}chunks.push(part.value);}
  const audio=Buffer.concat(chunks);return{audio,mime:'audio/mpeg',durationMs:mp3Duration(audio)};
 }catch(error){if(controller.signal.aborted)throw Error(options.signal?.aborted?'tts_cancelled':'tts_timeout');throw error;}finally{clearTimeout(timer);options.signal?.removeEventListener('abort',cancel);}
}
