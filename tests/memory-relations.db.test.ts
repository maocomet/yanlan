import{beforeAll,beforeEach,afterAll,it,expect}from'vitest';
import{readFileSync}from'node:fs';
import{drizzle}from'drizzle-orm/node-postgres';
import*as schema from'../src/db/schema/index.js';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ActorRepository,ConversationRepository}from'../src/repository/index.js';
import{ManagedMemoryService,registerMemoryTools}from'../src/managed-memory/service.js';
import{MemoryRelationService}from'../src/managed-memory/relations.js';
import{MEMORY_DECLARATIONS,validateMemoryArguments}from'../src/managed-memory/declarations.js';
import{MemoryReviewService}from'../src/rotation/review.js';
import{ToolRegistry}from'../src/tools/registry.js';
import{projection}from'../src/memory-retrieval/projection.js';
import{ulid}from'../src/types/ulid.js';
let t:TestDb,m:ManagedMemoryService,r:MemoryRelationService,a:string;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);m=new ManagedMemoryService(t.db);r=new MemoryRelationService(t.db);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();a=(await new ActorRepository(t.db).create({slug:'fictional-relations',name:'虚构关系伙伴'})).id;await m.saveSettings(a,{memory:'managed',tools:{}});});
const spec=(title='虚构章节',content='虚构书中的第一章')=>({title,content,keywords:['虚构书'],read_policy:'RECALL'});
async function memory(title='虚构章节',section='DAILY'){return await m.mutate(a,'create',{section,...spec(title)},'user:fixture')as{id:string;version:number;content:string};}
const base=()=>({operation_key:ulid(),reason:'虚构主题分离，保留来源'});
const split=(x:{id:string;version:number})=>({...base(),id:x.id,expected_version:x.version,parts:[spec('第一章'),spec('第二章','虚构书中的第二章')],retain_sources:false});
it('direct related creation and >850 Unicode append are optional, atomic, and do not expand all chapters on recall',async()=>{
 for(const related_to of[null,false,[]])await expect(m.mutate(a,'create',{section:'DAILY',...spec('无效关系不应创建'),related_to})).rejects.toThrow();expect(await m.search(a,{query:'无效关系不应创建'})).toEqual([]);
 const one=await memory();await m.mutate(a,'append',{id:one.id,expected_version:1,content:'虚构🐱'.repeat(900)});
 const made=await m.mutate(a,'create',{section:'DAILY',...spec('第二章','第二章独立内容'),keywords:['第二章'],related_to:[{id:one.id,expected_version:2,kind:'continues'}]})as{created:{id:string}[]};
 expect(await r.list(a)).toHaveLength(1);expect((await m.get(a,one.id)).appends).toHaveLength(1);
 const recall=await m.recall({agentId:a,conversationId:'fixture',triggerText:'第二章',modeConfig:{},toolDeclarations:[]});expect(recall.items.map(i=>i.id)).toContain(made.created[0]!.id);expect(recall.items.map(i=>i.id)).not.toContain(one.id);
});
it('split retains originals/appends/full history, supersedes only after success, and retries are idempotent',async()=>{
 const one=await memory();await m.mutate(a,'append',{id:one.id,expected_version:1,content:'旧的有效补充'});const args=split({...one,version:2});
 const result=await r.mutate(a,'split',args);expect(result.created).toHaveLength(2);expect((await m.get(a,one.id)).lifecycle_state).toBe('superseded');expect((await m.get(a,one.id)).appends).toHaveLength(1);
 expect(await r.mutate(a,'split',args)).toEqual(result);expect(await r.list(a)).toHaveLength(2);
 const child=(result.created as {id:string}[])[0]!,detail=await m.toolGet(a,{id:child.id})as{related_memories:Record<string,unknown>[]},rels=await r.list(a,[child.id]);expect(detail.related_memories[0]).toMatchObject({id:one.id,lifecycle_state:'superseded',direction:'outgoing'});expect(detail.related_memories[0]).not.toHaveProperty('memory_version');expect(detail.related_memories[0]).not.toHaveProperty('relation_version');expect(detail.related_memories[0]).not.toHaveProperty('content');expect(rels[0]).toMatchObject({from_memory_id:child.id,to_memory_id:one.id,to_current_version:3,to_state:'superseded',version:1});
 expect((await m.list(a)).some(x=>x.id===one.id)).toBe(false);expect((await m.list(a,'',true)).some(x=>x.id===one.id)).toBe(true);expect(await projection(t.db,a,one.id)).toBeNull();
 const h=(await m.history(a,one.id)).items.find(x=>x.operation==='supersede')!;expect(h.before).toMatchObject({content:one.content,version:2});
 await m.mutate(a,'restore',{id:one.id,expected_version:3,history_id:h.id,side:'before'},'user:fixture');expect((await m.get(a,one.id)).lifecycle_state).toBe('active');expect((await m.get(a,one.id)).appends).toHaveLength(1);
});
it('superseded sources reject every ordinary write and relation mutation without changing body, append epoch, audits or provenance',async()=>{
 const one=await memory();await m.mutate(a,'append',{id:one.id,expected_version:1,content:'历史补充不可改写'});
 const args=split({...one,version:2}),result=await r.mutate(a,'split',args),old=await m.get(a,one.id),child=(result.created as {id:string}[])[0]!;
 const snapshot=async()=>({memory:await m.get(a,one.id),relations:await r.list(a),counts:(await t.pool.query('SELECT (SELECT count(*) FROM managed_memory) AS memories,(SELECT count(*) FROM memory_append_v03) AS appends,(SELECT count(*) FROM memory_mutation_v03) AS audits,(SELECT count(*) FROM memory_revision_v03) AS revisions')).rows});
 const before=await snapshot();
 for(const source of['tool:fixture','user:fixture'])for(const [action,extra]of[
  ['append',{content:'不应追加'}],['update',{content:'不应改写',title:'不应改标题',read_policy:'ALWAYS',keywords:['不应改关键词']}],
  ['delete',{}],['clear',{}],['change_opinion',{change_kind:'change',new_content:'不应修订',reason:'虚构原因'}],
 ]as const)await expect(m.mutate(a,action,{id:one.id,expected_version:old.version,...extra},source)).rejects.toMatchObject({code:'invalid_state'});
 await expect(m.mutate(a,'update',{id:one.id,expected_version:2,content:'过期写入'})).rejects.toMatchObject({code:'conflict'});
 await expect(r.mutate(a,'split',split(old))).rejects.toMatchObject({code:'invalid_state'});
 await expect(r.mutate(a,'merge',{...base(),sources:[{id:one.id,expected_version:old.version},{id:child.id,expected_version:1}],result:spec(),retain_sources:false})).rejects.toMatchObject({code:'invalid_state'});
 await expect(m.mutate(a,'create',{section:'DAILY',...spec(),related_to:[{id:one.id,expected_version:old.version,kind:'continues'}]})).rejects.toMatchObject({code:'invalid_state'});
 const relation=(await r.list(a))[0]!;
 for(const remove of[false,true])await expect(r.mutate(a,'link',{...base(),from_id:relation.from_memory_id,to_id:relation.to_memory_id,from_version:relation.from_current_version,to_version:relation.to_current_version,kind:relation.kind,remove,...(remove?{relation_version:relation.version}:{})})).rejects.toMatchObject({code:'invalid_state'});
 expect(await snapshot()).toEqual(before);expect(await r.mutate(a,'split',args)).toEqual(result);expect(await snapshot()).toEqual(before);
 const registry=new ToolRegistry();registerMemoryTools(registry,m);await expect(registry.resolve('memory_append')!.handler({toolName:'memory_append',arguments:{id:one.id,expected_version:old.version,content:'模型也不可写'}},{agentId:a,toolCallId:ulid()})).rejects.toMatchObject({code:'invalid_state'});
 const opinion=await memory('被取代观点','AI_OPINIONS');await r.mutate(a,'split',split(opinion));await expect(m.mutate(a,'change_opinion',{id:opinion.id,expected_version:2,new_content:'新观点',change_kind:'change',reason:'原因'})).rejects.toMatchObject({code:'invalid_state'});expect((await m.get(a,opinion.id)).content).toBe(opinion.content);
});
it('explicit restore reactivates either complete snapshot with CAS, preserves append/history/relations and permits subsequent edits',async()=>{
 for(const side of['before','after']){
  const one=await memory('恢复测试'+side);await m.mutate(a,'append',{id:one.id,expected_version:1,content:'恢复补充'});await r.mutate(a,'split',split({...one,version:2}));
  const old=await m.get(a,one.id),history=await m.history(a,one.id),h=history.items.find(x=>x.operation==='supersede')!,links=await r.list(a);
  const restore={id:one.id,expected_version:old.version,history_id:h.id,side};
  await expect(m.mutate(a,'restore',restore,'tool:fixture')).rejects.toMatchObject({code:'forbidden'});
  await expect(m.mutate(a,'restore',{...restore,expected_version:2},'user:fixture')).rejects.toMatchObject({code:'conflict'});
  const other=await memory('不相关记忆');await expect(m.mutate(a,'restore',{...restore,history_id:(await m.history(a,other.id)).items[0]!.id},'user:fixture')).rejects.toThrow();
  const restored=await Promise.allSettled([m.mutate(a,'restore',restore,'user:fixture'),m.mutate(a,'restore',restore,'user:fixture')]);expect(restored.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(restored.find(x=>x.status==='rejected')).toMatchObject({reason:{code:'conflict'}});
  const current=await m.get(a,one.id);expect(current).toMatchObject({lifecycle_state:'active',content:one.content,version:4,append_epoch:old.append_epoch+1});expect(current.appends).toHaveLength(1);expect(current.appends![0]).toMatchObject({content:'恢复补充'});
  const after=await m.history(a,one.id);expect(after.items).toHaveLength(history.items.length+1);expect(after.items[0]).toMatchObject({operation:'restore',before:{lifecycle_state:'superseded'},after:{lifecycle_state:'active'}});expect((await m.appendHistory(a,one.id)).items).toHaveLength(2);
  expect((await r.list(a)).map(x=>x.id)).toEqual(links.map(x=>x.id));expect((await m.list(a)).some(x=>x.id===one.id)).toBe(true);
  await m.mutate(a,'update',{id:one.id,expected_version:4,content:'明确恢复之后可编辑'},'user:fixture');expect((await m.get(a,one.id)).version).toBe(5);
 }
});
it('pending proposals cannot bypass superseded protection through approval or refreshed CAS; rejecting remains safe',async()=>{
 const one=await memory(),review=new MemoryReviewService(t.db),tid=await task();
 const p=await review.stage(tid,{kind:'modify',target_id:one.id,target_version:1,payload:{content:'尚未审核的新内容'}});await t.pool.query("UPDATE memory_review_v1 SET status='pending' WHERE id=$1",[p.id]);
 await r.mutate(a,'split',split(one));await expect(review.decide(a,p.id!,{expected_version:1},'fixture',true)).rejects.toMatchObject({code:'conflict'});
 await review.edit(a,p.id!,{expected_version:1,payload:{content:'尚未审核的新内容'},refresh_base:true},'fixture');await expect(review.decide(a,p.id!,{expected_version:2},'fixture',true)).rejects.toMatchObject({code:'invalid_state'});
 for(const kind of['append','modify','delete'])await expect(review.stage(tid,{kind,target_id:one.id,target_version:2,payload:kind==='delete'?{}:{content:'不可新增草稿'}})).rejects.toMatchObject({code:'invalid_state'});
 await review.decide(a,p.id!,{expected_version:2},'fixture',false);expect((await m.get(a,one.id))).toMatchObject({content:one.content,version:2,lifecycle_state:'superseded'});
});
it('invalid later split parts roll back earlier creations, links, versions and index invalidation',async()=>{
 const one=await memory(),args=split(one);args.parts[1]!.content='';await expect(r.mutate(a,'split',args)).rejects.toThrow();expect((await m.list(a)).filter(x=>x.section==='DAILY')).toHaveLength(1);expect(await r.list(a)).toEqual([]);expect((await m.get(a,one.id)).version).toBe(1);
});
it('concurrent split, merge and edit use CAS; stale sources never partially commit',async()=>{
 const one=await memory();const results=await Promise.allSettled([r.mutate(a,'split',split(one)),r.mutate(a,'split',split(one))]);expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 const two=await memory('第三章'),three=await memory('第四章');await m.mutate(a,'update',{id:three.id,expected_version:1,content:'新的正文'});
 await expect(r.mutate(a,'merge',{...base(),sources:[{id:two.id,expected_version:1},{id:three.id,expected_version:1}],result:spec('合并'),retain_sources:false})).rejects.toThrow();expect((await m.get(a,two.id)).version).toBe(1);
});
it('merge can retain sources, and preserves opinion ownership/reason without crossing categories',async()=>{
 const one=await memory('观点一','AI_OPINIONS'),two=await memory('观点二','AI_OPINIONS');
 const result=await r.mutate(a,'merge',{...base(),sources:[{id:one.id,expected_version:1},{id:two.id,expected_version:1}],result:spec('合并观点'),retain_sources:true});expect(result.created).toHaveLength(1);expect((await m.get(a,one.id)).lifecycle_state).toBe('active');
 const other=await memory('用户观点','USER_OPINIONS');await expect(r.mutate(a,'merge',{...base(),sources:[{id:one.id,expected_version:1},{id:other.id,expected_version:1}],result:spec(),retain_sources:false})).rejects.toThrow();
});
it('fixed cards cannot be split/merged or implicitly edited, but may have an explicit relationship',async()=>{
 const anchor=(await m.anchors(a))[0]!,one=await memory();await expect(r.mutate(a,'split',split(anchor))).rejects.toThrow();
 const args={...base(),from_id:anchor.id,from_version:anchor.version,to_id:one.id,to_version:1,kind:'same_topic'};expect((await r.mutate(a,'link',args)).relation_ids).toHaveLength(1);expect((await m.get(a,anchor.id)).version).toBe(anchor.version);
});
it('cross-agent IDs and self links are rejected; tool permissions cannot be bypassed through memory_create',async()=>{
 const one=await memory();const other=(await new ActorRepository(t.db).create({slug:'fictional-other',name:'另一虚构伙伴'})).id;await m.saveSettings(other,{memory:'managed',tools:{}});const foreign=await m.mutate(other,'create',{section:'DAILY',...spec()})as{id:string};
 await expect(r.mutate(a,'link',{...base(),from_id:one.id,from_version:1,to_id:foreign.id,to_version:1,kind:'revises'})).rejects.toThrow();
 await expect(r.mutate(a,'link',{...base(),from_id:one.id,from_version:1,to_id:one.id,to_version:1,kind:'same_topic'})).rejects.toThrow();
 await m.saveSettings(a,{memory:'managed',tools:{memory_link:false}});await expect(m.mutate(a,'create',{section:'DAILY',...spec(),related_to:[{id:one.id,expected_version:1,kind:'continues'}]})).rejects.toThrow();expect(await r.list(a)).toEqual([]);
});
it('links have canonical symmetry, immutable provenance, removal CAS, and deleted endpoints do not leak',async()=>{
 const one=await memory(),two=await memory('第二章');const args={...base(),from_id:one.id,from_version:1,to_id:two.id,to_version:1,kind:'same_topic'};await r.mutate(a,'link',args);await r.mutate(a,'link',{...args,...base(),from_id:two.id,to_id:one.id});const list=await r.list(a);expect(list).toHaveLength(1);
 await expect(r.mutate(a,'link',{...args,...base(),remove:true,relation_version:2})).rejects.toThrow();await r.mutate(a,'link',{...args,...base(),remove:true,relation_version:1});expect(await r.list(a)).toEqual([]);expect((await t.pool.query('SELECT removed_at FROM memory_relation_v2')).rows[0].removed_at).toBeTruthy();
 await r.mutate(a,'link',{...args,...base()});await m.mutate(a,'delete',{id:two.id,expected_version:1});expect(await r.list(a)).toEqual([]);
});
async function task(){const cid=(await new ConversationRepository(t.db).create({agentId:a})).id,id=ulid();await t.pool.query("INSERT INTO rotation_task_v1(id,agent_id,conversation_id,mode,status,stage,trigger_epoch_key,snapshot,range_snapshot) VALUES($1,$2,$3,'auto','running','reviewing_context',$4,'{}',$5)",[id,a,cid,ulid(),JSON.stringify({source_ids:['fictional-message']})]);return id;}
it('background relation drafts publish only on success and approval rechecks every source; rejects and conflicts preserve formal data',async()=>{
 const one=await memory(),args=split(one),review=new MemoryReviewService(t.db),taskId=await task();const p=await review.stage(taskId,{kind:'modify',payload:{entity:'memory_relation',operation:'split',request:args}});expect((await review.list(a)).proposals).toEqual([]);expect(await r.list(a)).toEqual([]);
 await t.pool.query("UPDATE memory_review_v1 SET status='pending' WHERE id=$1",[p.id]);await m.mutate(a,'update',{id:one.id,expected_version:1,content:'用户后来改动'});
 await expect(review.decide(a,p.id!,{expected_version:1},'fixture',true)).rejects.toThrow();expect(await r.list(a)).toEqual([]);
 const updated=await review.edit(a,p.id!,{expected_version:1,payload:{entity:'memory_relation',operation:'split',request:args},refresh_base:true},'fixture');expect(updated.target_version).toBe(2);
 await review.decide(a,p.id!,{expected_version:2},'fixture',true);expect(await r.list(a)).toHaveLength(2);
});
it('USER_OPINIONS relation proposals still require actual user confirmation and rejection changes nothing',async()=>{
 const one=await memory('用户观点','USER_OPINIONS'),review=new MemoryReviewService(t.db),p=await review.stage(await task(),{kind:'modify',payload:{entity:'memory_relation',operation:'split',request:split(one)}});await t.pool.query("UPDATE memory_review_v1 SET status='pending' WHERE id=$1",[p.id]);
 await expect(review.decide(a,p.id!,{expected_version:1},'fixture',true)).rejects.toThrow();expect(await r.list(a)).toEqual([]);await review.decide(a,p.id!,{expected_version:1},'fixture',false);expect((await m.get(a,one.id)).version).toBe(1);
});
it('the same model declarations and registry validate API and MCP Bridge calls; unknown fields fail closed',async()=>{
 for(const name of ['memory_link','memory_split','memory_merge']){expect(MEMORY_DECLARATIONS.find(t=>t.name===name)?.parameters).toMatchObject({additionalProperties:false});expect(()=>validateMemoryArguments(name,{bogus:true})).toThrow();}
 const registry=new ToolRegistry();registerMemoryTools(registry,m);const one=await memory();const result=await registry.resolve('memory_split')!.handler({toolName:'memory_split',arguments:split(one)},{agentId:a,toolCallId:ulid()});expect(result.status).toBe('completed');expect(await r.list(a)).toHaveLength(2);
});
it('new relation table grants are explicit and sufficient for a non-owner app role',async()=>{
 const one=await memory(),two=await memory('另一本虚构书');
 const role='fictional_relation_'+ulid().toLowerCase(),client=await t.pool.connect();await client.query('CREATE ROLE '+role+' NOSUPERUSER NOCREATEDB');
 try{await client.query('GRANT USAGE ON SCHEMA public TO '+role);await client.query('GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO '+role);await client.query('REVOKE ALL ON memory_relation_v2 FROM '+role);await client.query('SET ROLE '+role);await expect(client.query('SELECT * FROM memory_relation_v2 LIMIT 1')).rejects.toThrow();await client.query('RESET ROLE');
  const raw=readFileSync('ops/memory-relations/grant-application.sql','utf8'),grant=raw.slice(raw.indexOf('BEGIN;')+6,raw.indexOf('COMMIT;')).replaceAll(':"app_role"',role);await client.query(grant);await client.query('SET ROLE '+role);expect((await client.query('SELECT count(*)::int n FROM memory_relation_v2')).rows[0].n).toBe(0);
  const roleService=new MemoryRelationService(drizzle(client,{schema}));await roleService.mutate(a,'link',{...base(),from_id:one.id,from_version:1,to_id:two.id,to_version:1,kind:'same_topic'},'user:fixture');expect((await client.query('SELECT count(*)::int n FROM memory_relation_v2')).rows[0].n).toBe(1);
 }finally{await client.query('RESET ROLE');await client.query('DROP OWNED BY '+role);await client.query('DROP ROLE '+role);client.release();}
});
it.each([false,true])('lifecycle invalidation preserves explicit independent index activation=%s',async enabled=>{
 await t.pool.query('ALTER TABLE managed_memory ENABLE TRIGGER memory_vector_memory_v2');
 await t.pool.query("INSERT INTO memory_retrieval_config_v2(agent_id,mode,consents,embedding_enabled) VALUES($1,'off',$2,$3)",[a,JSON.stringify({index:{allowed:true}}),enabled]);
 const one=await memory();await t.pool.query("INSERT INTO memory_embedding_index_v2(agent_id,memory_id,memory_version,append_epoch,content_hash,fingerprint,dimensions,state) VALUES($1,$2,1,0,'fictional','fictional',3,'ready')",[a,one.id]);
 const made=await r.mutate(a,'split',split(one));expect((await t.pool.query('SELECT state FROM memory_embedding_index_v2 WHERE memory_id=$1',[one.id])).rows[0].state).toBe('stale');expect((await t.pool.query('SELECT status FROM memory_embedding_job_v2 WHERE memory_id=$1',[one.id])).rows[0]?.status).toBe(enabled?'cancelled':undefined);
 expect((await t.pool.query("SELECT count(*)::int n FROM memory_embedding_job_v2 WHERE memory_id=ANY($1) AND status='queued'",[(made.created as {id:string}[]).map(x=>x.id)])).rows[0].n).toBe(enabled?2:0);
});
it('editing a review cannot substitute sources/entity or silently bypass its frozen source versions',async()=>{
 const one=await memory(),other=await memory('另一来源'),review=new MemoryReviewService(t.db),args=split(one),p=await review.stage(await task(),{kind:'modify',payload:{entity:'memory_relation',operation:'split',request:args}});await t.pool.query("UPDATE memory_review_v1 SET status='pending' WHERE id=$1",[p.id]);
 await expect(review.edit(a,p.id!,{expected_version:1,payload:{entity:'memory_relation',operation:'split',request:{...args,id:other.id}}},'fixture')).rejects.toThrow();
 await expect(review.edit(a,p.id!,{expected_version:1,payload:{content:'换成普通修改'}},'fixture')).rejects.toThrow();
 await m.mutate(a,'update',{id:one.id,expected_version:1,content:'并发新版本'});await review.edit(a,p.id!,{expected_version:1,payload:{entity:'memory_relation',operation:'split',request:{...args,expected_version:2}}},'fixture');
 await expect(review.decide(a,p.id!,{expected_version:2},'fixture',true)).rejects.toThrow();expect(await r.list(a)).toEqual([]);
});
