import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { ChineseBM25 } from '../src/memory-retrieval/scoring-experiment/bm25.js';
import { chineseTokenizer } from '../src/memory-retrieval/scoring-experiment/tokenizer.js';
import { planQuery } from '../src/memory-retrieval/scoring-experiment/query.js';
import { gateCandidate, normalizeRank, scoreRecallCandidate, SCORE_DEFAULTS } from '../src/memory-retrieval/scoring-experiment/scoring.js';
import { runRecallScoringExperiment } from '../src/memory-retrieval/scoring-experiment/experiment.js';
import { sanitizedDiagnostics } from '../src/memory-retrieval/scoring-experiment/diagnostics.js';
import type { CandidateEvidence, ExperimentInput } from '../src/memory-retrieval/scoring-experiment/types.js';
import { candidate, cases, corpus, dictionary, fixtureInput, NOW, scope, vectorEvidence } from './fixtures/recall-scoring.js';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function result(input: ExperimentInput) { const r = runRecallScoringExperiment(input); expect(r.status).toBe('completed'); if (r.status !== 'completed') throw Error('fixture failed'); return r.result; }
const evidence = (patch: Partial<CandidateEvidence> = {}): CandidateEvidence => ({ candidate: candidate('one'), scope: scope(), rejectionReasons: [], currentVectorRank: 1, currentBM25Rank: 1, auxiliaryAllowed: false, explicitEntity: false, now: NOW, ...patch });
describe('real Chinese BM25 and independent feature scoring', () => {
  it('matches the hand-computed IDF/TF/length formula, not contains', () => {
    const index = new ChineseBM25([{ id:'a', title:'', keywords:[], body:'x x y' }, { id:'b',title:'',keywords:[],body:'y' }], s=>s.split(' ').filter(Boolean), {k1:1.2,b:.75,titleWeight:1,keywordWeight:1,bodyWeight:1});
    expect(index.search('x')[0]?.score).toBeCloseTo(Math.log(1+(2-1+.5)/(1+.5))*2*2.2/(2+1.2*(1-.75+.75*3/2)), 12);
  });
  it('saturates repeated words, normalizes long documents and weights titles', () => {
    const index = new ChineseBM25([{id:'body',title:'',keywords:[],body:'cake'}, {id:'title',title:'cake',keywords:[],body:''}, {id:'long',title:'',keywords:[],body:'cake '+('filler '.repeat(500))}],s=>s.trim().split(/\s+/u).filter(Boolean));
    expect(index.search('cake').map(h=>h.id)).toEqual(['title','body','long']);
    const repeated = new ChineseBM25([{id:'a',title:'',keywords:[],body:'cake '.repeat(100)}],s=>s.trim().split(/\s+/u).filter(Boolean));
    expect(repeated.search('cake')[0]!.score).toBeLessThan(Math.log(1+(.5/1.5))*2.2);
  });
  it('handles Chinese rare names, specialist single characters, mixed language and Unicode normalization', () => {
    const t = chineseTokenizer(dictionary);
    expect(t('霁岚舟 WebSocket JSON 碘')).toEqual(expect.arrayContaining(['霁岚舟','websocket','json','碘']));
    expect(t('ＷｅｂＳｏｃｋｅｔ')).toContain('websocket');
    expect(t('的了在他她部署有问题 林呢')).toEqual([]);
    expect(chineseTokenizer(['小林'])('小林')).toContain('小林');
  });
  it('does not double count dictionary terms already segmented',()=>expect(chineseTokenizer(['蛋糕'])('蛋糕 蛋糕').filter(t=>t==='蛋糕')).toHaveLength(2));
  it('has stable ties and rejects invalid parameters',()=>{
    expect(new ChineseBM25([{id:'b',title:'x',keywords:[],body:''},{id:'a',title:'x',keywords:[],body:''}],s=>s?[s]:[]).search('x').map(h=>h.id)).toEqual(['a','b']);
    expect(()=>new ChineseBM25([],s=>[s],{k1:0,b:.75,titleWeight:1,keywordWeight:1,bodyWeight:1})).toThrow();
  });
  it('computes exact independent custom weights, missing features stay zero',()=>{
    expect(scoreRecallCandidate(evidence()).shadowScore).toBeCloseTo(.43+.33+.06);
    expect(scoreRecallCandidate(evidence({currentVectorRank:undefined})).shadowScore).toBeCloseTo(.33);
    expect(normalizeRank(2)).toBeCloseTo(1/Math.log2(3)); expect(normalizeRank(0)).toBe(0);
    const h=scoreRecallCandidate(evidence({currentVectorRank:undefined,currentBM25Rank:undefined,auxiliaryAllowed:true,auxiliaryBM25Rank:1}));
    expect(h.shadowScore).toBe(.04); expect(h.reasonCodes).toContain('no_current_hit');
  });
  it('never grants historical features without deictic evidence',()=>expect(scoreRecallCandidate(evidence({auxiliaryBM25Rank:1,auxiliaryVectorRank:1})).features).toMatchObject({E1:0,B1:0}));
  it('only optionally boosts truly time-sensitive events; agreements/no dates get no decay',()=>{
    const base=evidence({candidate:candidate('old','旧约定','约定',{occurredAt:'2010-01-01'})});
    expect(scoreRecallCandidate(base,{...SCORE_DEFAULTS,eventTimeBonus:.05}).shadowScore).toBe(scoreRecallCandidate(base).shadowScore);
    const recent=evidence({candidate:candidate('event','天气','晴',{timeSensitiveEvent:true,occurredAt:NOW})});
    expect(scoreRecallCandidate(recent,{...SCORE_DEFAULTS,eventTimeBonus:.05}).shadowScore).toBeCloseTo(scoreRecallCandidate(recent).shadowScore*1.05);
    expect(scoreRecallCandidate(evidence({candidate:candidate('no-time','事件','无可靠日期',{timeSensitiveEvent:true})})).features.T).toBe(0);
  });
});
describe('query/source and hard security boundaries',()=>{
 it('uses only effective human trigger prose; auxiliary history only for deictic messages',()=>{
  const source={role:'user' as const,prose:'草莓蛋糕',effective:true,internal:false};
  const history=[{...source,prose:'沉重旧事'},{...source,role:'assistant' as const,prose:'旧回复'}];
  expect(planQuery([source,{...source,internal:true,prose:'private control'},{...source,role:'tool',prose:'file body'},{...source,effective:false,prose:'old edit'}],history,'key')).toEqual({current:'草莓蛋糕',sourceKey:'key'});
  expect(planQuery([{...source,prose:'那后来呢'}],history,'key').auxiliary).toBe('沉重旧事\n旧回复');
 });
 it.each([
  ['agent_mismatch',{agentId:'another'}],['not_authorized',{authorized:false}],['not_recall',{readPolicy:'MANUAL'}],['not_recall',{readPolicy:'ALWAYS'}],['deleted',{deleted:true}],['inactive',{lifecycle:'superseded'}],
 ] as const)('hard gate %s cannot be compensated by a perfect score', (reason,patch)=>{
  const e=evidence({candidate:candidate('one','title','body',patch)});expect(gateCandidate(e.candidate,e.scope)).toContain(reason);expect(scoreRecallCandidate(e)).toMatchObject({eligible:false,shadowScore:0});
 });
 it.each(['version','appendEpoch','contentHash'] as const)('rejects stale %s before indexing or vector ranking',field=>{
  const c=candidate('one');Object.assign(c.live,{[field]:field==='contentHash'?'changed':2});
  const input=fixtureInput(cases[3]!);input.corpus=[c];input.legacy={keywordIds:['one'],vectorIds:['one']};
  const r=result(input);expect(r.customV1).toEqual([]);expect(r.bm25RRF).toEqual([]);expect(r.legacyRRF).toEqual([]);
 });
 it('fails closed if the effective trigger/edit/Epoch source changed',()=>{
  const input=fixtureInput(cases[3]!);input.scope.currentSourceKey='new-edit-or-epoch';expect(runRecallScoringExperiment(input)).toEqual({status:'failed',errorCode:'shadow_source_changed'});
 });
 it('does not upgrade legacy mixed-query vectors to E0, or accept mismatched query/stale vectors',()=>{
  const input=fixtureInput(cases[3]!);input.vectors![0]!.provenance='legacy_mixed';expect(result(input).scored.every(c=>c.features.E0===0)).toBe(true);
  input.vectors![0]!.provenance='current';input.vectors![0]!.queryHash='wrong';expect(result(input).missingCurrentVector).toBe(true);
  input.vectors![0]=vectorEvidence(['cake'],input.query.current,input.corpus);input.vectors![0]!.hits[0]!.stamp={version:99,appendEpoch:0,contentHash:'stale'};expect(result(input).missingCurrentVector).toBe(true);
 });
 it('does not grant exact entity points to ambiguous/shared or one-character aliases',()=>{
  const input=fixtureInput(cases[5]!);expect(result(input).scored.every(c=>c.features.N===0)).toBe(true);
  input.query.current='霁岚舟';expect(result(input).scored.find(c=>c.id==='rare')?.features.N).toBe(1);
 });
 it('includes authorized social cards while preserving the legacy RRF comparison',()=>{
  const input=fixtureInput(cases[3]!);input.legacy.keywordIds.push('person');input.corpus.push(candidate('person','草莓蛋糕','private card',{kind:'social_person'}));
  const r=result(input);expect(r.socialLegacyIds).toEqual(['person']);expect(r.customV1).toContain('person');expect(r.rejected.some(c=>c.id==='person')).toBe(false);expect(r.legacyRRF).toContain('person');
 });
});
describe('reuse actual fragment / effective context / native evidence rules',()=>{
 const setup=()=>{const input=fixtureInput(cases[3]!);input.corpus=[candidate('piece','片段','第一段草莓蛋糕\n第二段尚未送达草莓蛋糕')];input.query.current='草莓蛋糕';return input;};
 it('never repeats a fully delivered version in retained native or server context',()=>{
  for(const native of [true,false]){const input=setup(),c=input.corpus[0]!;const entry={id:c.id,contentHash:hash(c.body),memoryVersion:1,generationId:'old',createdAt:NOW};
   if(native)input.scope.nativeReferences=[entry];else input.scope.retainedMessages=[{messageId:'old',role:'user',content:'fictional',recallReferences:[entry]}];
   expect(result(input).rejected).toContainEqual({id:c.id,reasons:['delivered']});
  }
 });
 it('does not retrieve an already delivered prefix through the remaining body',()=>{
  const input=setup(),c=candidate('piece','分段','酸枣已送达\n蓝莓未送达');input.corpus=[c];input.dictionary=['酸枣','蓝莓'];input.query.current='酸枣';
  const end=Array.from('酸枣已送达\n').length;
  input.scope.nativeReferences=[{id:c.id,contentHash:hash(Array.from(c.body).slice(0,end).join('')),memoryVersion:1,fragment:{sourceHash:hash(c.body),start:0,end},generationId:'old',createdAt:NOW}];
  expect(result(input).bm25RRF).toEqual([]);input.query.current='蓝莓';expect(result(input).bm25RRF).toEqual(['piece']);
 });
 it('preserves undelivered Unicode fragments, allows new version, restores after Epoch evidence is absent',()=>{
  const input=setup(),c=input.corpus[0]!,end=Array.from('第一段草莓蛋糕\n').length;
  input.scope.nativeReferences=[{id:c.id,contentHash:hash(Array.from(c.body).slice(0,end).join('')),memoryVersion:1,fragment:{sourceHash:hash(c.body),start:0,end},generationId:'old',createdAt:NOW}];
  expect(result(input).bm25RRF).toEqual(['piece']);
  const full={...input.scope.nativeReferences[0]!,contentHash:hash(c.body),fragment:undefined};input.scope.nativeReferences=[full];expect(result(input).bm25RRF).toEqual([]);
  input.corpus=[candidate('piece','片段',c.body,{version:2})];expect(result(input).bm25RRF).toEqual(['piece']);
  input.corpus=[c];input.scope.nativeReferences=[];expect(result(input).bm25RRF).toEqual(['piece']);
 });
});
describe('strict offline isolation and privacy',()=>{
 it('defaults OFF without touching corpus/tokenizer or creating network calls',()=>{
  const input=fixtureInput(cases[0]!);input.recallScoringExperiment=undefined;input.tokenizer=()=>{throw Error('must not run');};
  expect(runRecallScoringExperiment(input)).toEqual({status:'disabled'});
 });
 it('tokenizer errors stay private while large valid inputs have no obsolete character quota',()=>{
  const input=fixtureInput(cases[3]!),before=structuredClone(input);input.tokenizer=()=>{throw Error('PRIVATE token=secret');};
  expect(runRecallScoringExperiment(input)).toEqual({status:'failed',errorCode:'shadow_unavailable'});delete input.tokenizer;expect(input).toEqual(before);
  input.corpus=[candidate('huge','x','x'.repeat(16_000_001))];const large=runRecallScoringExperiment(input);expect(large.status).toBe('completed');expect(JSON.stringify(large).length).toBeLessThan(20000);
 });
 it('removes raw identifiers, titles, queries, bodies and vectors from diagnostics; salt scopes identifiers',()=>{
  const r=result(fixtureInput(cases[3]!)),a=sanitizedDiagnostics(r,'fictional-run-salt-a'),b=sanitizedDiagnostics(r,'fictional-run-salt-b');
  const json=JSON.stringify(a);for(const forbidden of ['草莓','fictional-agent','contentHash','queryHash','"cake"','"garden"'])expect(json).not.toContain(forbidden);
  expect(a.rankings).not.toEqual(b.rankings);expect(()=>sanitizedDiagnostics(r,'short')).toThrow();
 });
 it('allows zero but does not pretend high dual-hit scores decide sensitive relevance',()=>{
  expect(result(fixtureInput(cases[0]!)).customV1).toEqual([]);
  const r=result(fixtureInput(cases[8]!));expect(r.customV1).toContain('heavy');expect(r.scored.find(c=>c.id==='heavy')?.features.D).toBe(1);expect(r).not.toHaveProperty('prompt');
 });
 it('ranks the full corpus before top20; never patches an already-truncated snapshot',()=>{
  const input=fixtureInput(cases[3]!);input.corpus=[...Array.from({length:30},(_,n)=>candidate('filler-'+n,'无关','无关记录')),corpus()[0]!];
  input.legacy={keywordIds:input.corpus.slice(0,20).map(c=>c.id),vectorIds:[]};input.vectors=[];expect(result(input).bm25RRF[0]).toBe('cake');
 });
});

it('has no fixed document count cutoff while retaining the byte/work resource protections',()=>{
 const input=fixtureInput(cases[3]!);
 input.corpus=Array.from({length:10001},(_,i)=>candidate('fictional-small-'+i,'x','x'));
 expect(runRecallScoringExperiment(input).status).toBe('completed');
});
