import { performance } from 'node:perf_hooks';
import { cases, fixtureInput, candidate, dictionary } from '../tests/fixtures/recall-scoring.js';
import { runRecallScoringExperiment } from '../src/memory-retrieval/scoring-experiment/experiment.js';
import { ChineseBM25 } from '../src/memory-retrieval/scoring-experiment/bm25.js';
import { chineseTokenizer } from '../src/memory-retrieval/scoring-experiment/tokenizer.js';
// Deliberately no DB/config loader, arbitrary file input, network, or real-memory sampling.
if (process.argv.length !== 3 || process.argv[2] !== '--synthetic') {
  console.error('Offline synthetic evaluation only: pass --synthetic; recallScoringExperiment defaults OFF.'); process.exitCode = 2;
} else {
 const keys=['legacyRRF','bm25RRF','customV1'] as const;
 const rows=cases.map(c=>{
  const r=runRecallScoringExperiment(fixtureInput(c));if(r.status!=='completed')throw Error('synthetic shadow failed');
  const common=new Set(r.result.legacyRRF.filter(id=>r.result.bm25RRF.includes(id)));
  const metrics=Object.fromEntries(keys.map(key=>{
   const ids=r.result[key].slice(0,4),hits=ids.filter(id=>c.relevant.includes(id)).length;
   return[key,{ids,precisionAt4:hits/4,precisionReturned:ids.length?hits/ids.length:null,recallAt4:c.relevant.length?hits/c.relevant.length:null,
    labeledRejects:ids.filter(id=>c.reject.includes(id)).length,severeOldEventHits:ids.filter(id=>id==='heavy').length,
    samePoolOrder:r.result[key].filter(id=>common.has(id))}];
  }));
  const overlap=(a:readonly string[],b:readonly string[])=>{const aa=a.slice(0,4),bb=b.slice(0,4);return{shared:aa.filter(id=>bb.includes(id)).length,union:new Set([...aa,...bb]).size};};
  return{name:c.name,expectedRelevant:c.relevant,expectedReject:c.reject,metrics,
   candidatePoolDifference:{common:[...common],legacyOnly:r.result.legacyRRF.filter(id=>!r.result.bm25RRF.includes(id)),bm25Only:r.result.bm25RRF.filter(id=>!r.result.legacyRRF.includes(id))},
   top4Overlap:{legacyVsBM25:overlap(r.result.legacyRRF,r.result.bm25RRF),bm25VsCustom:overlap(r.result.bm25RRF,r.result.customV1)},
   evidence:{scored:r.result.scored.length,missingE0:r.result.scored.filter(s=>!s.features.E0).length,missingE1:r.result.scored.filter(s=>!s.features.E1).length,missingN:r.result.scored.filter(s=>!s.features.N).length},elapsedMs:r.result.elapsedMs};
 });
 const perf=[500,2000].map(n=>{
  const docs=Array.from({length:n},(_,i)=>candidate('fictional-'+i,'虚构'+i,('虚构日常记录 气象观测 WebSocket 草莓蛋糕 '+i+'。').repeat(12)));
  const samples=[];
  for(let k=0;k<3;k++){
   const start=performance.now(),index=new ChineseBM25(docs,chineseTokenizer(dictionary)),built=performance.now();index.search('草莓蛋糕 WebSocket');const queried=performance.now();
   const input=fixtureInput(cases[3]!);input.corpus=docs;input.vectors=[];const full=runRecallScoringExperiment(input);if(full.status!=='completed')throw Error('performance fixture failed');
   samples.push({indexMs:built-start,queryMs:queried-built,completeShadowMs:full.result.elapsedMs});
  }
  return{documents:n,unicodeCharacters:docs.reduce((s,d)=>s+Array.from(d.body).length,0),samples};
 });
 const faultCases = ['disabled','embedding_unavailable','tokenizer_unavailable','permission_revoked','source_changed','capacity'].map(name=>{
  const input=fixtureInput(cases[3]!);
  if(name==='disabled')input.recallScoringExperiment={enabled:false};
  if(name==='embedding_unavailable')input.vectors=[];
  if(name==='tokenizer_unavailable')input.tokenizer=()=>{throw Error('fixture unavailable');};
  if(name==='permission_revoked')input.corpus=input.corpus.map(c=>({...c,authorized:false}));
  if(name==='source_changed')input.scope.currentSourceKey='changed';
  if(name==='capacity')input.corpus=Array.from({length:10001},()=>input.corpus[0]!);
  const outcome=runRecallScoringExperiment(input);
  return{name,status:outcome.status,...(outcome.status==='failed'?{errorCode:outcome.errorCode}:{}),...(outcome.status==='completed'?{candidates:outcome.result.customV1.length}:{}),productionChanged:false};
 });
 console.log(JSON.stringify({schema:'synthetic-recall-scoring-v1',syntheticOnly:true,productionInjectionChanged:false,node:process.version,icu:process.versions.icu,k:4,rows,perf,faultCases,
  limitations:['Fake vectors, not paid semantic evaluation','Ranking is not approval: same-place and ambiguous names intentionally retain false positives','legacy mixed-query vector provenance cannot be promoted to current-query E0','No timing claims about production; cold/three-sample local in-memory measurements only']},null,2));
}
