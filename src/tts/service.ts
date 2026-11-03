import {createHash} from 'node:crypto';
import {mkdir,writeFile,rename,readFile,unlink,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {sql} from 'drizzle-orm';
import type {DbClient,Database} from '../db/db.js';
import {AppError} from '../errors/AppError.js';
import type {RuntimeSnapshot} from '../chat/types.js';
import type {ProviderConnectionSecretService} from '../secret/index.js';
import {UserAccountRepository} from '../repository/index.js';
import {ManagedMemoryService} from '../managed-memory/service.js';
import {parseVoice,type VoiceSegment} from './protocol.js';
import {synthesize,ELEVEN_MODELS,type VoiceConfig,type VoiceSocketFactory} from './provider.js';
export const VOICE_PROMPT='\n[可选语音消息格式]\n你可以自行选择将少量想用语音说的话写成[voice]文字[/voice]，其余文字照常输出。只写文字内容，不指定供应商、音色或URL，不调用额外工具；不必每轮使用语音。代码和引用示例不算语音消息。此格式仅用于普通聊天正文，共读事件、工具参数和后台维护仍用纯文字。\n';
export interface VoiceLimits{maxChars:number;maxSegments:number;maxBytes:number;storageBytes:number;dailyChars:number;concurrency:number;timeoutMs:number}
export const DEFAULT_VOICE_LIMITS:VoiceLimits={maxChars:300,maxSegments:8,maxBytes:8*1024*1024,storageBytes:512*1024*1024,dailyChars:20000,concurrency:2,timeoutMs:30000};
export function voiceLimits(env:NodeJS.ProcessEnv=process.env):Partial<VoiceLimits>{
 const specs:Record<string,[keyof VoiceLimits,number,number]>={TTS_MAX_CHARS:['maxChars',1,2000],TTS_MAX_SEGMENTS:['maxSegments',1,20],TTS_MAX_AUDIO_BYTES:['maxBytes',1024,16777216],TTS_STORAGE_BYTES:['storageBytes',1048576,10737418240],TTS_DAILY_CHARS:['dailyChars',1,1000000],TTS_CONCURRENCY:['concurrency',1,4],TTS_TIMEOUT_MS:['timeoutMs',1000,60000]};
 const result:Partial<VoiceLimits>={};for(const[name,[field,min,max]]of Object.entries(specs)){if(env[name]===undefined)continue;const value=Number(env[name]);if(!Number.isSafeInteger(value)||value<min||value>max)throw Error('Invalid TTS safety setting: '+name);result[field]=value;}return result;
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail=(code='validation_error',message='语音配置不正确'):never=>{throw new AppError(code as 'validation_error',{message});};
interface Job{ id:string;message_id:string;segment_index:number;source_text:string;config:VoiceConfig;status:string;duration_ms:number|null }
export class VoiceService{
 readonly limits:VoiceLimits;private timer?:ReturnType<typeof setInterval>;private busy=false;private pending?:Promise<void>;private lastCleanup=0;private active=new Set<AbortController>();
 constructor(readonly db:Database,readonly connections:ProviderConnectionSecretService,readonly directory:string,readonly notify:()=>void=()=>{},readonly options:{limits?:Partial<VoiceLimits>;fetchImpl?:typeof fetch;socketFactory?:VoiceSocketFactory;enabled?:boolean}={}){this.limits={...DEFAULT_VOICE_LIMITS,...options.limits};}
 async authorize(user:string){await new ManagedMemoryService(this.db).authorizeUser(user);}
 async settings(agent:string){await new ManagedMemoryService(this.db).settings(agent);const r=(await this.db.execute(sql`SELECT connection_id,voice_id,version FROM agent_voice_v1 WHERE agent_id=${agent}`)).rows[0];return r??{connection_id:null,voice_id:'',version:0};}
 async save(agent:string,raw:{version:number;connection_id?:string|null;voice_id:string}){
  if(!Number.isSafeInteger(raw.version)||raw.version<0||typeof raw.voice_id!=='string'||raw.voice_id&&!/^[A-Za-z0-9_-]{1,160}$/.test(raw.voice_id))fail();
  await new ManagedMemoryService(this.db).settings(agent);
  const connection=raw.connection_id?await this.connections.findById(raw.connection_id):undefined;
  if(raw.voice_id&&(!connection||!['elevenlabs','fish-audio'].includes(connection.provider)||connection.enabled!==1))fail();
  return this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);
   const previous=(await db.execute(sql`SELECT version FROM agent_voice_v1 WHERE agent_id=${agent} FOR UPDATE`)).rows[0];
   if(Number(previous?.version??0)!==raw.version)fail('conflict','音色配置已更新，请重新读取');
   return(await db.execute(sql`INSERT INTO agent_voice_v1(agent_id,connection_id,voice_id,version) VALUES(${agent},${connection?.id??null},${raw.voice_id},1) ON CONFLICT(agent_id) DO UPDATE SET connection_id=excluded.connection_id,voice_id=excluded.voice_id,version=agent_voice_v1.version+1,updated_at=now() RETURNING connection_id,voice_id,version`)).rows[0];
  });
 }
 async freeze(agent:string):Promise<VoiceConfig|undefined>{
  if(this.options.enabled===false)return;
  const s=await this.settings(agent);if(!s.voice_id||!s.connection_id)return;
  try{const c=await this.connections.findById(String(s.connection_id));if(!c||!c.keyRef||!c.enabled||!['elevenlabs','fish-audio'].includes(c.provider))return;
   const owner=await new UserAccountRepository(this.db).getPrimary();
   const prefs=owner?(await this.db.execute(sql`SELECT data FROM user_preferences WHERE user_id=${owner.id}`)).rows[0]?.data as {tts_models?:Record<string,string>}|undefined:undefined;
   const allowed=c.provider==='elevenlabs'?ELEVEN_MODELS:['s2.1-pro','s2.1-pro-free','s2-pro','s1','drama-3'];
   const selected=prefs?.tts_models?.[c.id];
   return{provider:c.provider as VoiceConfig['provider'],connection_id:c.id,key_ref:c.keyRef,base_url:c.baseUrl!,voice_id:String(s.voice_id),synthesis_version:1,format:'mp3',sample_rate:44100,bitrate:128,model:selected&&(allowed as readonly string[]).includes(selected)?selected:allowed[0]!};
  }catch{return;}
 }
 /** Same transaction as durable assistant text. No provider network call occurs here. */
 async write(db:DbClient,generation:string,message:string,snapshot:RuntimeSnapshot,delta:string,final=false){
  const old=(await db.execute(sql`SELECT raw_text,plain_text,config FROM voice_message_v1 WHERE message_id=${message} FOR UPDATE`)).rows[0];
  const state=old?.config as {parser_overflow?:boolean;tail?:string}|undefined;
  const raw=final?delta:String(state?.parser_overflow?state.tail??'':old?.raw_text??'')+delta;
  if(state?.parser_overflow||raw.length>262144){
   // Keep bounded parser state; the complete human-readable content remains on the original message.
   const suffix=!final?['[voice]','[/voice]'].flatMap(t=>Array.from({length:t.length-1},(_,i)=>t.slice(0,i+1))).filter(t=>raw.endsWith(t)).sort((a,b)=>b.length-a.length)[0]??'':'';
   const visible=suffix?raw.slice(0,-suffix.length):raw;
   const content=state?.parser_overflow&&!final?String(old?.plain_text??'')+visible.replace(/\[\/?voice\]/g,''):parseVoice(visible,true,false).content;
   const segments:VoiceSegment[]=content?[{index:0,kind:'text',text:content}]:[];
   await db.execute(sql`INSERT INTO voice_message_v1(message_id,generation_id,raw_text,plain_text,segments,config,final) VALUES(${message},${generation},'',${content},${JSON.stringify(segments)}::jsonb,${JSON.stringify({parser_overflow:true,tail:suffix})}::jsonb,${final}) ON CONFLICT(message_id) DO UPDATE SET raw_text='',plain_text=excluded.plain_text,segments=excluded.segments,config=excluded.config,final=excluded.final,updated_at=now()`);
   const before=String(old?.plain_text??'');return{content,segments,delta:content.startsWith(before)?content.slice(before.length):''};
  }
  const config=this.options.enabled===false?undefined:snapshot.voice;
  const parsed=parseVoice(raw,final,!!config&&raw.length<=262144,this.limits.maxChars,this.limits.maxSegments);
  await db.execute(sql`INSERT INTO voice_message_v1(message_id,generation_id,raw_text,plain_text,segments,config,final) VALUES(${message},${generation},${raw},${parsed.content},'[]',${config?JSON.stringify(config):null}::jsonb,${final}) ON CONFLICT(message_id) DO UPDATE SET raw_text=excluded.raw_text,plain_text=excluded.plain_text,final=excluded.final,updated_at=now()`);
  let used=Number((await db.execute(sql`SELECT count(*) n FROM voice_job_v1 j JOIN voice_message_v1 v ON v.message_id=j.message_id WHERE v.generation_id=${generation}`)).rows[0]?.n??0);
  for(const segment of parsed.segments){if(segment.kind!=='voice'||!config)continue;
   const id=digest([message,segment.index,segment.text,config]);segment.id=id;
   const existing=(await db.execute(sql`SELECT status,duration_ms FROM voice_job_v1 WHERE id=${id}`)).rows[0];
   if(!existing){if(used>=this.limits.maxSegments){segment.kind='text';delete segment.status;continue;}
    await db.execute(sql`INSERT INTO voice_job_v1(id,message_id,segment_index,source_text,config) VALUES(${id},${message},${segment.index},${segment.text},${JSON.stringify(config)}::jsonb) ON CONFLICT DO NOTHING`);used++;
   }
   segment.status=(existing?.status??'pending')as VoiceSegment['status'];if(existing?.duration_ms)segment.duration_ms=Number(existing.duration_ms);
   if(segment.status==='ready')segment.content_url='/api/v1/voice-media/'+id;
  }
  await db.execute(sql`UPDATE voice_message_v1 SET segments=${JSON.stringify(parsed.segments)}::jsonb WHERE message_id=${message}`);
  const before=String(old?.plain_text??'');return{...parsed,delta:parsed.content.startsWith(before)?parsed.content.slice(before.length):''};
 }
 async views(ids:string[]){
  if(!ids.length)return new Map<string,VoiceSegment[]>();
  const rows=(await this.db.execute(sql`SELECT v.message_id,v.segments FROM voice_message_v1 v JOIN message m ON m.id=v.message_id WHERE v.message_id IN (${sql.join(ids.map(id=>sql`${id}`),sql`,`)}) AND m.deleted_at IS NULL AND NOT m.hidden AND m.content=v.plain_text AND EXISTS(SELECT 1 FROM conversation c WHERE c.id=m.conversation_id AND c.deleted_at IS NULL)`)).rows;
  return new Map(rows.map(r=>[String(r.message_id),(r.segments as VoiceSegment[]).map(s=>this.options.enabled===false&&s.kind==='voice'&&s.status!=='ready'?{...s,status:'failed' as const}:s)]));
 }
 start(){if(this.timer||this.options.enabled===false)return;this.timer=setInterval(()=>{if(!this.busy)this.pending=this.tick().catch(()=>{});},500);this.timer.unref();}
 async close(){if(this.timer)clearInterval(this.timer);for(const c of this.active)c.abort();await this.pending;}
 async tick(){if(this.busy||this.options.enabled===false)return;this.busy=true;try{
  // An uncertain previous paid request is never automatically issued again.
  if(Date.now()-this.lastCleanup>3600000){await this.cleanup();this.lastCleanup=Date.now();}
  const cancelled=(await this.db.execute(sql`UPDATE voice_job_v1 j SET status='failed',error_code='tts_cancelled',finished_at=now() FROM voice_message_v1 v,generation g WHERE j.message_id=v.message_id AND g.id=v.generation_id AND j.status='pending' AND g.status IN ('aborted','failed') RETURNING j.message_id`)).rows;
  for(const row of cancelled)await this.refresh(String(row.message_id));
  const expired=(await this.db.execute(sql`UPDATE voice_job_v1 SET status='failed',error_code='tts_outcome_unknown',finished_at=now() WHERE status='processing' AND claimed_at<now()-interval '2 minutes' RETURNING message_id`)).rows;
  for(const row of expired)await this.refresh(String(row.message_id));
  await Promise.all(Array.from({length:this.limits.concurrency},()=>this.runOne()));
 }finally{this.busy=false;}}
 private async runOne(){
  const job=await this.db.transaction(async db=>{
   // Single quota reservation lock across instances, only held for short metadata queries.
   await db.execute(sql`SELECT pg_advisory_xact_lock(86239411)`);
   const r=(await db.execute(sql`SELECT j.* FROM voice_job_v1 j JOIN voice_message_v1 v ON v.message_id=j.message_id JOIN message m ON m.id=j.message_id JOIN generation g ON g.id=v.generation_id JOIN conversation c ON c.id=m.conversation_id LEFT JOIN wakeup_run_v1 w ON w.id=g.runtime_snapshot#>>'{wakeup,runId}' WHERE j.status='pending' AND m.deleted_at IS NULL AND NOT m.hidden AND c.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM sync_tombstone WHERE entity_type='agent' AND entity_id=c.agent_id) AND m.content=v.plain_text AND EXISTS(SELECT 1 FROM jsonb_array_elements(v.segments) seg WHERE seg->>'id'=j.id AND seg->>'kind'='voice') AND g.status NOT IN ('aborted','failed') AND (NOT (g.runtime_snapshot ? 'wakeup') OR w.decision='send' AND NOT w.cancel_requested) ORDER BY j.created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1`)).rows[0]as unknown as Job|undefined;
   if(!r)return;
   const quota=(await db.execute(sql`SELECT count(*) FILTER(WHERE status='processing') running,coalesce(sum(CASE WHEN status='processing' THEN ${this.limits.maxBytes} ELSE size_bytes END),0) bytes,coalesce(sum(CASE WHEN claimed_at>=date_trunc('day',now()) THEN length(source_text) ELSE 0 END),0) chars FROM voice_job_v1 WHERE status IN ('processing','ready','failed')`)).rows[0]!;
   if(Number(quota.running)>=this.limits.concurrency)return;
   const exceeded=Number(quota.bytes)+this.limits.maxBytes>this.limits.storageBytes||Number(quota.chars)+Array.from(r.source_text).length>this.limits.dailyChars;
   await db.execute(sql`UPDATE voice_job_v1 SET status=${exceeded?'failed':'processing'},claimed_at=now(),error_code=${exceeded?'tts_quota_exceeded':null} WHERE id=${r.id}`);
   return{...r,status:exceeded?'failed':'processing'};
  });
  if(!job)return;
  if(job.status==='failed'){await this.refresh(job.message_id);return;}
  await this.refresh(job.message_id);
  const file=path.join(this.directory,job.id+'.mp3'),temporary=file+'.tmp';
  const controller=new AbortController();this.active.add(controller);
  // Cancellation is scoped to the original Generation/source, never the currently open chat.
  let checking=false;const checkSource=async()=>{if(checking)return;checking=true;try{const r=(await this.db.execute(sql`SELECT g.status,m.deleted_at,m.content,v.plain_text FROM voice_message_v1 v JOIN generation g ON g.id=v.generation_id JOIN message m ON m.id=v.message_id WHERE m.id=${job.message_id}`)).rows[0];if(!r||r.deleted_at||r.content!==r.plain_text||['aborted','failed'].includes(String(r.status)))controller.abort();}catch{controller.abort();}finally{checking=false;}};
  const cancellation=setInterval(()=>{void checkSource();},500);
  try{
   await checkSource();if(controller.signal.aborted)throw Error('tts_cancelled');
   const key=await this.connections.resolveApiKeyByRefOrThrow(job.config.key_ref);
   const result=await synthesize(job.config,job.source_text,key,{fetchImpl:this.options.fetchImpl,socketFactory:this.options.socketFactory,signal:controller.signal,maxBytes:this.limits.maxBytes,timeoutMs:this.limits.timeoutMs});
   if(controller.signal.aborted)throw Error('tts_cancelled');
   await mkdir(this.directory,{recursive:true,mode:0o700});await writeFile(temporary,result.audio,{mode:0o600});await rename(temporary,file);
   const changed=await this.db.execute(sql`UPDATE voice_job_v1 SET status='ready',duration_ms=${result.durationMs},size_bytes=${result.audio.length},finished_at=now() WHERE id=${job.id} AND status='processing' RETURNING id`);
   if(!changed.rows.length)await unlink(file).catch(()=>{});
  }catch(error){await unlink(temporary).catch(()=>{});const code=error instanceof Error&&/^tts_[a-z0-9_]+$/.test(error.message)?error.message:'tts_unavailable';await this.db.execute(sql`UPDATE voice_job_v1 SET status='failed',error_code=${code},finished_at=now() WHERE id=${job.id} AND status='processing'`);}
  finally{clearInterval(cancellation);this.active.delete(controller);}
  await this.refresh(job.message_id);
 }
 private async refresh(message:string){
  await this.db.transaction(async db=>{
   const row=(await db.execute(sql`SELECT segments FROM voice_message_v1 WHERE message_id=${message} FOR UPDATE`)).rows[0];if(!row)return;
   const jobs=(await db.execute(sql`SELECT id,status,duration_ms FROM voice_job_v1 WHERE message_id=${message}`)).rows;
   const segments=(row.segments as VoiceSegment[]).map(s=>{const j=jobs.find(j=>j.id===s.id);return j?{...s,status:j.status,duration_ms:j.duration_ms??undefined,content_url:j.status==='ready'?'/api/v1/voice-media/'+j.id:undefined}:s;});
   await db.execute(sql`UPDATE voice_message_v1 SET segments=${JSON.stringify(segments)}::jsonb WHERE message_id=${message}`);
  });this.notify();
 }
 async cleanup(){
  const invalid=(await this.db.execute(sql`UPDATE voice_job_v1 j SET status='failed',error_code='tts_source_unavailable',finished_at=now() FROM voice_message_v1 v,message m,generation g WHERE j.message_id=v.message_id AND m.id=v.message_id AND g.id=v.generation_id AND j.status='pending' AND (g.status IN ('aborted','failed') OR m.deleted_at IS NOT NULL OR m.content<>v.plain_text OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(v.segments) x WHERE x->>'id'=j.id) OR g.status IN ('failed','aborted','completed') AND m.hidden) RETURNING j.message_id`)).rows;
  for(const row of invalid)await this.refresh(String(row.message_id));
  const stale=(await this.db.execute(sql`SELECT j.id,j.message_id FROM voice_job_v1 j JOIN voice_message_v1 v ON v.message_id=j.message_id JOIN message m ON m.id=j.message_id WHERE j.status<>'processing' AND j.size_bytes>0 AND (m.deleted_at<now()-interval '7 days' OR m.content<>v.plain_text AND v.updated_at<now()-interval '7 days') LIMIT 200`)).rows;
  for(const row of stale){await unlink(path.join(this.directory,String(row.id)+'.mp3')).catch(()=>{});await this.db.execute(sql`UPDATE voice_job_v1 SET status='failed',size_bytes=0,error_code='tts_cache_cleared' WHERE id=${String(row.id)}`);await this.refresh(String(row.message_id));}
  const files=await readdir(this.directory,{withFileTypes:true}).catch(()=>[]);
  for(const entry of files.slice(0,500)){if(!entry.isFile()||!/^([a-f0-9]{64})\.mp3(?:\.tmp)?$/.test(entry.name))continue;const file=path.join(this.directory,entry.name),info=await stat(file);if(info.mtimeMs>Date.now()-86400000)continue;const id=entry.name.slice(0,64);if(!(await this.db.execute(sql`SELECT id FROM voice_job_v1 WHERE id=${id}`)).rows.length)await unlink(file).catch(()=>{});}
 }
 async media(id:string){
  if(!/^[a-f0-9]{64}$/.test(id))fail('not_found','语音不存在');
  const row=(await this.db.execute(sql`SELECT j.id FROM voice_job_v1 j JOIN voice_message_v1 v ON v.message_id=j.message_id JOIN message m ON m.id=j.message_id JOIN conversation c ON c.id=m.conversation_id WHERE j.id=${id} AND j.status='ready' AND m.content=v.plain_text AND EXISTS(SELECT 1 FROM jsonb_array_elements(v.segments) seg WHERE seg->>'id'=j.id) AND NOT m.hidden AND m.deleted_at IS NULL AND c.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM sync_tombstone WHERE entity_type='agent' AND entity_id=c.agent_id)`)).rows[0];if(!row)fail('not_found','语音不存在');
  return readFile(path.join(this.directory,id+'.mp3'));
 }
}
