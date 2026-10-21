import{it,expect}from'vitest';import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';
import{ActorRepository,ConversationRepository,GenerationRepository,GenerationMessageLinkRepository,MessageRepository,GenerationEventRepository,GenerationUsageRepository}from'../src/repository/index.js';
import{GenerationLifecycleService,GenerationRunRegistry}from'../src/chat/index.js';import{TransactionManager}from'../src/db/db.js';import{GenerationEventBus}from'../src/sse/index.js';import{RuntimeRegistry}from'../src/runtime/registry.js';import{OpenRouterRuntime}from'../src/runtime/openrouter/runtime.js';import{InMemorySecretStore}from'../src/secret/SecretStore.js';
it('unexpected preparation failure terminalizes only A, releases its resources, and B completes independently without replay',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();
 try{
  const agent=await new ActorRepository(t.db).create({slug:'fictional-failure-isolation',name:'虚构隔离测试'}),convs=new ConversationRepository(t.db),repo=new GenerationRepository(t.db);
  const a=await convs.create({agentId:agent.id}),b=await convs.create({agentId:agent.id});
  const make=(cid:string)=>repo.create({conversationId:cid,agentId:agent.id,runtimeSnapshot:{runtime_type:'openrouter',model:'fictional'},systemPromptSnapshot:'fictional',status:'pending'});
  const ga=await make(a.id),gb=await make(b.id),links=new GenerationMessageLinkRepository(t.db),registry=new GenerationRunRegistry();let requests=0;
  const runtime=new RuntimeRegistry().register('openrouter',()=>new OpenRouterRuntime({apiKey:'fictional',fetchImpl:async()=>{requests++;return new Response('data: '+JSON.stringify({choices:[{delta:{content:'fictional B answer'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}}));
  const finished:string[]=[];const lifecycle=new GenerationLifecycleService({tx:new TransactionManager(t.db),generationRepo:repo,linkRepo:Object.assign(links,{listInputsByGeneration:async(id:string)=>{if(id===ga.id)throw Error('fictional preparation failure');return[];}}),messageRepo:new MessageRepository(t.db),usageRepo:new GenerationUsageRepository(t.db),eventRepo:new GenerationEventRepository(t.db),bus:new GenerationEventBus(),registry:runtime,secretStore:new InMemorySecretStore(Buffer.alloc(32,1).toString('base64')),runRegistry:registry,onRunTerminated:async(id)=>{finished.push(id);}});
  await lifecycle.run(ga.id);expect((await repo.findById(ga.id))?.status).toBe('failed');expect((await repo.findById(ga.id))?.errorCode).toBe('internal_error');expect((await repo.findById(gb.id))?.status).toBe('pending');expect(requests).toBe(0);
  await lifecycle.run(gb.id);expect((await repo.findById(gb.id))?.status).toBe('completed');expect(registry.size()).toBe(0);expect(requests).toBe(1);expect(finished).toContain(ga.id);expect(finished).toContain(gb.id);
  await lifecycle.run(ga.id);expect(requests).toBe(1);expect((await new GenerationEventRepository(t.db).listByGeneration(ga.id)).filter(e=>e.eventType==='generation.error')).toHaveLength(1);
  expect((await new MessageRepository(t.db).listByConversation(b.id)).items.every(m=>m.conversationId===b.id)).toBe(true);
 }finally{await t.pool.end();}
});

it('bounds a stalled API stream, preserves its partial history and releases the generation registry',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!);await t.truncateAll();
 try{
  const agent=await new ActorRepository(t.db).create({slug:'fictional-deadline',name:'虚构超时测试'}),conv=await new ConversationRepository(t.db).create({agentId:agent.id}),repo=new GenerationRepository(t.db);
  const gen=await repo.create({conversationId:conv.id,agentId:agent.id,runtimeSnapshot:{runtime_type:'openrouter',model:'fictional',params:{generation_timeout_ms:1000}},systemPromptSnapshot:'fictional',status:'pending'});const registry=new GenerationRunRegistry();
  const runtime=new RuntimeRegistry().register('openrouter',()=>new OpenRouterRuntime({apiKey:'fictional',fetchImpl:async(_input,init)=>{void _input;return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{content:'fictional partial'},finish_reason:null}]})+'\n\n'));init?.signal?.addEventListener('abort',()=>controller.error(new DOMException('fixture aborted','AbortError')),{once:true});}}),{headers:{'content-type':'text/event-stream'}});}}));
  const lifecycle=new GenerationLifecycleService({tx:new TransactionManager(t.db),generationRepo:repo,linkRepo:new GenerationMessageLinkRepository(t.db),messageRepo:new MessageRepository(t.db),usageRepo:new GenerationUsageRepository(t.db),eventRepo:new GenerationEventRepository(t.db),bus:new GenerationEventBus(),registry:runtime,secretStore:new InMemorySecretStore(Buffer.alloc(32,2).toString('base64')),runRegistry:registry});
  await lifecycle.run(gen.id);expect((await repo.findById(gen.id))?.status).toBe('failed');expect((await repo.findById(gen.id))?.errorCode).toBe('timeout');expect(registry.size()).toBe(0);const messages=(await new MessageRepository(t.db).listByConversation(conv.id)).items;expect(messages.some(m=>m.content==='fictional partial'&&m.status==='error')).toBe(true);
 }finally{await t.pool.end();}
});
