import {it,expect} from 'vitest';
import {lexicalEvidence,qualifiesForReview,reviewExcerpt} from '../src/memory-retrieval/reviewer/quality.js';
import {buildRecallMemoryPrompt,buildAlwaysMemoryPrompt} from '../src/managed-memory/prompts.js';
import {planQuery,lacksRetrievalCue} from '../src/memory-retrieval/scoring-experiment/query.js';
import {reviewBatches} from '../src/memory-retrieval/reviewer/batches.js';
import {parseReview,type ReviewInput} from '../src/memory-retrieval/reviewer/core.js';
import {REVIEWER_POLICY_VERSION} from '../src/memory-retrieval/reviewer/policy.js';
it('separates weak rank from DF evidence and retains composite/rare/explicit routes without candidate caps',()=>{
 const common=lexicalEvidence([{term:'克咪',df:180,title:false,keyword:true,body:true}],500,4),rare=lexicalEvidence([{term:'霁岚舟',df:1,title:false,keyword:false,body:true}],500,4);
 expect(common.eligible).toBe(false);expect(rare.eligible).toBe(true);
 const x={current:common,auxiliary:common,currentVector:false,auxiliaryVector:false,explicitEntity:false,auxiliaryAllowed:false,noCue:false};
 expect(qualifiesForReview(x).eligible).toBe(false);for(const patch of[{currentVector:true},{explicitEntity:true},{current:rare},{auxiliaryAllowed:true,auxiliaryVector:true}])expect(qualifiesForReview({...x,...patch}).eligible).toBe(true);
 expect(lexicalEvidence([{term:'red',df:80,title:true,keyword:false,body:true},{term:'bridge',df:80,title:false,keyword:true,body:true}],500,2).eligible).toBe(true);
});
it('uses exact tail windows and labels semantic samples rather than inventing localization',()=>{
 const body='🐱早晨。'.repeat(900)+'霁岚舟在海边。';const e=reviewExcerpt(body,['霁岚舟']);expect(e.excerpt).toContain('霁岚舟在海边');expect(e.truncated).toBe(true);expect(e.mode).toBe('matched_windows');
 const sampled=reviewExcerpt(body,[]);expect(sampled.mode).toBe('distributed_samples');expect(sampled.excerpt).toContain('霁岚舟');expect(Array.from(sampled.excerpt).length).toBeLessThanOrEqual(400);
});
it('keeps recall protocol/source labels and ALWAYS separate, without requiring a spoken opening',()=>{
 const prompt=buildRecallMemoryPrompt([{id:'fixture',content:'虚构原文',personId:'p',eventId:'e'}]);expect(prompt).toContain('<memory_recall>\n我想起……\n');expect(prompt).not.toContain('RikkaHub');expect(prompt).toContain('不是当轮用户输入');expect(prompt).toContain('[event_id=e]');expect(prompt).toContain('不必复述');expect(buildAlwaysMemoryPrompt([{id:'fixed',content:'固定档案'}])).toContain('固定档案');
});
it('recognizes references using only effective history; never attaches old topics to greetings',()=>{
 for(const text of['咪','嗯','抱抱','谢谢'])expect(lacksRetrievalCue(text)).toBe(true);expect(lacksRetrievalCue('还记得旧约定吗')).toBe(false);
 const s={role:'user' as const,effective:true,internal:false,prose:'霁岚舟'};
 expect(planQuery([{...s,prose:'她怎么样了'}],[{...s,effective:false,prose:'旧周期'},{...s,internal:true,prose:'工具数据'},s],'f').auxiliary).toBe('霁岚舟');expect(planQuery([{...s,prose:'抱抱'}],[s],'f').auxiliary).toBeUndefined();
});
it('batches relevance windows by true input budget, permits empty review and preserves all offered IDs',()=>{
 const input:ReviewInput={agentId:'fixture',querySourceKey:'f',currentUserText:'星砂桥',fingerprint:'f',policyVersion:REVIEWER_POLICY_VERSION,candidates:Array.from({length:80},(_,i)=>({id:'fixture-'+i,title:'桥',kind:'managed_memory',excerpt:'星砂桥。'.repeat(50),keywords:['星砂桥'],version:1,appendEpoch:0,contentHash:'f',truncated:true}))};
 const batches=reviewBatches(input,1500);expect(batches.length).toBeGreaterThan(1);expect(batches.flatMap(b=>b.candidates.map(c=>c.id))).toEqual(input.candidates.map(c=>c.id));expect(parseReview('{"selected_ids":[]}',input.candidates.map(c=>c.id))).toEqual([]);
});

it('does not scan any corpus or open a transaction for cue-free greetings or unresolved references',async()=>{
 const {scorePagedCorpus}=await import('../src/memory-retrieval/reviewer/scoring.js');
 const db={transaction:()=>{throw Error('must not scan');}} as unknown as import('../src/db/db.js').Database;
 const scope={agentId:'fixture',sourceKey:'f',currentSourceKey:'f',retainedMessages:[],nativeReferences:[]};
 for(const current of['咪','抱抱','她怎么样了']){const out=await scorePagedCorpus(db,'fixture',scope,{current,sourceKey:'f'},[],{keywordIds:[],vectorIds:[]},new AbortController().signal);expect(out.candidates).toEqual([]);expect(out.diagnostics.corpus_not_scanned).toBe(true);}
});
