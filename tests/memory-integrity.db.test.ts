import {beforeAll,beforeEach,afterAll,it,expect} from 'vitest';
import{createTestDb,resolveTestDatabaseUrl,type TestDb}from'./helpers/test-db.js';
import{ManagedMemoryService}from'../src/managed-memory/service.js';
import{ActorRepository}from'../src/repository/index.js';
let t:TestDb,s:ManagedMemoryService,a:string;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);s=new ManagedMemoryService(t.db);});afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();a=(await new ActorRepository(t.db).create({slug:'memory-fixture',name:'虚构伙伴'})).id;await s.saveSettings(a,{memory:'managed',tools:{}});});
async function write(agentId:string,action:string,raw:Record<string,unknown>) {
  const current=action==='create'?undefined:await s.get(agentId,String(raw.id));
  return s.mutate(agentId,action,{...raw,...(current?{expected_version:current.version}:{}),...(action==='change_opinion'?{change_kind:'change'}:{})});
}
const recall=()=>s.recall({agentId:a,conversationId:'fixture',triggerText:'fixture',modeConfig:{},toolDeclarations:[]});
it('clear removes old append content from current reads and automatic recall without deleting history',async()=>{
 const m=(await s.anchors(a))[0]!;
 await write(a,'update',{id:m.id,content:'fictional old body'});
 await write(a,'append',{id:m.id,content:'fictional old append'});
 await write(a,'clear',{id:m.id});
 expect((await s.get(a,m.id)).appends).toEqual([]);
 expect(JSON.stringify(await recall())).not.toContain('fictional old');
 expect((await t.pool.query('select count(*)::int n from memory_append_v03 where memory_id=$1',[m.id])).rows[0].n).toBe(1);
 await write(a,'update',{id:m.id,content:'fictional new body'});
 await write(a,'append',{id:m.id,content:'fictional new append'});
 expect(JSON.stringify(await recall())).toContain('fictional new append');
 expect(JSON.stringify(await recall())).not.toContain('fictional old append');
});
it('tool search returns bounded summaries while management list retains full content',async()=>{
 for(let n=0;n<24;n++)await write(a,'create',{section:'DAILY',title:'fixture '+n,content:'long fictional body '.repeat(100),read_policy:'ALWAYS'});
 const results=await s.search(a,{});expect(results).toHaveLength(20);
 expect(await s.search(a,{limit:50})).toHaveLength(28);
 expect(results.every(r=>!('content'in(r as object))&&String((r as {snippet:string}).snippet).length<=180)).toBe(true);
 expect((await s.list(a)).some(m=>m.content.length>180)).toBe(true);
 await expect(s.search(a,{limit:1000})).rejects.toThrow();
});
it('rejects stale concurrent writes and retains more than three complete versions with safe restore',async()=>{
 const m=(await s.anchors(a))[0]!;
 const results=await Promise.allSettled([s.mutate(a,'update',{id:m.id,expected_version:1,content:'one'}),s.mutate(a,'update',{id:m.id,expected_version:1,content:'two'})]);
 expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 for(let n=0;n<6;n++)await write(a,'update',{id:m.id,content:'version '+n});
 const first=await s.history(a,m.id,undefined,3),second=await s.history(a,m.id,first.next_cursor!,3);
 expect(first.items).toHaveLength(3);expect(second.items).toHaveLength(3);
 expect(new Set([...first.items,...second.items].map(h=>h.id)).size).toBe(6);
 expect((await s.get(a,m.id)).revisions).toHaveLength(3);
 const target=second.items.at(-1)!;
 const current=await s.get(a,m.id);
 await s.mutate(a,'restore',{id:m.id,expected_version:current.version,history_id:target.id},'user:fixture');
 expect((await s.get(a,m.id)).content).toBe((target.after as {content:string}).content);
 expect((await s.history(a,m.id,undefined,50)).items).toHaveLength(8);
 await expect(s.mutate(a,'clear',{id:m.id,expected_version:current.version})).rejects.toThrow();
});
it('preserves append epochs across clear and restores complete preclear contents as a new history entry',async()=>{
 const m=(await s.anchors(a))[0]!;
 await write(a,'update',{id:m.id,content:'body before clear'});await write(a,'append',{id:m.id,content:'old appendix'});
 await write(a,'clear',{id:m.id});const cleared=(await s.history(a,m.id)).items[0]!;
 await write(a,'append',{id:m.id,content:'new appendix'});
 await s.mutate(a,'restore',{id:m.id,expected_version:(await s.get(a,m.id)).version,history_id:cleared.id,side:'before'},'user:fixture');
 const restored=await s.get(a,m.id);expect(restored.content).toBe('body before clear');expect(JSON.stringify(restored.appends)).toContain('old appendix');expect(JSON.stringify(restored.appends)).not.toContain('new appendix');
 expect((await t.pool.query('select count(*)::int n from memory_append_v03 where memory_id=$1',[m.id])).rows[0].n).toBe(3);
});
it('USER_OPINIONS tool changes require an independently confirmed proposal; claimed consent cannot authorize them',async()=>{
 const made=await s.mutate(a,'create',{section:'USER_OPINIONS',title:'用户的虚构科学观点',content:'first',read_policy:'ALWAYS'},'user:fixture') as {id:string;version:number};
 const result=await s.mutate(a,'change_opinion',{id:made.id,expected_version:made.version,new_content:'second',reason:'模型声称用户同意',change_kind:'change'}) as {proposal_id:string};
 expect((await s.get(a,made.id)).content).toBe('first');
 expect((await s.proposals(a))).toHaveLength(1);
 await s.confirmProposal(a,result.proposal_id,'fixture-user');
 expect((await s.get(a,made.id)).content).toBe('second');
 await s.confirmProposal(a,result.proposal_id,'fixture-user');expect((await s.get(a,made.id)).version).toBe(2);
 const ai=await write(a,'create',{section:'AI_OPINIONS',title:'科学',content:'first',read_policy:'ALWAYS'}) as {id:string};
 await write(a,'change_opinion',{id:ai.id,new_content:'second',reason:'虚构新证据'});
 expect((await s.get(a,ai.id)).content).toBe('second');
});
it('all four important cards preserve identity, reject deletion and duplicate creation, and allow clear and append',async()=>{
 const cards=await s.anchors(a);expect(cards).toHaveLength(4);
 for(const m of cards){
  await expect(s.mutate(a,'delete',{id:m.id,expected_version:m.version})).rejects.toThrow();
  await write(a,'update',{id:m.id,content:'protected fixture',section:'DAILY',read_policy:'MANUAL',keywords:['other'],title:'wrong title'});
  const saved=await s.get(a,m.id);expect(saved.section).toBe(m.section);expect(saved.read_policy).toBe('ALWAYS');expect(saved.title).toBe(m.title);
  await write(a,'append',{id:m.id,content:'extra fixture'});await write(a,'clear',{id:m.id});expect((await s.get(a,m.id)).appends).toEqual([]);
 }
 await expect(write(a,'create',{section:'INTIMACY',title:'duplicate',content:'x',read_policy:'ALWAYS',keywords:['__yanlan_intimacy_preferences']})).rejects.toThrow();
 await s.ensureFixed(a);expect(await s.anchors(a)).toHaveLength(4);
});
