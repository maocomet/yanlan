// Fictional isolation only. Never defaults to DATABASE_URL or any production configuration.
import pg from 'pg';import assert from'node:assert/strict';import{execFileSync}from'node:child_process';import{mkdtemp,rm}from'node:fs/promises';import{drizzle}from'drizzle-orm/node-postgres';import{migrate}from'drizzle-orm/node-postgres/migrator';
const u=new URL(process.env.TEST_DATABASE_URL||'');assert.match(u.pathname,/yanlan_memory[^/]*_test$/);assert.ok(['127.0.0.1','localhost'].includes(u.hostname));
const source=new pg.Pool({connectionString:u.href}),name='yanlan_memory_restore_'+Date.now()+'_test',folder=await mkdtemp('/tmp/yanlan-memory-restore-');let restored;
try{
 const before=(await source.query("SELECT md5(coalesce(jsonb_agg(to_jsonb(m) ORDER BY id)::text,'')) AS fingerprint FROM managed_memory m")).rows[0].fingerprint;
 const bin=process.env.PG_BIN||'/usr/lib/postgresql/16/bin';execFileSync(bin+'/pg_dump',['--dbname',u.href,'--format=custom','--file',folder+'/fixture.dump'],{stdio:['ignore','ignore','pipe']});await source.query('CREATE DATABASE '+pg.escapeIdentifier(name));const target=new URL(u);target.pathname='/'+name;
 execFileSync(bin+'/pg_restore',['--dbname',target.href,'--no-owner','--no-acl',folder+'/fixture.dump'],{stdio:['ignore','ignore','pipe']});restored=new pg.Pool({connectionString:target.href});
 const after=(await restored.query("SELECT md5(coalesce(jsonb_agg(to_jsonb(m) ORDER BY id)::text,'')) AS fingerprint FROM managed_memory m")).rows[0].fingerprint;assert.equal(before,after);
 // Compatible rollback: disable shadow, retain new schema and perform the existing writer's CAS update.
 await restored.query("UPDATE memory_retrieval_config_v2 SET mode='off'");const one=(await restored.query('SELECT id,version FROM managed_memory ORDER BY id LIMIT 1')).rows[0];assert.ok(one);await restored.query('UPDATE managed_memory SET content=content||$1,version=version+1 WHERE id=$2 AND version=$3',['\nfictional rollback sentinel',one.id,one.version]);
 await migrate(drizzle(restored),{migrationsFolder:'drizzle'});assert.equal((await restored.query('SELECT version FROM managed_memory WHERE id=$1',[one.id])).rows[0].version,one.version+1);
 assert.ok((await restored.query("SELECT 1 FROM pg_trigger WHERE tgname='memory_vector_memory_v2'")).rows.length);console.log('PASS actual pg_dump/restore of fictional data, additive rollback write, re-upgrade and new-version preservation');
}finally{await restored?.end();await source.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));await source.end();await rm(folder,{recursive:true,force:true});}
