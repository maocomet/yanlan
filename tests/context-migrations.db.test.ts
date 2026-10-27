import{it,expect}from'vitest';import{readFile}from'node:fs/promises';
import{createTestDb,resolveTestDatabaseUrl}from'./helpers/test-db.js';
it('replays additive context migrations without changing pre-existing conversation, result or history bytes',async()=>{
 const t=await createTestDb(resolveTestDatabaseUrl()!),client=await t.pool.connect();
 try{await client.query('BEGIN');await client.query('CREATE SCHEMA context_upgrade_fixture');await client.query('SET LOCAL search_path TO context_upgrade_fixture');
 await client.query("CREATE TABLE conversation(id text);CREATE TABLE generation(id text,runtime_snapshot jsonb);CREATE TABLE tool_call(id text,result jsonb);INSERT INTO conversation VALUES('fictional');INSERT INTO generation VALUES('g','{\"frozen\":\"unchanged\"}');INSERT INTO tool_call VALUES('t','{\"full\":\"original\"}')");
 for(let n=0;n<2;n++)for(const name of ['0024_conversation_memory_initialization','0025_context_tool_transcripts'])await client.query(await readFile('drizzle/'+name+'.sql','utf8'));
 expect((await client.query('SELECT * FROM conversation')).rows).toEqual([{id:'fictional',memory_initialization:null}]);expect((await client.query('SELECT * FROM generation')).rows).toEqual([{id:'g',runtime_snapshot:{frozen:'unchanged'},context_transcript:null}]);expect((await client.query('SELECT * FROM tool_call')).rows).toEqual([{id:'t',result:{full:'original'},model_result:null}]);
 }finally{await client.query('ROLLBACK');client.release();await t.pool.end();}
});
