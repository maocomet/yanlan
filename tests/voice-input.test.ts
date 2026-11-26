import {describe,it,expect} from 'vitest';
import {processVoice,checkEarsConnection,sttFromEnvironment} from '../src/voice-input/adapter.js';
const bytes=Buffer.from('synthetic-only');
const ears={url:'https://ears.example.com',token:'fictional',ownerLabel:'fictional-owner'},stt={baseUrl:'https://asr.example.com/v1',key:'fictional',model:'fictional-asr'};
describe('voice input transport boundaries',()=>{
 it('deployed authenticated adapter requests tone without enrolling or checking voiceprint and reads nested inference',async()=>{const result=await processVoice(bytes,'audio/webm','voice',{ears:{...ears,protocol:'authenticated-adapter'},fetchImpl:async(_u,i)=>{const body=i!.body as FormData;expect(body.get('tone')).toBe('true');expect(body.get('voiceprint')).toBe('false');return Response.json({text:'真实协议虚构结果',inference:{emotion:'轻快',confidence:.9,hint:'语气推断'},uncertain:true});}});expect(result.tone?.emotion).toBe('轻快');});

 it('pure STT never calls ears or requests tone, preserves Chinese',async()=>{const urls:string[]=[];const result=await processVoice(bytes,'audio/webm','stt',{ears,stt,fetchImpl:async(u,i)=>{urls.push(String(u));expect((i!.body as FormData).get('model')).toBe(stt.model);expect((i!.body as FormData).get('file')).toBeInstanceOf(Blob);return Response.json({text:'虚构语音，你好。'});}});expect(urls).toEqual(['https://asr.example.com/v1/audio/transcriptions']);expect(result).toMatchObject({text:'虚构语音，你好。',tone_status:'not_requested',source:'stt'});expect(result.tone).toBeUndefined();});
 it('keeps per-clip tone but never raw relative/acoustic/private keys',async()=>{const r=await processVoice(bytes,'audio/ogg','voice',{ears,stt,fetchImpl:async()=>Response.json({text:'虚构话语',speaker:'fictional-owner',emotion:'轻快',hint:'声音轻快',confidence:.8,relative:{private:true},token:'do-not-return'})});expect(r.tone?.emotion).toBe('轻快');expect(JSON.stringify(r)).not.toMatch(/private|token|relative/);});
 it.each([Response.json({speaker:'陌生声音',text:'',emotion:''}),Response.json({error:'private identity rejection'}),new Response('',{status:403}),new Response('',{status:400})])('voiceprint denial never falls back to another ASR',async(response)=>{let calls=0;await expect(processVoice(bytes,'audio/webm','voice',{ears,stt,fetchImpl:async()=>{calls++;return response;}})).rejects.toThrow(/reject|denied/);expect(calls).toBe(1);});
 it('makes only one fallback from ears outage to explicitly configured STT',async()=>{const calls:string[]=[];const r=await processVoice(bytes,'audio/mp4','voice',{ears,stt,fetchImpl:async url=>{calls.push(String(url));return calls.length===1?new Response('',{status:503}):Response.json({text:'降级转写'});}});expect(calls).toHaveLength(2);expect(r.tone_status).toBe('unavailable');});
 it('uncertain Ears response never issues a second paid ASR request',async()=>{let calls=0;await expect(processVoice(bytes,'audio/webm','voice',{ears,stt,fetchImpl:async()=>{calls++;throw new DOMException('lost','AbortError');}})).rejects.toThrow('voice_outcome_unknown');expect(calls).toBe(1);});
 it('never fabricates calm when Ears itself returned failed emotion inference',async()=>{const r=await processVoice(bytes,'audio/wav','voice',{ears,fetchImpl:async()=>Response.json({text:'有效转写',speaker:'fictional-owner',emotion:'平静',confidence:0,hint:'judge failed'})});expect(r.tone).toBeUndefined();expect(r.tone_status).toBe('unavailable');});
 it('rejects non-public destinations before sending audio',async()=>{let calls=0;await expect(processVoice(bytes,'audio/webm','stt',{stt:{...stt,baseUrl:'http://127.0.0.1'},fetchImpl:async()=>{calls++;return Response.json({text:'x'});}})).rejects.toThrow();expect(calls).toBe(0);});
 it('bounds response sizes and does not silently truncate speech',async()=>{await expect(processVoice(bytes,'audio/webm','stt',{stt,fetchImpl:async()=>Response.json({text:'字'.repeat(20001)})})).rejects.toThrow('stt_result_too_large');});
 it('empty transcription is failure; pure STT cannot fall back into full listen',async()=>{let calls=0;await expect(processVoice(bytes,'audio/webm','stt',{ears,stt,fetchImpl:async()=>{calls++;return Response.json({text:''});}})).rejects.toThrow('stt_empty_result');expect(calls).toBe(1);});
});

describe('real adapter connection and independent STT contract',()=>{
 it('checks readiness with GET only; auth failure never reports success',async()=>{
  const calls:string[]=[];const r=await checkEarsConnection(ears,async(u,i)=>{calls.push(String(u));expect(i?.method??'GET').toBe('GET');expect(i?.body).toBeUndefined();return String(u).endsWith('/health')?Response.json({transcription_ready:true,voiceprint_ready:false}):new Response(null,{status:405});});
  expect(r).toMatchObject({authenticated:true,transcription_ready:true,voiceprint_ready:false});expect(calls).toHaveLength(2);
  expect((await checkEarsConnection(ears,async u=>String(u).endsWith('/health')?Response.json({}):new Response(null,{status:401}))).authenticated).toBe(false);
 });
 it('independent adapter STT disables both analysis flags and does not send model parameters',async()=>{
  const r=await processVoice(bytes,'audio/webm','stt',{ears,stt:{...stt,protocol:'authenticated-adapter'},fetchImpl:async(u,i)=>{expect(String(u)).toBe('https://asr.example.com/v1/api/listen');const f=i!.body as FormData;expect(f.get('tone')).toBe('false');expect(f.get('voiceprint')).toBe('false');expect(f.has('model')).toBe(false);return Response.json({text:'独立中文转写',inference:{emotion:'不应该使用'}});}});
  expect(r).toEqual({text:'独立中文转写',source:'stt',tone_status:'not_requested'});
 });
 it('missing voiceprint is not treated as permission to bypass identity through another ASR',async()=>{
  let n=0;await expect(processVoice(bytes,'audio/webm','voice',{ears:{...ears,protocol:'authenticated-adapter'},stt,fetchImpl:async()=>{n++;return Response.json({detail:'voiceprint_model_not_configured'},{status:503});}})).rejects.toThrow('voice_identity_unavailable');expect(n).toBe(1);
 });
 it('pure STT unknown network outcome is never replayed',async()=>{
  let n=0;await expect(processVoice(bytes,'audio/webm','stt',{stt:{...stt,protocol:'authenticated-adapter'},fetchImpl:async()=>{n++;throw Error('private upstream diagnostics');}})).rejects.toThrow('voice_outcome_unknown');expect(n).toBe(1);
 });
 it('independent configuration requires both server-only URL and token file',async()=>{
  const old=process.env.YANLAN_STT_URL,oldFile=process.env.YANLAN_STT_TOKEN_FILE;delete process.env.YANLAN_STT_TOKEN_FILE;process.env.YANLAN_STT_URL='https://asr.example.com';
  try{await expect(sttFromEnvironment()).rejects.toThrow('stt_configuration_invalid');}finally{if(old===undefined)delete process.env.YANLAN_STT_URL;else process.env.YANLAN_STT_URL=old;if(oldFile===undefined)delete process.env.YANLAN_STT_TOKEN_FILE;else process.env.YANLAN_STT_TOKEN_FILE=oldFile;}
 });
});

it.each(['low_confidence','no_speech'])('keeps an explicit call ASR verdict %s without invoking fallback STT',async(status)=>{
 let requests=0;
 const fetchImpl:typeof fetch=async(_url,init)=>{
  requests++;
  expect((init?.body as FormData).get('call_candidate')).toBe('true');
  return Response.json({status,text:''});
 };
 await expect(processVoice(bytes,'audio/wav','voice',{ears:{...ears,protocol:'authenticated-adapter'},stt,fetchImpl},true)).rejects.toThrow(status);
 expect(requests).toBe(1);
});
