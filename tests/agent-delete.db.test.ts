import { setAgentConfigurationState } from '../src/agent/configuration-state.js';
import { startReadOnlyApp } from '../src/server/read-only.js';
import { loadConfig } from '../src/config/load.js';
import { beforeAll,afterAll,beforeEach,afterEach,it,expect } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { ActorRepository,AgentProfileRepository,ConversationRepository,MessageRepository,GenerationRepository,UserAccountRepository,SyncTombstoneRepository } from '../src/repository/index.js';
import { createTestDb,resolveTestDatabaseUrl,type TestDb } from './helpers/test-db.js';
let t:TestDb,app:ReturnType<typeof buildApp>,headers:Record<string,string>,aid:string,other:string,cid:string;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();app=buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,maxRequestBodyBytes:1048576,authToken:'fixture-bootstrap'}});
 await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:{authorization:'Bearer fixture-bootstrap'},payload:{username:'fictional',password:'fictional-password'}});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:'fictional',password:'fictional-password'}});headers={cookie:String(login.headers['set-cookie']).split(';')[0]};
 aid=(await new ActorRepository(t.db).create({name:'fictional delete',slug:'fictional-delete'})).id;
 other=(await new ActorRepository(t.db).create({name:'fictional retain',slug:'fictional-retain'})).id;
 cid=(await new ConversationRepository(t.db).create({agentId:aid})).id;
});afterEach(async()=>app.close());
const remove=(confirmation=aid)=>app.inject({method:'DELETE',url:`/api/v1/agents/${aid}`,headers,payload:{confirmation}});
it('requires a device owner and correct identity; deletes all active/archived chats atomically, preserves other partners',async()=>{
 expect((await app.inject({method:'DELETE',url:`/api/v1/agents/${aid}`,payload:{confirmation:aid}})).statusCode).toBe(401);
 expect((await remove('wrong')).statusCode).toBe(400);
 const archived=await new ConversationRepository(t.db).create({agentId:aid,status:'archived'});
 const retained=await new ConversationRepository(t.db).create({agentId:other});
 const msg=await new MessageRepository(t.db).create({conversationId:cid,conversationSeq:1,authorKind:'user',content:'fictional private message'});
 const g=await new GenerationRepository(t.db).create({conversationId:cid,runtimeSnapshot:{},systemPromptSnapshot:'fictional',status:'completed'});
 await t.pool.query('insert into chat_turn_selection(message_id,generation_id) values($1,$2)',[msg.id,g.id]);
 expect((await remove()).statusCode).toBe(204);expect((await remove()).statusCode).toBe(204);
 expect(await new ConversationRepository(t.db).findById(cid)).toBeUndefined();expect(await new ConversationRepository(t.db).findById(archived.id)).toBeUndefined();
 expect(await new ConversationRepository(t.db).findById(retained.id)).toBeDefined();expect(await new MessageRepository(t.db).findById(msg.id)).toBeUndefined();
 expect(await new ActorRepository(t.db).findById(aid)).toBeUndefined();expect(await new ActorRepository(t.db).findById(other)).toBeDefined();
 const bootstrap=await app.inject({url:'/api/v1/sync/bootstrap',headers});expect(bootstrap.statusCode).toBe(200);expect(JSON.stringify(bootstrap.json().sync.agents)).not.toContain(aid);
 for(const path of ['', '/profile','/settings','/memories','/tool-catalog']){
   const r=await app.inject({url:`/api/v1/agents/${aid}${path}`,headers});expect(r.statusCode).toBe(404);
 }
 expect((await app.inject({method:'POST',url:'/api/v1/conversations',headers,payload:{agent_id:aid}})).statusCode).toBe(404);
});
it('a running generation or CLI run rolls back all conversations and the tombstone',async()=>{
 await new GenerationRepository(t.db).create({conversationId:cid,runtimeSnapshot:{},systemPromptSnapshot:'',status:'running'});
 expect((await remove()).statusCode).toBe(409);expect(await new ActorRepository(t.db).findById(aid)).toBeDefined();expect(await new ConversationRepository(t.db).findById(cid)).toBeDefined();
 expect((await t.pool.query("select count(*)::int as n from sync_tombstone where entity_type='agent'")).rows[0].n).toBe(0);
});
it('deletion preserves protected memory history and its marker cannot expire or be reactivated',async()=>{
 const user=await new UserAccountRepository(t.db).getPrimary();expect(user).toBeDefined();
 // A real fixed-slot memory FK must survive; no content is ever read for UI deletion.
 await t.pool.query("INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,read_policy,fixed_slot) VALUES('fictional-protected',$1,'LINK','AI_PROFILE','NORMAL','fictional','fictional history','ALWAYS','AI_PROFILE')",[aid]);
 expect((await app.inject({url:`/api/v1/agents/${aid}/memories/fictional-protected`,headers})).statusCode).toBe(200);
 expect((await remove()).statusCode).toBe(204);
 expect((await app.inject({url:`/api/v1/agents/${aid}/memories/fictional-protected`,headers})).statusCode).toBe(404);
 expect((await t.pool.query("SELECT count(*)::int AS n FROM managed_memory WHERE id='fictional-protected'")).rows[0].n).toBe(1);
 await new SyncTombstoneRepository(t.db).deleteBefore(new Date(Date.now()+86400000));
 expect(await new ActorRepository(t.db).findById(aid)).toBeUndefined();
 expect((await app.inject({method:'PATCH',url:`/api/v1/agents/${aid}`,headers,payload:{status:'active'}})).statusCode).toBe(404);
});
it('audit failure rolls back all deletes',async()=>{
 await t.pool.query("CREATE FUNCTION fixture_reject_agent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='agent.delete' THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$");
 await t.pool.query('CREATE TRIGGER fixture_agent_error BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fixture_reject_agent()');
 try{expect((await remove()).statusCode).toBe(500);expect(await new ActorRepository(t.db).findById(aid)).toBeDefined();expect(await new ConversationRepository(t.db).findById(cid)).toBeDefined();}
 finally{await t.pool.query('DROP TRIGGER fixture_agent_error ON audit_log');await t.pool.query('DROP FUNCTION fixture_reject_agent()');}
});

it('compatible read-only fallback preserves deleted identities and blocks writes without restoring old data',async()=>{
 expect((await remove()).statusCode).toBe(204);
 const fallback=await startReadOnlyApp(loadConfig({NODE_ENV:'test',AUTH_TOKEN:'fictional',DATABASE_URL:resolveTestDatabaseUrl()!,LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:'/tmp/yanlan-agent-fictional-files',AVATAR_DATA_DIR:'/tmp/yanlan-agent-fictional-avatars'}));
 try {
   expect((await fallback.inject({url:`/api/v1/agents/${aid}`,headers})).statusCode).toBe(404);
   const list=await fallback.inject({url:'/api/v1/agents',headers});expect(list.statusCode).toBe(200);expect(list.body).not.toContain(aid);expect(list.body).toContain(other);
   expect((await fallback.inject({method:'DELETE',url:`/api/v1/agents/${other}`,headers,payload:{confirmation:other}})).statusCode).toBe(503);
   expect((await fallback.inject({method:'POST',url:'/api/v1/conversations',headers,payload:{agent_id:other}})).statusCode).toBe(503);
 }finally{await fallback.close();}
 expect(await new ActorRepository(t.db).findById(other)).toBeDefined();
});

it('a conversation creation waiting on agent deletion cannot recreate a deleted partner chat',async()=>{
 await new AgentProfileRepository(t.db).upsert({agentId:aid,userManaged:setAgentConfigurationState({},'ready')});
 const lock=await t.pool.connect();
 try{
   await lock.query('BEGIN');await lock.query('SELECT id FROM ai_actor WHERE id=$1 FOR UPDATE',[aid]);
   const creating=app.inject({method:'POST',url:'/api/v1/conversations',headers,payload:{agent_id:aid}}).then(r=>r);
   // Wait for the route to pass its initial read and block on the serialization lock.
   for(let i=0;i<100;i++){
     const waits=await t.pool.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");
     if(waits.rows[0].n>0)break;await new Promise(r=>setTimeout(r,10));
   }
   await lock.query("INSERT INTO sync_tombstone(id,entity_type,entity_id,deleted_at) VALUES('fictional-race','agent',$1,now())",[aid]);
   await lock.query('COMMIT');
   expect((await creating).statusCode).toBe(404);
   expect((await t.pool.query('SELECT count(*)::int n FROM conversation WHERE agent_id=$1',[aid])).rows[0].n).toBe(1);
 }finally{await lock.query('ROLLBACK');lock.release();}
});
