import {describe,it,expect} from 'vitest';
import {parseReview,reviewerPrompt,type ReviewInput} from '../src/memory-retrieval/reviewer/core.js';
import {reviewBatches} from '../src/memory-retrieval/reviewer/batches.js';
import {REVIEWER_POLICY_VERSION} from '../src/memory-retrieval/reviewer/policy.js';
import {ChineseBM25} from '../src/memory-retrieval/scoring-experiment/bm25.js';
import {chineseTokenizer} from '../src/memory-retrieval/scoring-experiment/tokenizer.js';
import {reviewerOutputBudget} from '../src/memory-retrieval/reviewer/budget.js';
const input=(n:number):ReviewInput=>({agentId:'fictional',querySourceKey:'frozen',currentUserText:'虚构草莓蛋糕',fingerprint:'fictional',policyVersion:REVIEWER_POLICY_VERSION,candidates:Array.from({length:n},(_,i)=>({id:'fictional-'+i,kind:'managed_memory',title:'虚构草莓蛋糕 '+i,excerpt:'虚构草莓蛋糕'.repeat(20),version:1,appendEpoch:0,contentHash:'fixture'}))});
describe('human-first reviewer protocol',()=>{
 it('accepts more than four offered IDs and deduplicates valid repeats while rejecting invented IDs',()=>{const ids=input(37).candidates.map(c=>c.id);expect(parseReview(JSON.stringify({selected_ids:ids}),ids)).toEqual(ids);expect(parseReview(JSON.stringify({selected_ids:[ids[0],ids[0],ids[1]]}),ids)).toEqual([ids[0],ids[1]]);expect(()=>parseReview('{"selected_ids":["foreign"]}',ids)).toThrow();});
 it('partitions every candidate by the actual input budget and retains tail order',()=>{const i=input(301),batches=reviewBatches(i,1800);expect(batches.length).toBeGreaterThan(1);expect(batches.flatMap(b=>b.candidates)).toEqual(i.candidates);expect(()=>reviewerPrompt(input(50))).not.toThrow();expect(()=>reviewBatches(i,1)).toThrow();});
 it('does not turn local output reserve into a provider/visible output maximum',()=>{expect(reviewerOutputBudget({params:{},capabilities:{},tools:[],contextLength:32768,rawMetadata:{max_output_tokens:393216}})).toMatchObject({total:2048,visible:0,source:'provider-default-local-reserve'});});
 it('search includes tail matches while explicit transport limits remain usable',()=>{const tokenize=chineseTokenizer(['草莓蛋糕']);const docs=input(301).candidates.map(c=>({id:c.id,title:c.title,keywords:['草莓蛋糕'],body:c.excerpt}));const index=new ChineseBM25(docs,tokenize);expect(index.search('草莓蛋糕')).toHaveLength(301);expect(index.search('草莓蛋糕',20)).toHaveLength(20);});
});
