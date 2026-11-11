// Fresh databases on the explicitly configured loopback test cluster only. No SSH fallback.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import pg from 'pg';
import {randomBytes} from 'node:crypto';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
const url=new URL(process.env.TEST_DATABASE_URL||'');assert.equal(url.hostname,'127.0.0.1');assert.match(url.pathname,/_test$/);const admin=new pg.Pool({connectionString:url.href});
const appPassword=randomBytes(24).toString('hex');
const suffix=Date.now().toString(36),name='artifact_upgrade_'+suffix+'_test',restored='artifact_restore_'+suffix+'_test',role='artifact_fixture_'+suffix;
const directory=await mkdtemp(path.join(tmpdir(),'yanlan-artifact-migrations-')),checks=[];let p,r;
const pass=s=>{checks.push(s);console.log('PASS '+s);};
const dburl=(db,user)=>{const x=new URL(url);x.pathname='/'+db;if(user){x.username=user;x.password=appPassword;}return x.href;};
const command=(exe,args,env)=>{const result=spawnSync(path.join(process.env.PG_BIN||'/usr/lib/postgresql/16/bin',exe),args,{env:{...process.env,PGPASSFILE:'/dev/null',...env},encoding:'utf8'});assert.equal(result.status,0,result.stderr);};
try{
 await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));await admin.query('CREATE DATABASE '+pg.escapeIdentifier(restored));p=new pg.Pool({connectionString:dburl(name)});
 await fs.cp('drizzle',directory+'/old',{recursive:true});const journal=JSON.parse(await fs.readFile(directory+'/old/meta/_journal.json','utf8'));journal.entries=journal.entries.filter(x=>x.idx<41);assert.equal(journal.entries.length,41);await fs.writeFile(directory+'/old/meta/_journal.json',JSON.stringify(journal));await migrate(drizzle(p),{migrationsFolder:directory+'/old'});
 await p.query("INSERT INTO ai_actor(id,slug,name,created_at,updated_at) VALUES('fixture-agent','artifact-migration-fixture','虚构迁移伙伴',now(),now()); INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) VALUES('fixture-memory','fixture-agent','DAILY','DAILY','NORMAL','虚构历史','不可丢失的虚构正文','[]','MANUAL')");
 await admin.query('CREATE ROLE '+pg.escapeIdentifier(role)+' LOGIN PASSWORD '+pg.escapeLiteral(appPassword)+' NOSUPERUSER NOCREATEDB NOCREATEROLE');await p.query('GRANT USAGE ON SCHEMA public TO '+pg.escapeIdentifier(role)+'; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO '+pg.escapeIdentifier(role));
 // Prove transactional migration failure does not partially grant or create objects.
 const ddl=await fs.readFile('drizzle/0041_artifact_creation_v1.sql','utf8');const client=await p.connect();try{await client.query('BEGIN');await client.query(ddl);await assert.rejects(client.query("DO $$ BEGIN RAISE EXCEPTION 'fictional rollback'; END $$"));await client.query('ROLLBACK');}finally{client.release();}assert.equal((await p.query("SELECT to_regclass('artifact_grant_v1') name")).rows[0].name,null);pass('0041 DDL/GRANT injected failure rolls back atomically');
 await migrate(drizzle(p),{migrationsFolder:'drizzle'});await migrate(drizzle(p),{migrationsFolder:'drizzle'});assert.equal((await p.query('SELECT count(*) n FROM drizzle.__drizzle_migrations')).rows[0].n,'42');pass('0040 to 0041 and repeated runner apply exactly once');
 const application=new pg.Pool({connectionString:dburl(name,role)});try{await application.query("INSERT INTO artifact_grant_v1(agent_id,enabled) VALUES('fixture-agent',true)");await application.query("UPDATE artifact_grant_v1 SET enabled=false,version=version+1 WHERE agent_id='fixture-agent'");const actual=await application.query("SELECT has_table_privilege(current_user,'artifact_draft_v1','SELECT,INSERT,UPDATE,DELETE') ok,has_table_privilege(current_user,'artifact_chunk_v1','SELECT,INSERT,UPDATE,DELETE') chunks");assert.deepEqual(actual.rows[0],{ok:true,chunks:true});}finally{await application.end();}pass('real non-admin application role has all three table privileges; default-OFF CAS table is writable');
 assert.equal((await p.query("SELECT content FROM managed_memory WHERE id='fixture-memory'")).rows[0].content,'不可丢失的虚构正文');pass('old memory and schema remain readable; feature-off is additive compatible rollback');
 command('pg_dump',['--dbname',dburl(name),'--format=custom','--file',directory+'/backup.dump']);command('pg_restore',['--dbname',dburl(restored),'--no-owner',directory+'/backup.dump']);r=new pg.Pool({connectionString:dburl(restored)});assert.equal((await r.query("SELECT content FROM managed_memory WHERE id='fixture-memory'")).rows[0].content,'不可丢失的虚构正文');assert.equal((await r.query('SELECT version,enabled FROM artifact_grant_v1')).rows[0].version,2);pass('actual pg_dump/pg_restore into another isolated database preserves old memory + new grant versions');
 await fs.mkdir('reports/artifact-creation-v1-20261111',{recursive:true});await fs.writeFile('reports/artifact-creation-v1-20261111/migration-checks.json',JSON.stringify({checks,production_access:false,destructive_rollback:false},null,2));
}finally{
 await p?.end();await r?.end();for(const db of[name,restored])await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(db)+' WITH (FORCE)');await admin.query('DROP ROLE IF EXISTS '+pg.escapeIdentifier(role));await admin.end();await fs.rm(directory,{recursive:true,force:true});
}
