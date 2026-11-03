// Fictional fixtures only. Never accepts production DATABASE_URL or a non-local database.
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, copyFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
const url=new URL(process.env.TEST_DATABASE_URL||'');
assert.equal(url.pathname,'/'+process.env.TEST_DATABASE_NAME);assert.match(url.pathname,/_test$/);
assert.ok(['localhost','127.0.0.1'].includes(url.hostname));
const host=url.searchParams.get('host')||url.hostname;
if(host.startsWith('/'))assert.ok(host.startsWith('/tmp/'));
const root=await mkdtemp(join(tmpdir(),'yanlan-push-rehearsal-'));
const admin=new pg.Pool({connectionString:url.href});
const suffix=Date.now()+'_'+process.pid;
const names=['yanlan_push_source_'+suffix+'_test','yanlan_push_restored_'+suffix+'_test'];
const pools=[];
try{
 for(const name of names){await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));const u=new URL(url);u.pathname='/'+name;pools.push(new pg.Pool({connectionString:u.href}));}
 const [source,restored]=pools;
 const legacy=join(root,'legacy');await mkdir(join(legacy,'meta'),{recursive:true});
 const journal=JSON.parse(await readFile('drizzle/meta/_journal.json','utf8'));journal.entries=journal.entries.slice(0,31);
 await writeFile(join(legacy,'meta/_journal.json'),JSON.stringify(journal));
 for(const item of journal.entries)await copyFile('drizzle/'+item.tag+'.sql',join(legacy,item.tag+'.sql'));
 await migrate(drizzle(source),{migrationsFolder:legacy});
 await source.query("INSERT INTO settings(key,value,description,updated_at) VALUES('fictional_push_recovery','{\"fictional\":true}'::jsonb,'Fictional recovery fixture',now())");
 await migrate(drizzle(source),{migrationsFolder:'drizzle'});
 await migrate(drizzle(source),{migrationsFolder:'drizzle'});
 const pgEnv={...process.env,PGHOST:host,PGPORT:url.port||'5432',PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password)};
 const dump=join(root,'fixture.dump');
 execFileSync('/usr/lib/postgresql/16/bin/pg_dump',['-Fc','--file',dump,names[0]],{env:pgEnv,stdio:'pipe'});
 execFileSync('/usr/lib/postgresql/16/bin/pg_restore',['--exit-on-error','--dbname',names[1],dump],{env:pgEnv,stdio:'pipe'});
 assert.equal((await restored.query('SELECT count(*)::int n FROM drizzle.__drizzle_migrations')).rows[0].n,JSON.parse(await readFile('drizzle/meta/_journal.json','utf8')).entries.length);
 assert.deepEqual((await source.query("SELECT value FROM settings WHERE key='fictional_push_recovery'")).rows,(await restored.query("SELECT value FROM settings WHERE key='fictional_push_recovery'")).rows);
 // Rollback is code/config only: preserve additive schema and new data, then upgrade again.
 const {AndroidPushService}=await import('../../dist/android-push/service.js');
 const disabled=new AndroidPushService({execute(){throw Error('Disabled feature must not query new tables');}},{},{available:false,send(){throw Error('No sender');}},false);
 await disabled.enqueueGeneration({},'fictional-generation');await disabled.tick();
 await restored.query("UPDATE settings SET value='{\"fictional\":true,\"after_rollback\":true}'::jsonb WHERE key='fictional_push_recovery'");
 await migrate(drizzle(restored),{migrationsFolder:'drizzle'});
 assert.equal((await restored.query("SELECT value FROM settings WHERE key='fictional_push_recovery'")).rows[0].value.after_rollback,true);
 console.log('PASS: isolated 0030→current journal upgrade twice; actual pg_dump/pg_restore; sentinel preserved; disabled-code rollback retains new data; re-upgrade without dropping schema');
}finally{
 for(const pool of pools)await pool.end();
 for(const name of names)await admin.query('DROP DATABASE IF EXISTS '+pg.escapeIdentifier(name));
 await admin.end();await rm(root,{recursive:true,force:true});
}
