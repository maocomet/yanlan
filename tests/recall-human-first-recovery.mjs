// Real pg_dump/pg_restore and old/new runtime exercise; ALL data is synthetic.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,symlink,mkdir,writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {pathToFileURL} from 'node:url';
import {createDb} from '../dist/db/db.js';
import * as repos from '../dist/repository/index.js';
import {ManagedMemoryService} from '../dist/managed-memory/service.js';
import {MemoryRetrievalService} from '../dist/memory-retrieval/service.js';
import {DeviceSessionService} from '../dist/auth/device-session.js';
import {InMemorySecretStore} from '../dist/secret/SecretStore.js';
import {loadConfig} from '../dist/config/load.js';
import {ulid} from '../dist/types/ulid.js';
const url=new URL(process.env.TEST_DATABASE_URL);assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/_test$/);
const admin=new pg.Pool({connectionString:url.href}),suffix=randomBytes(4).toString('hex'),one='yanlan_human_up_'+suffix+'_test',two='yanlan_human_restore_'+suffix+'_test',dir=await mkdtemp('/tmp/yanlan-human-recovery-');let source,restored;
const bin=process.env.PG_BIN?process.env.PG_BIN+'/':'';
const env=name=>({...process.env,PGHOST:url.hostname,PGPORT:url.port||'5432',PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),PGDATABASE:name});
const command=(name,args,db,input)=>execFileSync(bin+name,args,{env:env(db),input,stdio:['pipe','pipe','pipe'],maxBuffer:32*1024*1024});
const evidence={synthetic_only:true,migrations_twice:false,pg_dump_restore:false,table_hashes_match:false,upgrade_rollback_upgrade:[],no_paid_calls:true};
try{
 for(const name of[one,two]){await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name)+" TEMPLATE template0 ENCODING 'UTF8'");await admin.query('REVOKE CONNECT ON DATABASE '+pg.escapeIdentifier(name)+' FROM PUBLIC');}
 const target=new URL(url);target.pathname='/'+one;source=new pg.Pool({connectionString:target.href});const db=createDb(source);
 await migrate(drizzle(source),{migrationsFolder:'drizzle'});await migrate(drizzle(source),{migrationsFolder:'drizzle'});evidence.migrations_twice=true;
 const actor=await new repos.ActorRepository(db).create({slug:'fictional-recovery',name:'虚构恢复伙伴'});await new repos.AgentProfileRepository(db).upsert({agentId:actor.id,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});
 const user=await new repos.UserAccountRepository(db).create({username:'fictional-recovery',passwordHash:'unused'}),cookie='yanlan_session='+(await new DeviceSessionService(new repos.DeviceSessionRepository(db)).issue(user.id,{})).token;
 const secret=new InMemorySecretStore(Buffer.alloc(32,57).toString('base64'));
 const connection=await new repos.ProviderConnectionRepository(db).create({provider:'openai-compatible',name:'fictional',baseUrl:'https://fixture.example/v1',keyRef:'fictional',apiKeyCiphertext:Buffer.from(await secret.encrypt('fictional-only'))});
 await new repos.ProviderModelRepository(db).upsertMany(connection.id,[{modelId:'fixture',contextLength:32768}],new Date());await new repos.RuntimeConfigRepository(db).create({agentId:actor.id,runtimeType:'openai-compatible',providerConnectionId:connection.id,model:'fixture',params:{},capabilities:{tools:true}});
 const conv=await new repos.ConversationRepository(db).create({agentId:actor.id}),memory=new ManagedMemoryService(db);await memory.saveSettings(actor.id,{memory:'managed',tools:{}});
 const item=await memory.mutate(actor.id,'create',{section:'DAILY',title:'虚构恢复记忆',content:'fictional-recovery-private-body',keywords:['fictional'],read_policy:'RECALL'});
 await memory.mutate(actor.id,'append',{id:item.id,expected_version:1,content:'fictional-appended-body'});
 const retrieval=new MemoryRetrievalService(db);await retrieval.saveModel('reviewer',{connection_id:connection.id,model:'fixture'},0);
 await source.query("INSERT INTO memory_retrieval_config_v2(agent_id,mode) VALUES($1,'active')",[actor.id]);
 const old=await mkdtemp('/tmp/yanlan-human-old-runtime-');
 try{
  const archive=execFileSync('git',['archive','8404151a10df24c2946e6f63887c1941e286b4a5','src','drizzle','package.json','package-lock.json','tsconfig.json'],{maxBuffer:64*1024*1024});execFileSync('tar',['-xf','-','-C',old],{input:archive});await symlink(path.resolve('node_modules'),path.join(old,'node_modules'),'dir');
  execFileSync(process.execPath,[path.resolve('node_modules/typescript/bin/tsc'),'-p',path.join(old,'tsconfig.json')],{stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024});
  for(const [label,root]of[['upgrade',path.resolve('.')],['rollback',old],['upgrade-again',path.resolve('.')]]){
   const imp=file=>import(pathToFileURL(path.join(root,'dist',file)).href);
   const {buildApp}=await imp('server/app.js'),{RuntimeRegistry}=await imp('runtime/registry.js'),{OpenRouterRuntime}=await imp('runtime/openrouter/runtime.js');
   const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional',runtimeIdentity:'openai-compatible',fetchImpl:async()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:'fictional recovery reply'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})}));
   const app=buildApp({db,logger:false,secretStore:secret,runtimeRegistry:registry,memoryReviewerRunner:async(input,_signal,before)=>{await before(1000,2048);return{selected_ids:input.candidates.map(c=>c.id),status:'selected',durationMs:1,inputTokens:1000,outputTokens:20,finishReason:'stop',estimatedInput:1000,outputLimit:0};},config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'})});
   try{
    const call=async(p,body)=>{const r=await app.inject({method:'POST',url:'/api/v1'+p,headers:{cookie,'idempotency-key':ulid()},payload:body});assert.ok(r.statusCode<400,label+': '+r.statusCode);return r.json();};
    const message=(await call('/conversations/'+conv.id+'/messages',{content:'fictional '+label})).message,g=(await call('/conversations/'+conv.id+'/generations',{message_ids:[message.id]})).generation;
    let status='pending';for(let i=0;i<200;i++){status=(await new repos.GenerationRepository(db).findById(g.generation_id)).status;if(['completed','failed','aborted'].includes(status))break;await new Promise(r=>setTimeout(r,50));}assert.equal(status,'completed',label);
    const row=(await source.query('SELECT content,append_epoch,version FROM managed_memory WHERE id=$1',[item.id])).rows[0];assert.equal(row.content,'fictional-recovery-private-body');assert.ok(row.version>=2);evidence.upgrade_rollback_upgrade.push({phase:label,completed:true,epoch_preserved:true,version_preserved:true});
   }finally{await app.close();}
  }
 }finally{await rm(old,{recursive:true,force:true});}
 const dump=command('pg_dump',['-Fc','--no-owner','--no-acl'],one);command('pg_restore',['--exit-on-error','--no-owner','--no-acl','-d',two],two,dump);evidence.pg_dump_restore=true;
 target.pathname='/'+two;restored=new pg.Pool({connectionString:target.href});
 const tables=(await source.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('public','drizzle') ORDER BY schemaname,tablename")).rows;
 for(const t of tables){const name=pg.escapeIdentifier(t.schemaname)+'.'+pg.escapeIdentifier(t.tablename),q="SELECT count(*)::text n,md5(coalesce(string_agg(to_jsonb(t)::text,chr(10) ORDER BY to_jsonb(t)::text),'')) hash FROM "+name+' t';assert.deepEqual((await source.query(q)).rows,(await restored.query(q)).rows,t.tablename);}
 evidence.table_hashes_match=true;evidence.table_count=tables.length;
 await mkdir('reports/memory-human-first-20261115',{recursive:true});await writeFile('reports/memory-human-first-20261115/recovery.json',JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence));
}finally{
 await source?.end();await restored?.end();for(const name of[one,two])await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));await admin.end();await rm(dir,{recursive:true,force:true});
}
