import {beforeAll,beforeEach,afterAll,it,expect} from 'vitest';
import {writeFileSync,mkdirSync} from 'node:fs';
import {createTestDb,resolveTestDatabaseUrl,type TestDb} from './helpers/test-db.js';
import {ActorRepository} from '../src/repository/index.js';
import {scorePagedCorpus} from '../src/memory-retrieval/reviewer/scoring.js';
import {recallCandidate} from '../src/memory-retrieval/candidates.js';
import {ManagedMemoryService} from '../src/managed-memory/service.js';
import {digest} from '../src/memory-retrieval/projection.js';
import type {VectorEvidence,Scope} from '../src/memory-retrieval/scoring-experiment/types.js';
let t:TestDb,a:string;
const measurements:Record<string,unknown>[]=[];
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});
beforeEach(async()=>{await t.truncateAll();a=(await new ActorRepository(t.db).create({slug:'fictional-quality',name:'虚构伙伴'})).id;await new ManagedMemoryService(t.db).saveSettings(a,{memory:'managed',tools:{}});});
afterAll(async()=>{await t.pool.end();mkdirSync('reports/memory-recall-checkup-quality-20261117',{recursive:true});writeFileSync('reports/memory-recall-checkup-quality-20261117/mock-metrics.json',JSON.stringify({synthetic_only:true,paid_calls:0,measurements},null,2));});
const scope=():Scope=>({agentId:a,sourceKey:'frozen-epoch',currentSourceKey:'frozen-epoch',retainedMessages:[],nativeReferences:[]});
async function seed(n:number){await t.pool.query(`INSERT INTO managed_memory(id,agent_id,space,section,type,title,content,keywords,read_policy) SELECT 'fictional-q-'||lpad(i::text,6,'0'),$1,'DAILY','DAILY','NORMAL','日常片段 '||i,CASE WHEN i<=180 THEN '克咪曾记录不同的日常片段编号 '||i ELSE '无关天文观测编号 '||i END,CASE WHEN i<=180 THEN '["克咪"]'::jsonb ELSE '["天文"]'::jsonb END,'RECALL' FROM generate_series(1,$2)i`,[a,n]);}
async function memory(title:string,content:string,keywords:string[]=[title]){return await new ManagedMemoryService(t.db).mutate(a,'create',{section:'DAILY',title,content,keywords,read_policy:'RECALL'}) as {id:string;version:number};}
async function score(current:string,auxiliary?:string,vectors:VectorEvidence[]=[],s=scope()) {return scorePagedCorpus(t.db,a,s,{current,auxiliary,sourceKey:s.sourceKey},vectors,{keywordIds:[],vectorIds:[]},new AbortController().signal);}
it.each([500,2000,5000])('compares weak nickname overlap against labelled tail recall at %s rows without top-K',async n=>{
 await seed(n);const relevant=await memory('蓝莓灯塔约定','克咪和猫猫约定再去蓝莓灯塔看海',['蓝莓灯塔']);
 const started=performance.now(),rss=process.memoryUsage().rss;const out=await score('克咪，蓝莓灯塔的约定还记得吗');
 expect(out.bm25Count).toBeGreaterThanOrEqual(181);expect(out.candidates.map(c=>c.id)).toEqual([relevant.id]);
 expect(out.candidates[0]).toMatchObject({eligible_for_review:true,review_evidence:{reason:'current_lexical_evidence'}});
 expect(out.diagnostics.rejected_weak).toBeGreaterThanOrEqual(180);
 expect(JSON.stringify(out.diagnostics)).not.toMatch(/克咪|灯塔/);
 measurements.push({corpus:n+1,old_positive_rank_candidates:out.bm25Count,new_qualified:out.candidates.length,labelled_relevant:1,relevant_found:1,false_positives:0,elapsed_ms:Math.round(performance.now()-started),rss_delta_bytes:process.memoryUsage().rss-rss});
},120000);
it('retains rare body mentions, vector-only and dual evidence; rejects stale vectors and greeting-only queries',async()=>{
 await seed(500);const tail=await memory('原文','记录了罕见的霁岚舟'),semantic=await memory('远处','同一件事情的另一种表达');
 expect((await score('霁岚舟')).candidates.map(c=>c.id)).toContain(tail.id);
 const live=(await recallCandidate(t.db,a,semantic.id))!;
 const vector:VectorEvidence={sourceKey:scope().sourceKey,queryHash:digest('记得那次远航吗'),provenance:'current',hits:[{id:live.id,stamp:live,distance:.2}]};
 expect((await score('记得那次远航吗',undefined,[vector])).candidates).toEqual(expect.arrayContaining([expect.objectContaining({id:live.id,review_evidence:{reason:'current_vector',current:expect.any(Object),auxiliary:expect.any(Object)}})]));
 const bad=structuredClone(vector);bad.hits[0]!.stamp.version++;expect((await score('记得那次远航吗',undefined,[bad])).candidates.map(c=>c.id)).not.toContain(live.id);
 expect((await score('constructor')).candidates).toEqual([]);expect((await score('抱抱')).candidates).toEqual([]);expect((await score('她怎么样了')).candidates).toEqual([]);
});
it('uses only supplied effective auxiliary topic and wires E1/B1 without querying older epochs',async()=>{
 await seed(500);const tail=await memory('蓝莓灯塔','蓝莓灯塔的后续已经安排好',['蓝莓灯塔']);
 const out=await score('上次那个','蓝莓灯塔');expect(out.candidates.map(c=>c.id)).toContain(tail.id);expect(out.candidates.find(c=>c.id===tail.id)!.features.B1).toBeGreaterThan(0);
 const live=(await recallCandidate(t.db,a,tail.id))!;const v:VectorEvidence={sourceKey:scope().sourceKey,queryHash:digest('蓝莓灯塔'),provenance:'auxiliary',hits:[{id:live.id,stamp:live,distance:.25}]};
 expect((await score('她怎么样了','蓝莓灯塔',[v])).candidates.find(c=>c.id===tail.id)!.features.E1).toBeGreaterThan(0);
 expect((await score('她怎么样了')).candidates).toEqual([]);expect((await score('新的无关完整话题','蓝莓灯塔',[v])).candidates.map(c=>c.id)).not.toContain(tail.id);
});
it('extracts real Unicode tail/append evidence while keeping full canonical content and stamps',async()=>{
 await seed(50);const target=await memory('长记忆','🐱平静日常。'.repeat(800));const m=new ManagedMemoryService(t.db);await m.mutate(a,'append',{id:target.id,expected_version:1,content:'后来我们约定在星砂桥见面。'});
 const out=await score('星砂桥'),item=out.candidates.find(c=>c.id===target.id)!;
 expect(item.excerpt).toContain('星砂桥');expect(item.excerpt).toContain('后来我们约定');expect(item).toMatchObject({truncated:true,mode:'matched_windows'});
 const full=(await recallCandidate(t.db,a,target.id))!;expect(full.body.length).toBeGreaterThan(4000);expect(item.content_hash).toBe(full.contentHash);expect(item.append_epoch).toBe(full.appendEpoch);
});

it('uses the undelivered corpus as the DF denominator after native-context dedup',async()=>{
 await seed(50);const target=await memory('蓝莓灯塔','蓝莓灯塔的约定',['蓝莓灯塔']),s=scope();
 const {recallCandidatePages}=await import('../src/memory-retrieval/candidates.js');
 for await(const page of recallCandidatePages(t.db,a))for(const c of page)if(c.id!==target.id)s.nativeReferences.push({id:c.id,contentHash:digest(c.deliveryContent),memoryVersion:c.version,generationId:'fictional-proven',createdAt:new Date().toISOString()});
 const result=await score('蓝莓灯塔',undefined,[],s);expect(result.delivered).toBe(50);expect(result.diagnostics).toMatchObject({corpus_count:51,evidence_corpus_count:1});expect(result.candidates.map(c=>c.id)).toEqual([target.id]);
});
