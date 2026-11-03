import {describe,it,expect} from 'vitest';
import {parseVoice} from '../src/tts/protocol.js';
import {synthesize,mp3Duration,type VoiceConfig,type VoiceSocket} from '../src/tts/provider.js';
import {voiceLimits} from '../src/tts/service.js';
const config:VoiceConfig={provider:'elevenlabs',connection_id:'fictional',key_ref:'elevenlabs:sk_fixture',base_url:'https://api.elevenlabs.io/v1',voice_id:'fictional-voice',model:'eleven_multilingual_v2'};
export function fakeMp3(){const frame=Buffer.alloc(417);frame.set([255,251,144,0]);return Buffer.concat(Array.from({length:40},()=>frame));}
describe('voice protocol',()=>{
 it('preserves ordering and Unicode while splitting multiple voice sections',()=>{const p=parseVoice('前[voice]猫🌙[/voice]后[voice]你好[/voice]');expect(p.content).toBe('前猫🌙后你好');expect(p.segments.map(s=>s.kind)).toEqual(['text','voice','text','voice']);});
 it('accepts every stream split without exposing valid control tags or dispatching incomplete voice',()=>{const raw='a[voice]你好[/voice]b';for(let i=0;i<=raw.length;i++){const partial=parseVoice(raw.slice(0,i),false);expect(partial.content).not.toContain('[voice]');expect(partial.content).not.toContain('[/voice]');expect(parseVoice(raw.slice(0,i)+raw.slice(i)).content).toBe('a你好b');if(i<raw.indexOf('[/voice]')+8)expect(partial.segments.some(s=>s.kind==='voice')).toBe(false);}});
 it('does not synthesize fenced, inline or blockquote examples',()=>{const raw='```text\n[voice]example[/voice]\n```\n`[voice]inline[/voice]`\n> [voice]quoted[/voice]\n[voice]real[/voice]';const p=parseVoice(raw);expect(p.segments.filter(s=>s.kind==='voice').map(s=>s.text)).toEqual(['real']);expect(p.content).toContain('[voice]example[/voice]');});
 it('handles disabled, nested, empty, abandoned, oversized and count-limited segments as complete text',()=>{expect(parseVoice('[voice]猫[/voice]',true,false).segments).toEqual([{index:0,kind:'text',text:'猫'}]);expect(parseVoice('[voice]a[voice]b[/voice]c[/voice]').content).toBe('abc');expect(parseVoice('[voice]abc').segments[0]?.kind).toBe('text');expect(parseVoice('[voice] [/voice]').segments[0]?.kind).toBe('text');expect(parseVoice('[voice]abcd[/voice]',true,true,3).content).toBe('abcd');expect(parseVoice('[voice]a[/voice][voice]b[/voice]',true,true,300,1).segments.map(s=>s.kind)).toEqual(['voice','text']);});
 it('does not mistake indented, escaped or nested fences for speech',()=>{const raw='````md\n```\n[voice]代码[/voice]\n```\n````\n    [voice]缩进[/voice]\n\\[voice]转义\\[/voice]';expect(parseVoice(raw).segments.every(s=>s.kind==='text')).toBe(true);});
 it('does not synthesize HTML code/quotes or invisible comments',()=>{expect(parseVoice('<pre>[voice]例子[/voice]</pre><!--[voice]隐藏[/voice]--><blockquote>[voice]引用[/voice]</blockquote>').segments.every(s=>s.kind==='text')).toBe(true);});
 it('validates safety environment settings',()=>{expect(voiceLimits({TTS_MAX_CHARS:'500'})).toEqual({maxChars:500});expect(()=>voiceLimits({TTS_CONCURRENCY:'100'})).toThrow();});
});
describe('bounded official TTS adapters',()=>{
 it.each(['elevenlabs','fish-audio']as const)('sends %s-specific authenticated MP3 request and reads real frame duration',async provider=>{let target='',request:RequestInit|undefined;const c={...config,provider,base_url:provider==='elevenlabs'?config.base_url:'https://api.fish.audio/v1',model:provider==='elevenlabs'?config.model:'s2.1-pro'};const result=await synthesize(c,'虚构', 'fictional-key',{fetchImpl:async(url,init)=>{target=String(url);request=init;return new Response(fakeMp3(),{headers:{'content-type':'audio/mpeg'}});}});expect(result.durationMs).toBeGreaterThan(1000);const headers=request!.headers as Record<string,string>,body=JSON.parse(String(request!.body));if(provider==='elevenlabs'){expect(headers['xi-api-key']).toBe('fictional-key');expect(target).toContain('/text-to-speech/fictional-voice/stream');expect(body.model_id).toBe('eleven_multilingual_v2');}else{expect(headers.Authorization).toBe('Bearer fictional-key');expect(headers.model).toBe('s2.1-pro');expect(body.reference_id).toBe('fictional-voice');expect(body.format).toBe('mp3');}});
 it.each([401,402,429,500])('never returns upstream sensitive error bodies for HTTP %s',async status=>{await expect(synthesize(config,'fictional','secret',{fetchImpl:async()=>new Response('secret server content',{status})})).rejects.toThrow('tts_http_'+status);});
 it('rejects invalid media, oversized streams, bad frames and nonofficial URLs',async()=>{await expect(synthesize(config,'x','key',{fetchImpl:async()=>new Response('bad',{headers:{'content-type':'text/html'}})})).rejects.toThrow('tts_invalid_audio');await expect(synthesize(config,'x','key',{maxBytes:10,fetchImpl:async()=>new Response(fakeMp3(),{headers:{'content-type':'audio/mpeg'}})})).rejects.toThrow('tts_audio_too_large');expect(()=>mp3Duration(Buffer.from('ID3'))).toThrow();await expect(synthesize({...config,base_url:'http://127.0.0.1'},'x','key')).rejects.toThrow();});
});

class DialogueFixture extends EventTarget {
 readyState=0;sent:Record<string,unknown>[]=[];closed=false;
 constructor(readonly respond:(socket:DialogueFixture)=>void){super();queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));});}
 send(raw:string){this.sent.push(JSON.parse(raw));if(JSON.parse(raw).close_socket)queueMicrotask(()=>this.respond(this));}
 close(){this.closed=true;this.readyState=3;}
 frame(value:unknown){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}));}
}
describe('Eleven v4 dialogue compatibility',()=>{
 it('routes Chinese v4 to HTTP dialogue streaming, preserving UTF-8 and excluding legacy parameters',async()=>{
  const audio=fakeMp3();let called=0;
  const result=await synthesize({...config,model:'eleven_v4'},'猫猫，你好🌙','fixture',{
   fetchImpl:async(url,init)=>{called++;expect(String(url)).toContain('/v1/text-to-dialogue/stream');expect(JSON.parse(String(init!.body))).toEqual({inputs:[{text:'猫猫，你好🌙',voice_id:config.voice_id}],model_id:'eleven_v4'});
    return new Response(new ReadableStream({start(c){c.enqueue(audio.subarray(0,119));c.enqueue(audio.subarray(119));c.close();}}),{headers:{'content-type':'audio/mpeg'}});}
  });expect(called).toBe(1);expect(result.audio).toEqual(audio);
 });
 it('registers one voice, streams Chinese inputs and collects chunks only through is_final',async()=>{
  let socket!:DialogueFixture;const audio=fakeMp3();
  const result=await synthesize({...config,model:'eleven_v4_turbo'},'你好，猫猫🌙','fictional-secret',{socketFactory:url=>{
   expect(url).toBe('wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=eleven_v4_turbo&output_format=mp3_44100_128');expect(url).not.toContain('secret');
   socket=new DialogueFixture(s=>{s.frame({audio:audio.subarray(0,117).toString('base64')});s.frame({is_final_audio_for_turn:true});s.frame({audio:audio.subarray(117).toString('base64')});s.frame({is_final:true});});return socket as VoiceSocket;
  }});
  expect(socket.sent).toEqual([{voices:[config.voice_id],xi_api_key:'fictional-secret'},{inputs:[{text:'你好，猫猫🌙',voice_id:config.voice_id}]},{close_socket:true}]);expect(result.audio).toEqual(audio);expect(socket.closed).toBe(true);
 });
 it.each(['error','close','oversize','invalid','incomplete'])('fails safely without retry for %s',async kind=>{
  let attempts=0;await expect(synthesize({...config,model:'eleven_v4_turbo'},'虚构','private',{maxBytes:20000,socketFactory:()=>{attempts++;return new DialogueFixture(s=>{
   if(kind==='error')s.frame({error:'private upstream response'});
   else if(kind==='close')s.dispatchEvent(new Event('close'));
   else if(kind==='oversize')s.frame({audio:Buffer.alloc(20001).toString('base64')});
   else if(kind==='invalid')s.frame({audio:'!!!!'});
   else {s.frame({audio:fakeMp3().subarray(0,50).toString('base64')});s.frame({is_final:true});}
  }) as VoiceSocket;}})).rejects.toThrow(/^tts_/);expect(attempts).toBe(1);
 });
 it('cancels and closes the WebSocket; timeout remains distinct',async()=>{
  const controller=new AbortController();let socket!:DialogueFixture;
  const task=synthesize({...config,model:'eleven_v4_turbo'},'虚构','secret',{signal:controller.signal,socketFactory:()=>{socket=new DialogueFixture(()=>controller.abort());return socket as VoiceSocket;}});
  await expect(task).rejects.toThrow('tts_cancelled');expect(socket.closed).toBe(true);
  await expect(synthesize({...config,model:'eleven_v4_turbo'},'虚构','secret',{timeoutMs:10,socketFactory:()=>new DialogueFixture(()=>{}) as VoiceSocket})).rejects.toThrow('tts_timeout');
 });
 it('does not connect when already cancelled',async()=>{const controller=new AbortController();controller.abort();let called=false;await expect(synthesize({...config,model:'eleven_v4_turbo'},'虚构','secret',{signal:controller.signal,socketFactory:()=>{called=true;throw Error('unexpected');}})).rejects.toThrow('tts_cancelled');expect(called).toBe(false);});
 it.each(['eleven_multilingual_v2','eleven_flash_v2_5','eleven_turbo_v2_5','eleven_v3'])('keeps %s on the original TTS route',async model=>{await synthesize({...config,model},'中文','fixture',{fetchImpl:async(url,init)=>{expect(String(url)).toContain('/text-to-speech/');expect(JSON.parse(String(init!.body))).toEqual({text:'中文',model_id:model});return new Response(fakeMp3(),{headers:{'content-type':'audio/mpeg'}});}});});
});
