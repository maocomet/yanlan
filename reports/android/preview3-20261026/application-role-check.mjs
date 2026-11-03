// Isolated cluster/CI only: verify migration grants as the real application role name.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import{randomBytes}from'node:crypto';
import pg from'pg';
import{drizzle}from'drizzle-orm/node-postgres';
import{migrate}from'drizzle-orm/node-postgres/migrator';
const seed=new URL(process.env.TEST_DATABASE_URL||'');assert.equal(seed.pathname,'/'+process.env.TEST_DATABASE_NAME);assert.match(seed.pathname,/_test$/);
const admin=new pg.Pool({connectionString:seed.href}),name='yanlan_wakeup_grants_'+randomBytes(4).toString('hex')+'_test';let pool;
try{
 if(!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname='yanlan-v03'")).rowCount)await admin.query('CREATE ROLE "yanlan-v03" NOLOGIN');
 await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));seed.pathname='/'+name;pool=new pg.Pool({connectionString:seed.href});await migrate(drizzle(pool),{migrationsFolder:'drizzle'});await migrate(drizzle(pool),{migrationsFolder:'drizzle'});
 const client=await pool.connect();try{await client.query('BEGIN');await client.query('SET LOCAL ROLE "yanlan-v03"');for(const table of ['conversation_read_v1','android_push_device_v1','android_notification_v1','android_push_outbox_v1','wakeup_plan_v1','wakeup_revision_v1','wakeup_run_v1','wakeup_conversation_v1']){await client.query('SELECT 1 FROM '+table+' LIMIT 1');assert.equal((await client.query("SELECT has_table_privilege(current_user,$1,'SELECT') AND has_table_privilege(current_user,$1,'INSERT') AND has_table_privilege(current_user,$1,'UPDATE') ok",[table])).rows[0].ok,true);}await client.query("INSERT INTO wakeup_conversation_v1(conversation_id) VALUES('fictional-grant-check')");await client.query("UPDATE wakeup_conversation_v1 SET pause_until=now() WHERE conversation_id='fictional-grant-check'");await client.query('ROLLBACK');}finally{client.release();}
 assert.equal((await pool.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n,JSON.parse(await readFile('drizzle/meta/_journal.json','utf8')).entries.length);console.log('PASS strict individual SELECT AND INSERT AND UPDATE privileges; current journal migrations twice; actual app role; no fixture retained');
}finally{await pool?.end();await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));await admin.end();}
