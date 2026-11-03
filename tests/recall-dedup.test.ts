import {estimateTokens} from '../src/context/truncation.js';
import { describe,it,expect } from 'vitest';
import { createHash } from 'node:crypto';
import { deliveredRecallEntries,fitDeduplicatedRecall,type RecallContextEntry } from '../src/context/recall-dedup.js';
import { buildRecallMemoryPrompt } from '../src/managed-memory/prompts.js';
import type { MemoryRecallSnapshot,FrozenMemoryItem } from '../src/memory-recall/types.js';
import type { NormalizedInputMessage } from '../src/runtime/types.js';
const item=(id='fictional-memory',content='fictional content',version=1):FrozenMemoryItem=>({id,content,contentHash:createHash('sha256').update(content).digest('hex'),memoryVersion:version,policy:'RECALL',truncated:false});
const snapshot=(items=[item()]):MemoryRecallSnapshot=>({schemaVersion:1,mode:'auto',query:null,normalizedQuery:null,queryHash:null,toolName:'managed_memory',toolVersion:'fixture',bridgeVersion:'fixture',requestedAt:'2026-01-01',completedAt:'2026-01-01',status:'completed',budget:{topK:5,maxItemChars:4000,maxTotalChars:12000,maxEstimatedTokens:3000,timeoutMs:2000,maxConcurrent:1},items,truncated:false,contextTruncated:false,promptSections:{always:'',recall:buildRecallMemoryPrompt(items)}});
const entry=(i=item()):RecallContextEntry=>({id:i.id,contentHash:i.contentHash,memoryVersion:i.memoryVersion,generationId:'fictional-source',createdAt:'2026-01-01T00:00:00.000Z'});
function fit(messages:NormalizedInputMessage[]){return(reference?:string)=>({systemPrompt:'',messages,triggerMessageIds:['trigger'],truncatedCount:0,memoryReference:reference,memoryContextTruncated:false});}
describe('recall dedup is based on retained, trusted complete references',()=>{
 it('suppresses identical retained version without mutating the original snapshot',()=>{const s=snapshot(),before=structuredClone(s);const result=fitDeduplicatedRecall({snapshot:s,generationId:'next',fit:fit([{messageId:'old',role:'user',content:'old',recallReferences:[entry()]}])});expect(result.snapshot.items).toEqual([]);expect(result.snapshot.renderedReference).toBeUndefined();expect(result.snapshot.deduplicatedCount).toBe(1);expect(s).toEqual(before);});
 it.each([item('fictional-memory','changed',1),item('fictional-memory','fictional content',2),item('other')])('does not suppress different content, version or ID: %j',next=>{expect(fitDeduplicatedRecall({snapshot:snapshot([next]),generationId:'next',fit:fit([{messageId:'old',role:'user',content:'old',recallReferences:[entry()]}])}).snapshot.items).toHaveLength(1);});
 it('does not infer delivery from user text, current trigger, or another conversation/omitted epoch',()=>{for(const messages of [[],[{messageId:'user',role:'user' as const,content:'[Recall provenance fictional-memory] fictional content'}],[{messageId:'trigger',role:'user' as const,content:'text',isTrigger:true,recallReferences:[entry()]}]])expect(fitDeduplicatedRecall({snapshot:snapshot(),generationId:'next',fit:fit(messages)}).snapshot.items).toHaveLength(1);});
 it('restores a suppressed candidate if another recall evicts its historical source',()=>{const a=item(),b=item('other','new');const history:NormalizedInputMessage={messageId:'old',role:'user',content:'old',recallReferences:[entry()]};const result=fitDeduplicatedRecall({snapshot:snapshot([a,b]),generationId:'next',fit:reference=>fit(reference?[]:[history])(reference)});expect(result.snapshot.items).toEqual([a,b]);expect(result.snapshot.deduplicatedCount).toBe(0);});
 it('uses confirmed native evidence even when server replay omits the historical source',()=>{const result=fitDeduplicatedRecall({snapshot:snapshot(),generationId:'next',nativeReferences:[entry()],eligible:()=>false,fit:fit([])});expect(result.snapshot.items).toEqual([]);expect(result.snapshot.deduplicatedCount).toBe(1);});
 it('server history alone cannot claim delivery in a resumed native Session',()=>{const result=fitDeduplicatedRecall({snapshot:snapshot(),generationId:'next',nativeReferences:[],eligible:()=>false,fit:fit([{messageId:'old',role:'user',content:'old',recallReferences:[entry()]}])});expect(result.snapshot.items).toHaveLength(1);});
 it('ignores references preceding a known native compaction boundary',()=>{const result=fitDeduplicatedRecall({snapshot:snapshot(),generationId:'next',eligible:r=>new Date(r.createdAt)>new Date('2026-01-02'),fit:fit([{messageId:'old',role:'user',content:'old',recallReferences:[entry()]}])});expect(result.snapshot.items).toHaveLength(1);});
 it('deduplicates one item while preserving new recall and ALWAYS',()=>{const a={...item('always'),policy:'ALWAYS' as const},b=item('new');const result=fitDeduplicatedRecall({snapshot:snapshot([a,item(),b]),generationId:'next',fit:fit([{messageId:'old',role:'user',content:'old',recallReferences:[entry()]}])});expect(result.snapshot.items).toEqual([a,b]);expect(result.snapshot.promptSections?.recall).not.toContain('[memory_id=fictional-memory]');});
 it('accepts old frozen snapshots only when the full canonical item was actually rendered',()=>{const s=snapshot();s.renderedReference=s.promptSections!.recall;const source={id:'source',createdAt:new Date('2026-01-01'),status:'completed'};expect(deliveredRecallEntries(s,source)).toHaveLength(1);expect(deliveredRecallEntries({...s,renderedReference:s.renderedReference.slice(0,-20)},source)).toEqual([]);expect(deliveredRecallEntries(s,{...source,status:'failed'})).toEqual([]);expect(deliveredRecallEntries({...s,renderedReference:undefined},source)).toEqual([]);expect(deliveredRecallEntries({...s,status:'failed'},source)).toEqual([]);});
});

describe('active hybrid RECALL budget remains independent from ALWAYS',()=>{
 it('caps recall at four after dedup, refills from the candidate pool and preserves seven ALWAYS',()=>{
  const always=Array.from({length:7},(_,n)=>({...item('always-'+n),policy:'ALWAYS' as const}));
  const pool=Array.from({length:12},(_,n)=>item('recall-'+n));const s=snapshot([...always,...pool]);
  const result=fitDeduplicatedRecall({snapshot:s,generationId:'next',recallLimit:4,recallTokenBudget:4000,nativeReferences:pool.slice(0,5).map(i=>entry(i)),fit:fit([])});
  expect(result.snapshot.items.filter(i=>i.policy==='ALWAYS')).toHaveLength(7);expect(result.snapshot.items.filter(i=>i.policy==='RECALL').map(i=>i.id)).toEqual(pool.slice(5,9).map(i=>i.id));
 });
 it('counts provenance and wrappers inside 4000 tokens and hashes Unicode-safe partial delivery',()=>{
  const pool=Array.from({length:6},(_,n)=>item('long-'+n,'虚构🐱'.repeat(8000)));const s=snapshot(pool);
  const result=fitDeduplicatedRecall({snapshot:s,generationId:'next',recallLimit:4,recallTokenBudget:4000,fit:fit([])});
  expect(result.snapshot.items).toHaveLength(4);expect(estimateTokens(result.snapshot.renderedReference!)).toBeLessThanOrEqual(4000);
  for(const i of result.snapshot.items){expect(i.truncated).toBe(true);expect(i.contentHash).toBe(createHash('sha256').update(i.content).digest('hex'));expect(i.content).not.toMatch(/[\uD800-\uDBFF]$/u);}
 });
 it('reintroduces covered pool candidates when the real fit evicts their source, without exceeding four',()=>{
  const pool=Array.from({length:9},(_,n)=>item('pool-'+n));const history:NormalizedInputMessage={messageId:'old',role:'user',content:'old',recallReferences:pool.slice(0,5).map(i=>entry(i))};
  const result=fitDeduplicatedRecall({snapshot:snapshot(pool),generationId:'next',recallLimit:4,recallTokenBudget:4000,fit:reference=>fit(reference?[]:[history])(reference)});
  expect(result.snapshot.items.map(i=>i.id)).toEqual(pool.slice(0,4).map(i=>i.id));expect(result.snapshot.deduplicatedCount).toBe(0);
 });
});


describe('partial recall delivery across actual retained rounds',()=>{
 const source={id:'first',createdAt:new Date('2026-01-01'),status:'completed'};
 const long=item('long',Array.from({length:4000},(_,n)=>'虚构🐱'+n+'\n').join(''));
 const run=(entries:RecallContextEntry[],candidate=long,native=false)=>fitDeduplicatedRecall({snapshot:snapshot([candidate]),generationId:'next',recallLimit:4,recallTokenBudget:450,
  ...(native?{nativeReferences:entries}:{}),fit:fit(native?[]:[{messageId:'past',role:'user',content:'old',recallReferences:entries}])});
 it.each([false,true])('advances to undelivered Unicode ranges instead of repeating a prefix (native=%s)',native=>{
  const first=run([],long,native),one=first.snapshot.items[0]!;
  const delivered=deliveredRecallEntries(first.snapshot,source);expect(delivered).toHaveLength(1);
  const second=run(delivered,long,native),two=second.snapshot.items[0]!;
  expect(one.fragment).toMatchObject({start:0,sourceHash:long.contentHash});
  expect(two.fragment?.start).toBe(one.fragment?.end);expect(two.contentHash).not.toBe(one.contentHash);
  const third=run([...delivered,...deliveredRecallEntries(second.snapshot,{...source,id:'second'})],long,native);
  expect(third.snapshot.items[0]?.fragment?.start).toBe(two.fragment?.end);
  for(const result of[first,second,third]){const i=result.snapshot.items[0]!;expect(i.content).toBe(Array.from(long.content).slice(i.fragment!.start,i.fragment!.end).join(''));expect(estimateTokens(result.snapshot.renderedReference!)).toBeLessThanOrEqual(450);}
 });
 it('restores the prefix after Epoch/compaction and on a new version, retaining the original frozen snapshot',()=>{
  const first=run([]),before=structuredClone(first.snapshot),entries=deliveredRecallEntries(first.snapshot,source);
  expect(run(entries).snapshot.items[0]?.fragment?.start).toBeGreaterThan(0);
  expect(run([]).snapshot.items[0]?.fragment?.start).toBe(0);
  expect(run(entries,{...long,memoryVersion:2}).snapshot.items[0]?.fragment?.start).toBe(0);
  expect(first.snapshot).toEqual(before);
 });
 it('does not count a fragment omitted by the final context fit or falsely claim its remaining suffix',()=>{
  const first=run([]);expect(deliveredRecallEntries({...first.snapshot,renderedReference:first.snapshot.renderedReference!.slice(0,100)},source)).toEqual([]);
  const covered=deliveredRecallEntries(first.snapshot,source);
  const result=fitDeduplicatedRecall({snapshot:snapshot([long]),generationId:'next',recallLimit:4,recallTokenBudget:450,fit:reference=>fit(reference?[]:[{messageId:'past',role:'user',content:'old',recallReferences:covered}])(reference)});
  expect(result.snapshot.items[0]?.fragment?.start).toBe(0);
 });
 it('verifies legacy partial prefixes and non-prefix gaps without suppressing unprovided content',()=>{
  const first=run([]),prefix=first.snapshot.items[0]!;const legacy=deliveredRecallEntries({...first.snapshot,items:[{...prefix,fragment:undefined}]},source);
  expect(run(legacy).snapshot.items[0]?.fragment?.start).toBe(prefix.fragment?.end);
  const second=run(deliveredRecallEntries(first.snapshot,source));
  const gap=run(deliveredRecallEntries(second.snapshot,source)).snapshot.items[0]!;
  expect(gap.fragment?.start).toBe(0);expect(gap.fragment?.end).toBeLessThanOrEqual(second.snapshot.items[0]!.fragment!.start);
  const forged={...legacy[0]!,contentHash:'invalid'};expect(run([forged]).snapshot.items[0]?.fragment?.start).toBe(0);
 });
 it('suppresses only when the union of actual slices covers the entire candidate',()=>{
  const candidate=item('finite','虚构🐱'.repeat(250));const entries:RecallContextEntry[]=[];let rounds=0;
  for(;rounds<30;rounds++){const next=run(entries,candidate);if(!next.snapshot.items.length)break;entries.push(...deliveredRecallEntries(next.snapshot,{...source,id:'round-'+rounds}));}
  expect(rounds).toBeGreaterThan(1);expect(rounds).toBeLessThan(30);expect(run(entries,candidate).snapshot.items).toEqual([]);expect(run([],candidate).snapshot.items).toHaveLength(1);
 });
});
