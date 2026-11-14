import {cases,fixtureInput} from '../tests/fixtures/recall-scoring.js';
import {runRecallScoringExperiment} from '../src/memory-retrieval/scoring-experiment/experiment.js';
import {parseReview} from '../src/memory-retrieval/reviewer/core.js';
// Fixed scripted fake provider replies, deliberately including one false negative.
// This tests protocol/candidate coverage, NOT actual small-model judgment or quality.
const replies:Record<string,string[]>={
 'cake-preference':['cake'],'specific-agreement':['sunset'],'deictic':['sunset'],
 'old-agreement':['agreement'],'anniversary':['anniversary'],'undated-preference':['undated'],
 'current-event':['daily'],'rare-mixed':['rare'],'synonym-vector-only':[],
};
if(process.argv.length!==3||process.argv[2]!=='--synthetic')throw Error('Only --synthetic fictional fixtures allowed');
const rows=cases.map(c=>{
 const out=runRecallScoringExperiment(fixtureInput(c));if(out.status!=='completed')throw Error('synthetic scoring failed');
 const ids=out.result.customV1.slice(0,12),selected=parseReview(JSON.stringify({selected_ids:(replies[c.name]??[]).filter(id=>ids.includes(id))}),ids);
 const metrics=Object.fromEntries(['legacyRRF','bm25RRF','customV1','scriptedReviewer'].map(key=>{
  const chosen=key==='scriptedReviewer'?selected:out.result[key as 'legacyRRF'].slice(0,4),hits=chosen.filter(id=>c.relevant.includes(id)).length;
  return[key,{precisionAt4:hits/4,precisionReturned:chosen.length?hits/chosen.length:null,recall:c.relevant.length?hits/c.relevant.length:null,falsePositives:chosen.filter(id=>c.reject.includes(id)).length,severeOldEventHits:chosen.filter(id=>id==='heavy').length,selected:chosen}];
 }));return{name:c.name,metrics};
});
console.log(JSON.stringify({schema:'reviewer-scripted-protocol-evaluation-v1',fictionalOnly:true,paidCalls:0,realModelQualityMeasured:false,rows,
 limitations:['Scripted provider outputs are test fixtures, not evidence that any real model is more accurate','One deliberate false negative; zero selection can still miss useful memory','Online shadow currently has no fresh vector distances; this synthetic comparison supplies controlled vector evidence','Production injected recall remains unchanged']},null,2));
