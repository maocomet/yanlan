import {beforeAll,beforeEach,afterAll,it,expect} from 'vitest';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{ActorRepository}from'../src/repository/index.js';
let t:TestDb,s:ManagedMemoryService,a:string;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);s=new ManagedMemoryService(t.db);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();a=(await new ActorRepository(t.db).create({slug:'memory-fixture',name:'虚构伙伴'})).id;await s.saveSettings(a,{memory:'managed',tools:{}});});
const recall=()=>s.recall({agentId:a,conversationId:'fixture',triggerText:'fixture',modeConfig:{},toolDeclarations:[]});
it('clear removes old append content from current reads and automatic recall without deleting history',async()=>{
 const m=(await s.anchors(a))[0]!;
 await s.mutate(a,'update',{id:m.id,content:'fictional old body'});
 await s.mutate(a,'append',{id:m.id,content:'fictional old append'});
 await s.mutate(a,'clear',{id:m.id});
 expect((await s.get(a,m.id)).appends).toEqual([]);
 expect(JSON.stringify(await recall())).not.toContain('fictional old');
 expect((await t.pool.query('select count(*)::int n from memory_append_v03 where memory_id=$1',[m.id])).rows[0].n).toBe(1);
 await s.mutate(a,'update',{id:m.id,content:'fictional new body'});
 await s.mutate(a,'append',{id:m.id,content:'fictional new append'});
 expect(JSON.stringify(await recall())).toContain('fictional new append');
 expect(JSON.stringify(await recall())).not.toContain('fictional old append');
});
it('tool search returns bounded summaries while management list retains full content',async()=>{
 for(let n=0;n<24;n++)await s.mutate(a,'create',{section:'DAILY',title:'fixture '+n,content:'long fictional body '.repeat(100),read_policy:'ALWAYS'});
 const results=await s.search(a,{});expect(results).toHaveLength(20);
 expect(await s.search(a,{limit:50})).toHaveLength(28);
 expect(results.every(r=>!('content'in(r as object))&&String((r as {snippet:string}).snippet).length<=180)).toBe(true);
 expect((await s.list(a)).some(m=>m.content.length>180)).toBe(true);
 await expect(s.search(a,{limit:1000})).rejects.toThrow();
});
