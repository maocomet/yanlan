import{it,expect}from'vitest';import{readFile}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';
it('additive migrations preserve existing memory and appends, and are safe to replay in an isolated schema',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!),client=await t.pool.connect();
 try{
  await client.query('BEGIN');await client.query('CREATE SCHEMA memory_upgrade_fixture');await client.query('SET LOCAL search_path TO memory_upgrade_fixture');
  await client.query("CREATE TABLE managed_memory(id text,content text);CREATE TABLE memory_append_v03(id text,memory_id text,content text,created_at timestamptz);CREATE TABLE memory_mutation_v03(id text,agent_id text,memory_id text,action text,created_at timestamptz);CREATE TABLE memory_revision_v03(id text,memory_id text);CREATE TABLE social_person_v03(id text);CREATE TABLE social_event_v03(id text)");
  await client.query("INSERT INTO managed_memory VALUES('fictional','kept body');INSERT INTO memory_append_v03 VALUES('append','fictional','kept append',now())");
  for(let n=0;n<2;n++)for(const name of ['0020_memory_append_epochs','0021_memory_versions','0022_legacy_memory_clear_index','0023_social_versions'])await client.query(await readFile('drizzle/'+name+'.sql','utf8'));
  expect((await client.query('SELECT content,version,append_epoch FROM managed_memory')).rows).toEqual([{content:'kept body',version:1,append_epoch:0}]);
  expect((await client.query('SELECT content,append_epoch FROM memory_append_v03')).rows).toEqual([{content:'kept append',append_epoch:0}]);
 }finally{await client.query('ROLLBACK');client.release();await t.pool.end();}
});
