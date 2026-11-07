import{pathToFileURL}from'node:url';
import{it,expect,vi}from'vitest';
import{AttachmentService}from'../src/attachment/index.js';
import{VoiceService}from'../src/tts/service.js';
import pg from'pg';import{mkdtemp,cp,readFile,writeFile,rm}from'node:fs/promises';
import{drizzle}from'drizzle-orm/node-postgres';import{migrate}from'drizzle-orm/node-postgres/migrator';
import{createDb}from'../src/db/db.js';import{resolveTestDatabaseUrl}from'./helpers/test-db.js';
import{SkillService}from'../src/skills/service.js';import{packageFiles}from'../src/skills/package.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{DeviceSessionRepository,ConversationRepository,MessageRepository}from'../src/repository/index.js';
import{DeviceSessionService}from'../src/auth/device-session.js';import{startReadOnlyApp}from'../src/server/read-only.js';import{loadConfig}from'../src/config/load.js';import{ulid}from'../src/types/ulid.js';
it('upgrades actual v019 schema, preserves post-upgrade data through read-only fallback, and upgrades again without restoring an old database',async()=>{
 const url=new URL(resolveTestDatabaseUrl()!);const admin=new pg.Pool({connectionString:url.href});
 const name='yanlan_upgrade_'+ulid().toLowerCase()+'_test';const dir=await mkdtemp('/tmp/yanlan-upgrade-fixture-');let pool:pg.Pool|undefined;
 try{
  await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));url.pathname='/'+name;pool=new pg.Pool({connectionString:url.href});
  await cp('drizzle',dir+'/drizzle',{recursive:true});const journal=JSON.parse(await readFile(dir+'/drizzle/meta/_journal.json','utf8'));journal.entries=journal.entries.slice(0,20);await writeFile(dir+'/drizzle/meta/_journal.json',JSON.stringify(journal));
  await migrate(drizzle(pool),{migrationsFolder:dir+'/drizzle'});expect((await pool.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n).toBe(20);
  const uid=ulid(),agent=ulid(),memory=ulid();
  await pool.query("INSERT INTO user_account(id,username,password_hash,created_at,updated_at) VALUES($1,'fictional-upgrade-owner','unused-fixture',now(),now())",[uid]);
  await pool.query("INSERT INTO ai_actor(id,slug,name,kind,created_at,updated_at) VALUES($1,'fictional-upgrade','虚构升级伙伴','ai',now(),now())",[agent]);
  await pool.query("INSERT INTO managed_memory(id,agent_id,section,space,type,title,content,read_policy,fixed_slot) VALUES($1,$2,'AI_PROFILE','LINK','NORMAL','虚构档案','legacy-fictional-body','ALWAYS','AI_PROFILE')",[memory,agent]);
  await pool.query("INSERT INTO memory_append_v03(id,memory_id,content) VALUES($1,$2,'legacy-fictional-append')",[ulid(),memory]);
  await migrate(drizzle(pool),{migrationsFolder:'drizzle'});const db=createDb(pool),service=new ManagedMemoryService(db);
  expect((await pool.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n).toBe(JSON.parse(await readFile('drizzle/meta/_journal.json','utf8')).entries.length);
  expect((await service.get(agent,memory)).content).toBe('legacy-fictional-body');
  await service.mutate(agent,'clear',{id:memory,expected_version:1},'user:fictional');
  // Fixed profiles now use complete body edits; rejected appends must not consume a version.
  await expect(service.mutate(agent,'append',{id:memory,expected_version:2,content:'forbidden-fictional-append'},'user:fictional')).rejects.toMatchObject({code:'validation_error'});
  await service.mutate(agent,'update',{id:memory,expected_version:2,content:'post-upgrade-fictional-body'},'user:fictional');
  const conv=await new ConversationRepository(db).create({agentId:agent});await new MessageRepository(db).create({conversationId:conv.id,conversationSeq:1,authorKind:'user',role:'user',content:'post-upgrade-fictional-chat'});
  const cookie='yanlan_session='+(await new DeviceSessionService(new DeviceSessionRepository(db)).issue(uid,{})).token;
  const skills=new SkillService(db),installed=await skills.install(uid,packageFiles([{path:'SKILL.md',data:Buffer.from('---\nname: fictional-upgrade-skill\ndescription: Fictional upgrade verification\n---\nImmutable fictional document')}]),{type:'upload'},'fixture','127.0.0.1');
  await skills.grant(uid,agent,installed.skill.id,true,'fixture','127.0.0.1');
  const fingerprints=async()=>{const result:Record<string,string>={};for(const row of(await pool!.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows){const t=pg.escapeIdentifier(row.tablename);result[row.tablename]=(await pool!.query(`SELECT md5(coalesce(string_agg(md5(row_to_json(x)::text),'' ORDER BY row_to_json(x)::text),'')) AS fingerprint FROM ${t} x`)).rows[0].fingerprint;}return result;};
  const fallbackStarter=process.env.TEST_FALLBACK_MODULE?(await import(pathToFileURL(process.env.TEST_FALLBACK_MODULE).href)).startReadOnlyApp as typeof startReadOnlyApp:startReadOnlyApp;
  const before=await fingerprints();
  const attachmentRecovery=vi.spyOn(AttachmentService.prototype,'reconcilePending');
  const voiceStart=vi.spyOn(VoiceService.prototype,'start');
  const fallback=await fallbackStarter(loadConfig({NODE_ENV:'production',SECRET_MASTER_KEY:Buffer.alloc(32,7).toString('base64'),AUTH_TOKEN:'fictional',DATABASE_URL:url.href,LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir+'/files',AVATAR_DATA_DIR:dir+'/avatars'}));
  try{
   expect(attachmentRecovery).not.toHaveBeenCalled();expect(voiceStart).not.toHaveBeenCalled();
   const get=await fallback.inject({url:`/api/v1/agents/${agent}/memories/${memory}`,headers:{cookie}});expect(get.statusCode,get.body).toBe(200);expect(get.body).toContain('post-upgrade-fictional-body');expect(get.body).not.toContain('legacy-fictional-append');
   const history=await fallback.inject({url:`/api/v1/agents/${agent}/memories/${memory}/history`,headers:{cookie}});expect(history.statusCode).toBe(200);expect(history.body).toContain('legacy-fictional-append');
   const library=await fallback.inject({url:'/api/v1/skills',headers:{cookie}});expect(library.statusCode).toBe(200);expect(library.body).toContain('fictional-upgrade-skill');
   const document=await fallback.inject({url:`/api/v1/skills/${installed.skill.id}/resource?path=SKILL.md`,headers:{cookie}});expect(document.statusCode).toBe(200);expect(document.body).toContain('Immutable fictional document');
   const denied=await fallback.inject({method:'DELETE',url:`/api/v1/skills/${installed.skill.id}`,headers:{cookie}});expect(denied.statusCode).toBe(503);
   const chat=await fallback.inject({url:`/api/v1/conversations/${conv.id}/messages`,headers:{cookie}});expect(chat.statusCode).toBe(200);expect(chat.body).toContain('post-upgrade-fictional-chat');
   for(const [method,path]of [['POST',`/api/v1/conversations/${conv.id}/generations`],['PUT',`/api/v1/agents/${agent}/memories/${memory}`],['POST','/api/v1/auth/refresh'],['GET','/api/v1/mcp-oauth/callback?code=fictional'],['POST','/api/v1/attachments']]as const){const response=await fallback.inject({method,url:path,headers:{cookie},payload:method==='GET'?undefined:{}});expect(response.statusCode,path).toBe(503);}
   expect((await fallback.inject({url:'/healthz'})).json().mode).toBe('read-only');expect(await fingerprints()).toEqual(before);
  }finally{await fallback.close();attachmentRecovery.mockRestore();voiceStart.mockRestore();}
  await migrate(drizzle(pool),{migrationsFolder:'drizzle'});await service.mutate(agent,'update',{id:memory,expected_version:3,content:'after-reupgrade-fictional-body'},'user:fictional');
  expect(await skills.catalog(agent)).toHaveLength(1);expect(await skills.resource(uid,installed.skill.id,'SKILL.md')).toContain('Immutable fictional document');
  const now=await service.get(agent,memory);expect(now.version).toBe(4);expect(now.content).toBe('after-reupgrade-fictional-body');expect(JSON.stringify(now)).not.toContain('legacy-fictional-append');expect((await service.history(agent,memory)).items.length).toBeGreaterThanOrEqual(3);
  expect((await pool.query('SELECT content FROM message WHERE conversation_id=$1',[conv.id])).rows[0].content).toBe('post-upgrade-fictional-chat');
 }finally{await pool?.end();await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));await admin.end();await rm(dir,{recursive:true,force:true});}
},120000);
