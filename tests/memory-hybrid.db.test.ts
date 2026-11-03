import{beforeAll,beforeEach,afterAll,it,expect,vi}from'vitest';
import{readFileSync,writeFileSync}from'node:fs';
import{PgDialect}from'drizzle-orm/pg-core';
import{fitDeduplicatedRecall}from'../src/context/recall-dedup.js';
import{ContextAssembler}from'../src/context/assembler.js';
import{TriggerSelector}from'../src/context/trigger-selector.js';
import{HistoryBuilder}from'../src/context/history.js';
import{GenerationMessageLinkRepository}from'../src/repository/index.js';
import{hybridHistoryEvidenceQuery}from'../src/memory-retrieval/hybrid.js';import{mkdtemp,rm}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,AgentProfileRepository,RuntimeConfigRepository,ProviderConnectionRepository,ConversationRepository,MessageRepository,GenerationRepository,UserAccountRepository,DeviceSessionRepository,ExternalRuntimeConfigRepository}from'../src/repository/index.js';
import{InMemorySecretStore}from'../src/secret/SecretStore.js';import{ManagedMemoryService}from'../src/managed-memory/service.js';import{MemoryRetrievalService}from'../src/memory-retrieval/service.js';import{MemoryRetrievalWorker}from'../src/memory-retrieval/worker.js';import{HybridRecallService}from'../src/memory-retrieval/hybrid.js';
import{buildApp}from'../src/server/app.js';import{loadConfig}from'../src/config/load.js';import{DeviceSessionService}from'../src/auth/device-session.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';import{ExternalRuntimeChatRuntime}from'../src/runtime/external-adapter-runtime.js';import{CcSessionCoordinator}from'../src/cc-worker/session-coordinator.js';import{TransactionManager}from'../src/db/db.js';import type{RuntimeSnapshot}from'../src/chat/types.js';import{ulid}from'../src/types/ulid.js';
let t:TestDb,a:string,cid:string,m:ManagedMemoryService,s:MemoryRetrievalService,h:HybridRecallService,w:MemoryRetrievalWorker,calls:string[],mode:'ok'|'429'|'hang',onQuery:(()=>Promise<void>)|undefined;
const secret=new InMemorySecretStore(Buffer.alloc(32,42).toString('base64'));
const embed:typeof fetch=async(_url,init)=>{const input=JSON.parse(String(init?.body)).input as string;calls.push(input);await onQuery?.();if(mode==='429')return Response.json({error:{message:'fictional private error'}},{status:429});if(mode==='hang')return new Promise((_resolve,reject)=>{init?.signal?.addEventListener('abort',()=>reject(new Error('fixture abort')),{once:true});});return Response.json({data:[{index:0,embedding:input.includes('无关')?[0,1,0]:[1,0,0]}],usage:{total_tokens:8}});};
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2; ALTER TABLE memory_append_v03 ENABLE TRIGGER memory_vector_append_v2');});
afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();mode='ok';onQuery=undefined;calls=[];a=(await new ActorRepository(t.db).create({slug:'fictional-hybrid',name:'虚构混合伙伴'})).id;await new AgentProfileRepository(t.db).upsert({agentId:a,systemPrompt:'fictional stable persona',userManaged:{configuration_state:'ready'}});const connection=await new ProviderConnectionRepository(t.db).create({provider:'openai-compatible',name:'虚构Embedding',baseUrl:'https://fictional.example/v1',keyRef:'fictional-hybrid-key',apiKeyCiphertext:Buffer.from(await secret.encrypt('fictional-secret'))});await new RuntimeConfigRepository(t.db).create({agentId:a,runtimeType:'openai-compatible',providerConnectionId:connection.id,model:'fictional-chat',params:{context_window_tokens:65536},capabilities:{tools:true}});cid=(await new ConversationRepository(t.db).create({agentId:a,title:'虚构聊天'})).id;m=new ManagedMemoryService(t.db);await m.saveSettings(a,{memory:'managed',tools:{}});s=new MemoryRetrievalService(t.db,secret,embed);h=new HybridRecallService(s);w=new MemoryRetrievalWorker(s);await s.saveModel('embedding',{connection_id:connection.id,model:'fictional-vector'},0);await s.verify(true);await configure();});
async function configure(consents={index:true,query:true},mode:'off'|'shadow'|'active'='active'){const cfg=await s.config(a);return s.save(a,{version:cfg.version,mode,consents,daily_tokens:100000,daily_requests:100});}
async function memory(content='害怕重要对象离开，虚构记录',keywords=['灯塔']){return await m.mutate(a,'create',{section:'DAILY',title:'虚构重要记忆',content,keywords,read_policy:'RECALL'})as{id:string;version:number};}
async function message(content='担心以后见不到'){const repo=new MessageRepository(t.db);return repo.create({conversationId:cid,conversationSeq:await repo.nextConversationSeq(cid),authorKind:'user',role:'user',content,status:'complete'});}
async function recall(id:string,plan:Awaited<ReturnType<HybridRecallService['prepare']>>){return t.db.transaction(async db=>{await db.execute((await import('drizzle-orm')).sql`SELECT id FROM ai_actor WHERE id=${a} FOR UPDATE`);return h.recall({agentId:a,conversationId:cid,triggerText:(await new MessageRepository(db).findById(id))!.content,toolDeclarations:[],modeConfig:{},includeAlways:true,fullAlways:true},plan,db,[id],[id]);});}
it('semantic-only vector candidates enter the frozen recall pool while unrelated vectors and other agents do not',async()=>{const wanted=await memory();await memory('无关的虚构菜谱',['无关']);const other=(await new ActorRepository(t.db).create({slug:'fictional-vector-other',name:'虚构另一伙伴'})).id;await m.saveSettings(other,{memory:'managed',tools:{}});await s.save(other,{version:0,mode:'active',consents:{index:true,query:false},daily_tokens:100000,daily_requests:100});await m.mutate(other,'create',{section:'DAILY',title:'另一个伙伴的虚构私有记录',content:'害怕重要对象离开',keywords:['另一个伙伴'],read_policy:'RECALL'});await w.indexOne();await w.indexOne();await w.indexOne();const msg=await message(),plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});expect(plan?.vectors.map(v=>v.memory_id)).toEqual([wanted.id]);const r=await recall(msg.id,plan);expect(r.items.some(i=>i.id===wanted.id)).toBe(true);expect(r.retrieval).toMatchObject({reason:'hybrid',keywordCount:0,vectorCount:1});});
it.each(['429','hang'] as const)('Embedding %s safely falls back to keywords without throwing or retrying',async failure=>{const item=await memory();const msg=await message('灯塔');mode=failure;const n=calls.length,start=Date.now();const plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});const r=await recall(msg.id,plan);expect(calls.length-n).toBe(1);expect(Date.now()-start).toBeLessThan(3000);expect(r.items.some(i=>i.id===item.id)).toBe(true);expect(r.retrieval?.reason).toContain(failure==='429'?'429':'timeout');});
it('query consent is independent, missing vectors degrade and off/shadow do not prefetch ordinary chats',async()=>{await memory();const msg=await message('灯塔'),n=calls.length;await configure({index:true,query:false});expect((await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]}))?.reason).toBe('query_not_authorized');expect(calls).toHaveLength(n);await configure();await t.pool.query('ALTER TABLE memory_embedding_value_v2 RENAME TO fictional_disabled_vector');try{const p=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});expect(p?.reason).toBe('vector_unavailable');expect((await recall(msg.id,p)).items.some(i=>i.policy==='RECALL')).toBe(true);}finally{await t.pool.query('ALTER TABLE fictional_disabled_vector RENAME TO memory_embedding_value_v2');}for(const mode of['shadow','off']as const){await configure({index:true,query:true},mode);expect(await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]})).toBeUndefined();}expect(calls).toHaveLength(n);});
it('memory change, query edit and consent revocation between prefetch and commit reject stale vector inputs',async()=>{const item=await memory();await w.indexOne();const msg=await message();const plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});await m.mutate(a,'update',{id:item.id,expected_version:1,content:'新版本虚构正文'});expect((await recall(msg.id,plan)).items.some(i=>i.id===item.id)).toBe(false);await new MessageRepository(t.db).update(msg.id,{content:'新用户表达 灯塔',editedAt:new Date()});expect((await recall(msg.id,plan)).retrieval?.reason).toBe('query_plan_changed');await configure({index:true,query:false});const fresh=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});expect((await recall(msg.id,fresh)).retrieval?.reason).toBe('query_not_authorized');});
it('preflight never holds agent/conversation locks during private query HTTP',async()=>{await memory();const msg=await message();let modified=false;onQuery=async()=>{onQuery=undefined;const client=await t.pool.connect();try{await client.query('BEGIN');await client.query("SET LOCAL lock_timeout='500ms'");await client.query('UPDATE conversation SET title=$1 WHERE id=$2',['可并发修改',cid]);await client.query('UPDATE ai_actor SET name=$1 WHERE id=$2',['虚构新名字',a]);await client.query('COMMIT');modified=true;}finally{await client.query('ROLLBACK');client.release();}};await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});expect(modified).toBe(true);});
it('explicit id/title and person aliases survive keyword fallback with versioned social evidence',async()=>{const x=await memory();const person=await m.social(a,'person_create',{name:'虚构蓝莓',aliases:['莓莓'],first_impression:'fictional'})as{id:string};await configure({index:true,query:false});const msg=await message('莓莓 '+x.id),r=await recall(msg.id,await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]}));expect(r.items.some(i=>i.id===x.id)).toBe(true);expect(r.items.find(i=>i.id===person.id)?.memoryVersion).toBe(1);});

it.each(['api','claude']as const)('five actual %s lifecycle turns retain ALWAYS, dedup, retry safety and the current Epoch only',async runtime=>{
 const user=await new UserAccountRepository(t.db).create({username:'fictional-hybrid-owner',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(t.db)).issue(user.id,{})).token;
 for(let n=0;n<7;n++)await m.mutate(a,'create',{section:'DAILY',title:'虚构常驻'+n,content:'fictional-always-'+n,read_policy:'ALWAYS'});
 const item=await memory();await w.indexOne();const wires:unknown[]=[],coordinator=new CcSessionCoordinator(new TransactionManager(t.db));let round=0,session='fictional-native-0';
 const registry=new RuntimeRegistry().register('openai-compatible',snapshot=>new OpenRouterRuntime({params:(snapshot as RuntimeSnapshot).params,baseUrl:'https://fixture.invalid/v1',apiKey:'fictional',runtimeIdentity:'openai-compatible',fetchImpl:async(_url,init)=>{wires.push(JSON.parse(String(init?.body)));return new Response('data: '+JSON.stringify({choices:[{delta:{content:'fictional answer'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}}));
 if(runtime==='claude'){
  const ext=await new ExternalRuntimeConfigRepository(t.db).create({name:'fictional-worker',baseUrl:'http://127.0.0.1:9',authTokenRef:'fictional'});await new RuntimeConfigRepository(t.db).update((await new RuntimeConfigRepository(t.db).findByAgent(a))!.id,{runtimeType:'external',providerConnectionId:null,externalRuntimeConfigId:ext.id,model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{tools:true}});
  registry.register('external',()=>new ExternalRuntimeChatRuntime({baseUrl:'http://fixture.invalid',serviceToken:'fictional',onControl:async e=>{if(e.type==='session.captured')await coordinator.capture(e.generationId,e.sessionId);else if(e.type==='terminal')await coordinator.finish(e.generationId,e.status);},fetchImpl:async(_url,init)=>{const wire=JSON.parse(String(init?.body));wires.push(wire);round++;if(wire.params.cc_session.mode!=='resume')session='fictional-native-'+round;const frame=(type:string,data:unknown)=>`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;return new Response(frame('started',{cc_session_id:session})+frame('message.started',{external_message_id:'a-'+round,seq_in_generation:1})+frame('text.delta',{external_message_id:'a-'+round,delta:'fictional answer'})+frame('message.completed',{external_message_id:'a-'+round,content:'fictional answer',role:'assistant',seq:1})+frame('done',{external_message_ids:['a-'+round],usage:{}}),{headers:{'content-type':'text/event-stream'}});}}));
 }
 const dir=await mkdtemp('/tmp/yanlan-hybrid-chat-');const app=buildApp({db:t.db,logger:false,secretStore:secret,memoryEmbeddingFetch:embed,runtimeRegistry:registry,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});
 const request=async(path:string,payload:unknown,key=ulid())=>{const r=await app.inject({method:'POST',url:'/api/v1'+path,headers:{cookie,'idempotency-key':key},payload:payload as never});expect(r.statusCode,r.body).toBeLessThan(400);return r.json();};
 const generate=async(text:string)=>{const msg=(await request('/conversations/'+cid+'/messages',{content:text})).message,key=ulid(),path='/conversations/'+cid+'/generations',body={message_ids:[msg.id]},r=await request(path,body,key),id=r.generation.generation_id;await expect.poll(async()=>(await new GenerationRepository(t.db).findById(id))?.status,{timeout:10000}).toBe('completed');const before=calls.length;expect((await request(path,body,key)).generation.generation_id).toBe(id);expect(calls).toHaveLength(before);return(await new GenerationRepository(t.db).findById(id))!;};
 try{
  const first=await generate('担心以后见不到');const one=(first.runtimeSnapshot as RuntimeSnapshot).memory_recall!;expect(one.items.filter(i=>i.policy==='ALWAYS').length).toBeGreaterThan(4);expect(one.items.some(i=>i.id===item.id),JSON.stringify({retrieval:one.retrieval,calls:calls.length})).toBe(true);expect(JSON.stringify(wires[0])).toContain('害怕重要对象离开');
  const second=await generate('然后呢？');expect((second.runtimeSnapshot as RuntimeSnapshot).memory_recall!.items.some(i=>i.id===item.id)).toBe(false);expect((second.runtimeSnapshot as RuntimeSnapshot).memory_recall!.deduplicatedCount).toBeGreaterThan(0);
  await m.mutate(a,'update',{id:item.id,expected_version:1,content:'害怕重要对象离开，新的虚构版本'});await w.indexOne();const third=await generate('担心以后见不到');expect((third.runtimeSnapshot as RuntimeSnapshot).memory_recall!.items.find(i=>i.id===item.id)?.memoryVersion).toBe(2);await generate('然后呢？');
  if(runtime==='claude')expect(wires.slice(0,4).map(w=>(w as {params:{cc_session:{mode:string}}}).params.cc_session.mode)).toEqual(['new','resume','resume','resume']);
  if(runtime==='claude'){
   const source=cid,sourceSession=(wires.at(-1)as {params:{cc_session:{requestedSessionId:string}}}).params.cc_session.requestedSessionId;
   cid=(await request('/conversations',{agent_id:a,forked_from_conversation_id:source})).conversation.id;
   const forked=await generate('担心以后见不到');expect((wires.at(-1)as {params:{cc_session:{mode:string}}}).params.cc_session.mode).toBe('fork');expect((forked.runtimeSnapshot as RuntimeSnapshot).memory_recall!.deduplicatedCount).toBeGreaterThan(0);
   expect((await t.pool.query('SELECT cc_session_id FROM cc_session_binding WHERE conversation_id=$1',[cid])).rows[0].cc_session_id).not.toBe(sourceSession);cid=source;
  }
  const boundary=(await t.pool.query('SELECT max(conversation_seq) n FROM message WHERE conversation_id=$1',[cid])).rows[0].n,task=ulid(),epoch=ulid();await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES($1,$2,$3,'auto','completed','rotated',$4,'{}')",[task,a,cid,'fictional-hybrid']);await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,$3,'[]','[]',$4)",[epoch,cid,boundary,task]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[epoch,cid]);
  const fifth=await generate('担心以后见不到');expect((fifth.runtimeSnapshot as RuntimeSnapshot).memory_recall!.items.some(i=>i.id===item.id)).toBe(true);if(runtime==='claude')expect((wires.at(-1)as {params:{cc_session:{mode:string}}}).params.cc_session.mode).toBe('new');
  const count=calls.length;
  if(runtime==='api'){const retried=await request('/generations/'+fifth.id+'/retry',{});await expect.poll(async()=>(await new GenerationRepository(t.db).findById(retried.generation.generation_id))?.status,{timeout:10000}).toBe('completed');expect((await new GenerationRepository(t.db).findById(retried.generation.generation_id))?.runtimeSnapshot.memory_recall).toEqual(fifth.runtimeSnapshot.memory_recall);}
  else{const rejected=await app.inject({method:'POST',url:'/api/v1/generations/'+fifth.id+'/retry',headers:{cookie},payload:{}});expect(rejected.statusCode).toBe(409);}
  expect(calls).toHaveLength(count);
  if(runtime==='api'){
   const state=(await app.inject({method:'GET',url:'/api/v1/conversations/'+cid+'/last-turn',headers:{cookie}})).json();
   const edit=await request('/conversations/'+cid+'/last-turn/generate',{message_id:state.message_id,expected_content:state.content,expected_version:state.version,content:'换种说法，担心以后见不到'});
   await expect.poll(async()=>(await new GenerationRepository(t.db).findById(edit.generation.generation_id))?.status,{timeout:10000}).toBe('completed');
   const edited=(await new GenerationRepository(t.db).findById(edit.generation.generation_id))!.runtimeSnapshot as RuntimeSnapshot;
   expect(edited.memory_recall?.retrieval?.reason).toBe('hybrid');expect(edited.memory_recall?.query).toContain('换种说法');
  }
  const dto=await app.inject({method:'GET',url:'/api/v1/generations/'+first.id,headers:{cookie}});expect(dto.statusCode).toBe(200);expect(dto.body).not.toContain('害怕重要对象离开');expect(dto.json().generation.runtime_snapshot.memory_recall.query).toBeNull();
 }finally{await app.close();await rm(dir,{recursive:true,force:true});vi.restoreAllMocks();}
},60000);
it('an edit during key resolution is observed at the last outbound check, without sending stale prose',async()=>{
 const msg=await message('虚构旧消息 灯塔'),before=calls.length,decrypt=secret.decrypt.bind(secret);
 const spy=vi.spyOn(secret,'decrypt').mockImplementationOnce(async cipher=>{await new MessageRepository(t.db).update(msg.id,{content:'虚构新消息',editedAt:new Date()});return decrypt(cipher);});
 try{const plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});expect(plan?.reason).toBe('query_plan_changed');expect(calls).toHaveLength(before);}finally{spy.mockRestore();}
});
it('the existing epoch/ownership, revoked config and missing-index checks prevent cross-conversation reuse',async()=>{
 const item=await memory();await w.indexOne();const msg=await message(),plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});const other=(await new ActorRepository(t.db).create({slug:'fictional-other-hybrid',name:'虚构另一伙伴'})).id;const otherConv=(await new ConversationRepository(t.db).create({agentId:other})).id;
 const noContext=await h.prepare({conversationId:otherConv});expect(noContext).toBeUndefined();await configure({index:true,query:true},'off');const r=await recall(msg.id,plan);expect(r.retrieval).toBeUndefined();expect(r.items.some(i=>i.id===item.id)).toBe(false);
});

it('no relevant vector or keyword result is a valid empty recall, never padded with an unrelated memory',async()=>{
 await memory('无关的虚构日常',['无关']);await w.indexOne();const msg=await message();const result=await recall(msg.id,await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]}));expect(result.items.filter(i=>i.policy==='RECALL')).toEqual([]);expect(result.retrieval?.candidateCount).toBe(0);
});


it('long-chat preflight: 500/2000/5000 linked rounds, exact history invalidation and no deadline fallback',async()=>{
 const runtime=(await new RuntimeConfigRepository(t.db).findByAgent(a))!,results:Array<{rounds:number;messages:number;samples:number;preflight_ms:{p50:number;p95:number;max:number};history_key_ms:{p50:number;p95:number};explain:unknown}>=[];
 for(const count of[500,2000,5000]){
  const base='fictional-perf-'+count;
  // Separate Conversations: each contains real causal user -> Generation -> assistant links and selections.
  cid=(await new ConversationRepository(t.db).create({agentId:a,title:base})).id;
  await t.pool.query(`INSERT INTO message(id,conversation_id,conversation_seq,author_kind,role,content,status,created_at)
   SELECT $1||'-m-'||n,$2,n,CASE WHEN n%2=1 THEN 'user' ELSE 'ai' END,CASE WHEN n%2=1 THEN 'user' ELSE 'assistant' END,
   '虚构性能资料 '||n,'complete',timestamp '2026-01-01'+n*interval '1 second' FROM generate_series(1,$3::integer*2)n`,[base,cid,count]);
  await t.pool.query(`INSERT INTO generation(id,conversation_id,agent_id,runtime_config_id,runtime_snapshot,system_prompt_snapshot,status,finished_at,created_at)
   SELECT $1||'-g-'||n,$2,$3,$4,'{"runtime_type":"openai-compatible"}','fictional','completed',timestamp '2026-01-01'+n*interval '2 seconds',timestamp '2026-01-01'+n*interval '2 seconds' FROM generate_series(1,$5::integer)n`,[base,cid,a,runtime.id,count]);
  await t.pool.query(`INSERT INTO generation_message_link(id,generation_id,message_id,direction,seq_in_generation,is_trigger,role_snapshot,content_snapshot)
   SELECT $1||'-l-'||m.conversation_seq,$1||'-g-'||((m.conversation_seq+1)/2),m.id,CASE WHEN m.role='user' THEN 'input' ELSE 'output' END,1,m.role='user',m.role,m.content FROM message m WHERE conversation_id=$2`,[base,cid]);
  await t.pool.query(`INSERT INTO chat_turn_selection(message_id,generation_id,version) SELECT $1||'-m-'||(n*2-1),$1||'-g-'||n,1 FROM generate_series(1,$2::integer)n`,[base,count]);
  await t.pool.query('ANALYZE generation');await t.pool.query('ANALYZE message');await t.pool.query('ANALYZE chat_turn_selection');
  const msg=await message('虚构性能查询 灯塔'),input={conversationId:cid,triggerMessageIds:[msg.id]};
  const times:number[]=[],hashTimes:number[]=[];let plan:Awaited<ReturnType<HybridRecallService['prepare']>>;
  for(let n=0;n<12;n++){const tick=performance.now();await t.db.execute(hybridHistoryEvidenceQuery(cid));hashTimes.push(performance.now()-tick);const start=performance.now();plan=await h.prepare(input);times.push(performance.now()-start);expect(plan?.reason).toBe('hybrid');}
  const q=new PgDialect().sqlToQuery(hybridHistoryEvidenceQuery(cid));
  const explain=(await t.pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+q.sql,q.params)).rows[0]['QUERY PLAN'][0];
  const percentile=(xs:number[],fraction:number)=>Number([...xs].sort((a,b)=>a-b)[Math.floor((xs.length-1)*fraction)]!.toFixed(2));
  results.push({rounds:count,messages:count*2,samples:times.length,preflight_ms:{p50:percentile(times,.5),p95:percentile(times,.95),max:Math.max(...times)},history_key_ms:{p50:percentile(hashTimes,.5),p95:percentile(hashTimes,.95)},explain});
  // Changes anywhere in history remain observable, not just the newest four sources.
  const key=async()=>JSON.stringify((await t.db.execute(hybridHistoryEvidenceQuery(cid))).rows[0]);
  let before=await key();await t.pool.query("UPDATE generation SET status='failed' WHERE id=$1",[base+'-g-1']);expect(await key()).not.toBe(before);
  expect((await recall(msg.id,plan!)).retrieval?.reason).toBe('query_plan_changed');
  plan=await h.prepare(input);before=await key();await t.pool.query('UPDATE chat_turn_selection SET version=version+1 WHERE message_id=$1',[base+'-m-1']);expect(await key()).not.toBe(before);
  expect((await recall(msg.id,plan)).retrieval?.reason).toBe('query_plan_changed');
  expect(Math.max(...times)).toBeLessThan(800);
 }
 if(process.env.HYBRID_PERF_REPORT)writeFileSync(process.env.HYBRID_PERF_REPORT,JSON.stringify({fixture:'isolated fictional causal rounds; mock Embedding only',results},null,2)+'\n');
 console.info('hybrid preflight benchmark',JSON.stringify(results.map(({rounds,preflight_ms,history_key_ms})=>({rounds,preflight_ms,history_key_ms}))));
},60000);


it('partial delivery survives database snapshot serialization and actual HistoryBuilder replay',async()=>{
 const mem=await memory('虚构长记忆🐱\n'.repeat(1000),['灯塔']);
 const firstUser=await message('灯塔'),plan=await h.prepare({conversationId:cid,triggerMessageIds:[firstUser.id]});
 const frozen=await recall(firstUser.id,plan);
 const noHistory=(reference?:string)=>({systemPrompt:'',messages:[],triggerMessageIds:[firstUser.id],truncatedCount:0,memoryReference:reference,memoryContextTruncated:false});
 const first=fitDeduplicatedRecall({snapshot:frozen,generationId:'fictional-partial',recallLimit:4,recallTokenBudget:450,fit:noHistory});
 const part=first.snapshot.items.find(i=>i.id===mem.id)!;expect(part.fragment!.start).toBe(0);
 const gen=await new GenerationRepository(t.db).create({conversationId:cid,agentId:a,runtimeSnapshot:{runtime_type:'openai-compatible',memory_recall:first.snapshot},systemPromptSnapshot:'fictional',status:'completed'});
 const links=new GenerationMessageLinkRepository(t.db);await links.create({generationId:gen.id,messageId:firstUser.id,direction:'input',seqInGeneration:1,isTrigger:true,roleSnapshot:'user',contentSnapshot:firstUser.content});
 const answer=await new MessageRepository(t.db).create({conversationId:cid,conversationSeq:2,authorKind:'ai',role:'assistant',content:'fictional answer',status:'complete'});
 await links.create({generationId:gen.id,messageId:answer.id,direction:'output',seqInGeneration:1,isTrigger:false,roleSnapshot:'assistant',contentSnapshot:answer.content});
 const nextUser=await message('灯塔');
 const assembler=new ContextAssembler({client:t.db,agentProfile:new AgentProfileRepository(t.db),triggerSelector:new TriggerSelector({messages:new MessageRepository(t.db)}),historyBuilder:new HistoryBuilder({client:t.db,generations:new GenerationRepository(t.db),links})});
 const history=await assembler.assemble({agentId:a,conversationId:cid,triggerMessageIds:[nextUser.id],tokenBudget:32768});
 expect(history.messages.some(m=>m.recallReferences?.some(e=>e.fragment?.end===part.fragment!.end))).toBe(true);
 const second=fitDeduplicatedRecall({snapshot:frozen,generationId:'fictional-next-partial',recallLimit:4,recallTokenBudget:450,fit:reference=>({...history,memoryReference:reference,memoryContextTruncated:false})});
 expect(second.snapshot.items.find(i=>i.id===mem.id)!.fragment!.start).toBe(part.fragment!.end);
});


it('preflight rejects an identical-text source revision and a changed Epoch before using any vectors',async()=>{
 const msg=await message('灯塔');let plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});
 await t.pool.query("INSERT INTO message_revision(id,message_id,revision_seq,content_before,edited_at,edited_by) VALUES($1,$2,1,$3,now(),'user')",[ulid(),msg.id,msg.content]);
 expect((await recall(msg.id,plan)).retrieval?.reason).toBe('query_plan_changed');
 plan=await h.prepare({conversationId:cid,triggerMessageIds:[msg.id]});
 const task=ulid(),epoch=ulid();await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot) VALUES($1,$2,$3,'auto','completed','rotated',$4,'{}')",[task,a,cid,'fictional-prefetch-boundary']);
 await t.pool.query("INSERT INTO context_epoch_v1(id,conversation_id,ordinal,boundary_user_seq,basis_generation_ids,basis_message_ids,task_id) VALUES($1,$2,1,0,'[]','[]',$3)",[epoch,cid,task]);await t.pool.query('UPDATE conversation SET current_epoch_id=$1 WHERE id=$2',[epoch,cid]);
 expect((await recall(msg.id,plan)).retrieval?.reason).toBe('query_plan_changed');
});
