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
 expect(JSON.stringify(await s.get(a,m.id))).not.toContain('fictional old');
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
it('stale user opinion proposals cannot overwrite an explicit newer edit and can be rejected',async()=>{
 const m=await s.mutate(a,'create',{section:'USER_OPINIONS',title:'虚构社会观点',content:'initial',read_policy:'ALWAYS'},'user:fixture')as{id:string};
 const p=await s.mutate(a,'change_opinion',{id:m.id,expected_version:1,new_content:'guess',reason:'claimed consent',change_kind:'change'})as{proposal_id:string};
 await s.mutate(a,'change_opinion',{id:m.id,expected_version:1,new_content:'explicit user text',reason:'用户明确编辑',change_kind:'correction'},'user:fixture');
 await expect(s.confirmProposal(a,p.proposal_id,'fixture')).rejects.toThrow();expect((await s.get(a,m.id)).content).toBe('explicit user text');
 await s.rejectProposal(a,p.proposal_id,'fixture');expect(await s.proposals(a)).toEqual([]);
 await s.confirmProposal(a,p.proposal_id,'fixture');expect((await s.get(a,m.id)).content).toBe('explicit user text');
});
it('distinguishes all opinion changes and withdrawal while retaining old append and opinion history',async()=>{
 const m=await write(a,'create',{section:'AI_OPINIONS',title:'虚构哲学及审美',content:'first',read_policy:'ALWAYS'})as{id:string};
 for(const kind of ['fact_update','correction','change'])await s.mutate(a,'change_opinion',{id:m.id,expected_version:(await s.get(a,m.id)).version,new_content:kind,reason:'fictional evidence '+kind,change_kind:kind});
 await write(a,'append',{id:m.id,content:'past supplement'});
 await s.mutate(a,'change_opinion',{id:m.id,expected_version:(await s.get(a,m.id)).version,new_content:'',reason:'明确撤回虚构观点',change_kind:'withdrawal'});
 expect((await s.get(a,m.id)).appends).toEqual([]);expect((await s.get(a,m.id)).content).toBe('');
 expect((await t.pool.query('select count(*)::int n from memory_revision_v03 where memory_id=$1',[m.id])).rows[0].n).toBe(4);
 expect((await s.history(a,m.id)).items.filter(h=>h.operation==='change_opinion').map(h=>h.change_kind)).toEqual(['withdrawal','change','correction','fact_update']);
});
it('bounds social search and person event details without changing management responses',async()=>{
 const person=await s.social(a,'person_create',{owner:'ASSISTANT',name:'fictional',opinion:'private full body '.repeat(60)})as{id:string};
 for(let n=0;n<24;n++)await s.social(a,'event_create',{person_id:person.id,title:'event '+n,content:'long fictional event '.repeat(50),keywords:['fixture']});
 const summaries=await s.socialTool(a,'event_search',{person_id:person.id})as Array<Record<string,unknown>>;expect(summaries).toHaveLength(20);expect(summaries.every(e=>!e.content&&String(e.snippet).length<=180)).toBe(true);
 const detail=await s.socialTool(a,'person_get',{id:person.id,limit:2})as{events:unknown[];has_more:boolean};expect(detail.events).toHaveLength(2);expect(detail.has_more).toBe(true);
 const full=await s.socialTool(a,'person_get',{id:person.id,event_id:summaries[0]!.id})as{events:Array<{content:string}>};expect(full.events[0]!.content.length).toBeGreaterThan(180);
 expect((await s.social(a,'person_get',{id:person.id})as{events:unknown[]}).events).toHaveLength(24);
});
it('soft-deleted memories retain their history and can be restored without erasing the deletion audit',async()=>{
 const m=await write(a,'create',{section:'DAILY',title:'fixture',content:'before deletion',read_policy:'ALWAYS'})as{id:string};
 await write(a,'delete',{id:m.id});await expect(s.get(a,m.id)).rejects.toThrow();
 const page=await s.history(a,m.id);expect(page.items[0]!.operation).toBe('delete');
 await s.mutate(a,'restore',{id:m.id,expected_version:page.current_version,history_id:page.items[0]!.id},'user:fixture');
 expect((await s.get(a,m.id)).content).toBe('before deletion');expect((await s.history(a,m.id)).items.map(h=>h.operation)).toEqual(['restore','delete','create']);
});

it('honors clears recorded before append epochs existed without erasing legacy append history',async()=>{
 const m=(await s.anchors(a))[0]!;
 await t.pool.query("insert into memory_append_v03(id,memory_id,content,created_at) values('legacy-append',$1,'old legacy supplement','2020-01-01')",[m.id]);
 await t.pool.query("insert into memory_mutation_v03(id,agent_id,memory_id,action,before_state,created_at) values('legacy-clear',$1,$2,'clear',$3::jsonb,'2020-01-02')",[a,m.id,JSON.stringify({...m,content:'old legacy body'})]);
 expect((await s.get(a,m.id)).appends).toEqual([]);expect(JSON.stringify(await recall())).not.toContain('old legacy');expect(await s.search(a,{query:'old legacy supplement'})).toEqual([]);
 expect((await s.appendHistory(a,m.id)).items[0]).toMatchObject({content:'old legacy supplement',currently_active:false});
 await write(a,'append',{id:m.id,content:'new legacy supplement'});expect(JSON.stringify((await s.get(a,m.id)).appends)).toContain('new legacy supplement');
 expect(JSON.stringify((await s.get(a,m.id)).appends)).not.toContain('old legacy supplement');
});
it('returns the stored before/after/reason of legacy opinion revisions without inventing a restorable append snapshot',async()=>{
 const m=await write(a,'create',{section:'AI_OPINIONS',title:'legacy fixture',content:'second',read_policy:'ALWAYS'})as{id:string};
 const current=await s.get(a,m.id);
 await t.pool.query("insert into memory_revision_v03(id,memory_id,old_content,new_content,reason,source,created_at) values('legacy-opinion-revision',$1,'first','second','legacy evidence','legacy-known-source','2020-01-01 00:00:00.123456+00')",[m.id]);
 await t.pool.query("insert into memory_mutation_v03(id,agent_id,memory_id,action,before_state,created_at) values('legacy-opinion-mutation',$1,$2,'change_opinion',$3::jsonb,'2020-01-01 00:00:00.123456+00')",[a,m.id,JSON.stringify({...current,content:'first'})]);
 const h=await s.historyDetail(a,m.id,'legacy-opinion-mutation');expect(h).toMatchObject({before:{content:'first'},after:{content:'second'},reason:'legacy evidence',source:'legacy-known-source',legacy:true,restorable:false});
 await expect(s.mutate(a,'restore',{id:m.id,expected_version:current.version,history_id:h.id},'user:fixture')).rejects.toThrow();
});
it('protects person and event edits against stale overwrites without changing other assistants',async()=>{
 const p=await s.social(a,'person_create',{owner:'ASSISTANT',name:'initial'})as{id:string;version:number};
 const writes=await Promise.allSettled([s.social(a,'person_update',{id:p.id,expected_version:1,name:'one'}),s.social(a,'person_update',{id:p.id,expected_version:1,name:'two'})]);expect(writes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
 const e=await s.social(a,'event_create',{person_id:p.id,title:'fixture',content:'fixture'})as{id:string;version:number};
 await s.social(a,'event_update',{id:e.id,expected_version:e.version,title:'changed'});
 await expect(s.social(a,'event_delete',{id:e.id,expected_version:e.version})).rejects.toThrow();
 const detail=await s.social(a,'person_get',{id:p.id})as{version:number;events:Array<{id:string;title:string}>};expect(detail.version).toBe(2);expect(detail.events[0]!.title).toBe('changed');
});

it('restores ordinary memory classification and metadata with the selected full version',async()=>{
 const m=await s.mutate(a,'create',{section:'DAILY',title:'original title',content:'original body',keywords:['original'],read_policy:'RECALL'})as{id:string;version:number};
 const original=(await s.history(a,m.id)).items[0]!;
 await s.mutate(a,'update',{id:m.id,expected_version:m.version,section:'AGREEMENTS',title:'new title',keywords:['new'],read_policy:'MANUAL'});
 const current=await s.get(a,m.id);
 await s.mutate(a,'restore',{id:m.id,expected_version:current.version,history_id:original.id},'user:fixture');
 expect(await s.get(a,m.id)).toMatchObject({section:'DAILY',space:'DAILY',type:'NORMAL',title:'original title',content:'original body',keywords:['original'],read_policy:'RECALL'});
 expect((await s.history(a,m.id)).items).toHaveLength(3);
});
