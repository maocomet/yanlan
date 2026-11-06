// Isolated upgrade rehearsal: no production URL fallback, no private data or model calls.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,cp,readFile,writeFile,rm} from 'node:fs/promises';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {createDb} from '../dist/db/db.js';
import {ActorRepository} from '../dist/repository/index.js';
import {ManagedMemoryService} from '../dist/managed-memory/service.js';
import {MemoryRetrievalService} from '../dist/memory-retrieval/service.js';
const source=new URL(process.env.TEST_DATABASE_URL||'');assert.match(source.pathname,/yanlan_memory[^/]*_test$/);assert.ok(['localhost','127.0.0.1'].includes(source.hostname));
const suffix=randomBytes(5).toString('hex'),name='yanlan_memory_upgrade_'+suffix+'_test',role='fixture_old_writer_'+suffix;
const admin=new pg.Pool({connectionString:source.href}),folder=await mkdtemp('/tmp/yanlan-vector-upgrade-');let pool;
try{
 await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name)+" TEMPLATE template0 ENCODING 'UTF8'");source.pathname='/'+name;pool=new pg.Pool({connectionString:source.href});
 await cp('drizzle',folder+'/drizzle',{recursive:true});const path=folder+'/drizzle/meta/_journal.json',journal=JSON.parse(await readFile(path,'utf8'));journal.entries=journal.entries.filter(e=>e.idx<37);await writeFile(path,JSON.stringify(journal));await migrate(drizzle(pool),{migrationsFolder:folder+'/drizzle'});
 const db=createDb(pool),actor=await new ActorRepository(db).create({slug:'fictional-upgrade',name:'虚构升级伙伴'}),memories=new ManagedMemoryService(db);await memories.saveSettings(actor.id,{memory:'managed',tools:{}});const memory=await memories.mutate(actor.id,'create',{section:'DAILY',title:'虚构升级',content:'原始虚构内容',read_policy:'RECALL',keywords:['升级']});
 await admin.query('CREATE ROLE '+pg.escapeIdentifier(role)+' NOSUPERUSER NOCREATEDB');await pool.query('GRANT USAGE ON SCHEMA public TO '+pg.escapeIdentifier(role));await pool.query('GRANT SELECT,INSERT,UPDATE ON managed_memory,memory_append_v03 TO '+pg.escapeIdentifier(role));
 const old=await pool.connect();let serial=0;
 async function write(){await old.query('BEGIN');try{await old.query('SET LOCAL ROLE '+pg.escapeIdentifier(role));await old.query('UPDATE managed_memory SET content=$1,version=version+1 WHERE id=$2',['fictional writer '+(++serial),memory.id]);await old.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) SELECT $1,id,$2,append_epoch FROM managed_memory WHERE id=$3',['fictional-append-'+serial,'fictional append',memory.id]);await old.query('COMMIT');}catch(e){await old.query('ROLLBACK');throw e;}}
 try{
  await write();console.log('PASS existing minimal writer before 0037');
  await migrate(drizzle(pool),{migrationsFolder:'drizzle'});
  assert.equal((await pool.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname IN ('memory_vector_memory_v2','memory_vector_append_v2') AND tgenabled='D'")).rows[0].n,2);
  assert.equal((await pool.query("SELECT has_table_privilege($1,'memory_embedding_job_v2','INSERT') ok",[role])).rows[0].ok,false);
  await write();console.log('PASS immediately after migration, before grants: old writer works, triggers inert');
  // Even provisioned vectors cannot be used while invalidation is inactive.
  await pool.query('CREATE EXTENSION vector');await pool.query(await readFile('ops/memory-vector/provision.sql','utf8'));assert.equal(await new MemoryRetrievalService(db).vectorAvailable(),false);
  await pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) SELECT agent_id,id,version,append_epoch,'fictional','fictional',3,'ready' FROM managed_memory WHERE id=$1",[memory.id]);
  await pool.query("INSERT INTO memory_retrieval_config_v2(agent_id,mode,consents) VALUES($1,'shadow','{\"index\":{\"allowed\":true}}')",[actor.id]);
  await write();assert.equal((await pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state,'ready');assert.equal(await new MemoryRetrievalService(db).vectorAvailable(),false);
  const raw=await readFile('ops/memory-vector/grant-application.sql','utf8');const activate=raw.slice(raw.indexOf('BEGIN;')+6,raw.indexOf('COMMIT;')).replaceAll(':"app_role"',pg.escapeIdentifier(role));
  const tx=await pool.connect();try{await tx.query('BEGIN');await tx.query(activate);await tx.query('ROLLBACK');}finally{tx.release();}
  assert.equal((await pool.query("SELECT has_table_privilege($1,'memory_embedding_job_v2','INSERT') ok",[role])).rows[0].ok,false);await write();console.log('PASS failed activation transaction rolls back grants and trigger activation together');
  // An old writer arriving during activation waits, then observes both committed grants and enabled triggers.
  const activating=await pool.connect();let pending;
  try{
   await activating.query('BEGIN');await activating.query(activate);
   const pid=(await old.query('SELECT pg_backend_pid() pid')).rows[0].pid;pending=write();
   const deadline=Date.now()+3000;let blocked=false;while(Date.now()<deadline){blocked=(await pool.query("SELECT wait_event_type='Lock' blocked FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0]?.blocked;if(blocked)break;await new Promise(r=>setTimeout(r,10));}assert.equal(blocked,true);
   await activating.query('COMMIT');await pending;
  }finally{await activating.query('ROLLBACK');activating.release();await pending;}
  assert.equal((await pool.query("SELECT has_table_privilege($1,'memory_embedding_job_v2','INSERT') ok",[role])).rows[0].ok,true);assert.equal(await new MemoryRetrievalService(db).vectorAvailable(),true);console.log('PASS concurrent old writer crosses atomic grant/activation commit without 42501');
  assert.equal((await pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state,'stale');assert.equal((await pool.query('SELECT status FROM memory_embedding_job_v2')).rows[0].status,'queued');
  await pool.query("UPDATE memory_embedding_index_v2 SET state='ready'");await write();assert.equal((await pool.query('SELECT state FROM memory_embedding_index_v2')).rows[0].state,'stale');assert.equal((await pool.query('SELECT status FROM memory_embedding_job_v2')).rows[0].status,'queued');
  const revision=(await pool.query('SELECT revision FROM memory_embedding_job_v2')).rows[0].revision;
  execFileSync((process.env.PG_BIN||'/usr/lib/postgresql/16/bin')+'/psql',['--dbname',source.href,'-v','app_role='+role,'-f','ops/memory-vector/grant-application.sql'],{stdio:['ignore','pipe','pipe']});
  assert.equal((await pool.query('SELECT revision FROM memory_embedding_job_v2')).rows[0].revision,revision);console.log('PASS actual psql entrypoint is repeatable without requeueing active jobs');
  await pool.query("UPDATE memory_retrieval_config_v2 SET mode='off'");await write();await migrate(drizzle(pool),{migrationsFolder:'drizzle'});assert.equal((await pool.query('SELECT version FROM managed_memory WHERE id=$1',[memory.id])).rows[0].version,1+serial);console.log('PASS compatible rollback writer invalidates indexes; off write and re-upgrade preserve new data');
 }finally{old.release();}
}finally{await pool?.end();await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));await admin.query('DROP ROLE IF EXISTS '+pg.escapeIdentifier(role));await admin.end();await rm(folder,{recursive:true,force:true});}
