import { sql } from 'drizzle-orm';
import type { Database } from '../../db/db.js';
import { fitDeduplicatedRecall } from '../../context/recall-dedup.js';
import type { MemoryRecallSnapshot } from '../../memory-recall/types.js';
import { recallCandidatePages, frozenCandidate } from '../candidates.js';
import { digest, fuse } from '../projection.js';
import { gateCandidate, scoreQualifiedRecallCandidate } from '../scoring-experiment/scoring.js';
import { chineseTokenizer } from '../scoring-experiment/tokenizer.js';
import { isPureDeictic, lacksRetrievalCue, needsDisambiguation } from '../scoring-experiment/query.js';
import { BM25_DEFAULTS } from '../scoring-experiment/bm25.js';
import type { Candidate, Scope, QueryPlan, VectorEvidence, ScoredCandidate } from '../scoring-experiment/types.js';
import { lexicalEvidence, qualifiesForReview, reviewExcerpt, type LexicalTerm } from './quality.js';
import { ReviewerError } from './core.js';
import {
  VECTOR_CALIBRATED_MARGIN,
  VECTOR_CALIBRATED_MAX_DISTANCE,
  VECTOR_CALIBRATED_MAX_RANK,
  VECTOR_STRONG_DISTANCE,
} from './vector.js';

export interface CandidateEvidence extends Record<string,unknown>{id:string;kind:Candidate['kind'];title:string;excerpt:string;version:number;append_epoch:number;observed_live_version?:number;content_hash:string;section:string;person_id?:string;event_id?:string;dependencies?:string[];dependency_for?:string[];occurred_at?:string;entities?:string[];bm25_rank:number|null;vector_rank:number|null;auxiliary_bm25_rank?:number|null;auxiliary_vector_rank?:number|null;score:number;ranking_score?:number;eligible_for_review?:boolean;review_evidence?:Record<string,unknown>;keywords?:string[];fields?:Record<string,string[]>;features:ScoredCandidate['features'];reasons:string[];custom_rank?:number|null;legacy_rrf_rank?:number|null;bm25_rrf_rank?:number|null;distance?:number|null}
/** Database-backed, paged BM25. No corpus-sized array of bodies or Worker transfer.
 * Temporary weighted query-term postings preserve exactly the existing TF/DF/avgdl formula.
 * The transaction contains ONLY database/CPU work, never model/network calls. */
export async function scorePagedCorpus(db:Database,agent:string,scope:Scope,query:QueryPlan,vectors:VectorEvidence[],legacy:{keywordIds:string[];vectorIds:string[]},signal:AbortSignal){
 if(lacksRetrievalCue(query.current)||((isPureDeictic(query.current)||needsDisambiguation(query.current))&&!query.auxiliary))return{candidates:[] as CandidateEvidence[],corpusCount:0,delivered:0,cutoffExcluded:0,skippedSameEpoch:0,bm25Count:0,legacyRRF:[] as string[],bm25RRF:[] as string[],diagnostics:{corpus_count:0,corpus_not_scanned:true,cutoff_excluded:0,skipped_same_epoch:0,bm25_hits:0,auxiliary_hits:0,no_retrieval_cue:true,terms:[] as {term_hash:string;df:number}[],raw_bm25:[] as number[],qualified:0,rejected_weak:0,unmatched:0,routes:{} as Record<string,number>}};
 return db.transaction(async tx=>{
  await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
  const cutoff = scope.cutoff ? { ...scope.cutoff, allowHistoricalReconstruction: true } : undefined;
  const epochDelivered = new Set(scope.epochDeliveredIds ?? []);
  const dictionary:string[]=[];const seen=new Set<string>();
  // The existing tokenizer dictionary policy is unchanged. Even after it is full, all
  // records remain eligible for tokenization and scoring in the second pass.
  for await(const page of recallCandidatePages(tx,agent,signal,{cutoff})){
   for(const c of page)for(const k of c.keywords)if(!seen.has(k)&&Array.from(k).length>=2&&Array.from(k).length<=32&&dictionary.length<1000){seen.add(k);dictionary.push(k);}
  }
  const baseTokenizer=chineseTokenizer(dictionary),literal=query.current.normalize('NFKC').trim().replace(/[？?。！!]+$/u,'');
  // A rare explicit name may consist entirely of ICU single-character segments.
  // Reuse the existing dictionary tokenizer (and its weak-word rules), rather than
  // treating those discarded characters as evidence or changing BM25 weights.
  const literalFallback=!baseTokenizer(query.current).length&&!lacksRetrievalCue(query.current)&&!isPureDeictic(query.current)&&!needsDisambiguation(query.current)&&/^[\p{Script=Han}]{2,32}$/u.test(literal);
  const tokenize=chineseTokenizer(literalFallback?[literal,...dictionary.filter(t=>t!==literal)].slice(0,1000):dictionary),current=[...new Set(tokenize(query.current))],auxiliary=needsDisambiguation(query.current)&&query.auxiliary?[...new Set(tokenize(query.auxiliary))]:[];
  const terms=new Set([...current,...auxiliary]);
  await tx.execute(sql`CREATE TEMPORARY TABLE recall_bm25_work(id text PRIMARY KEY,dl integer NOT NULL,tf jsonb NOT NULL,meta jsonb NOT NULL) ON COMMIT DROP`);
  let corpusCount=0,delivered=0,skippedSameEpoch=0;
  const cutoffStats={cutoffExcluded:0};
  for await(const page of recallCandidatePages(tx,agent,signal,{cutoff,stats:cutoffStats})){
   const insert=[];
   for(const c of page){
    if(signal.aborted)throw new ReviewerError('reviewer_cancelled');
    if(gateCandidate(c,scope).length)continue;
    corpusCount++;
    if(epochDelivered.has(c.id)){skippedSameEpoch++;delivered++;continue;}
    const item=frozenCandidate(c);
    const snapshot:MemoryRecallSnapshot={schemaVersion:1,mode:'auto',query:null,normalizedQuery:null,queryHash:null,toolName:'managed_memory',toolVersion:'paged-bm25-v1',bridgeVersion:'yanlan',requestedAt:new Date().toISOString(),completedAt:new Date().toISOString(),status:'completed',budget:{topK:0,maxItemChars:0,maxTotalChars:0,maxEstimatedTokens:0,timeoutMs:0,maxConcurrent:1},items:[item],truncated:false,contextTruncated:false};
    const remaining=fitDeduplicatedRecall({snapshot,generationId:'candidate-qualification',nativeReferences:scope.nativeReferences,epochDeliveredIds:epochDelivered,fit:()=>({systemPrompt:'',messages:scope.retainedMessages,triggerMessageIds:[],truncatedCount:0,memoryContextTruncated:false})}).snapshot.items[0];
    if(!remaining){delivered++;continue;}
    const tf:Record<string,number>=Object.create(null),fields:Record<string,string[]>=Object.create(null);let dl=0;
    const body=remaining.content===c.deliveryContent?c.body:remaining.content;
    for(const [text,weight]of[[c.title,BM25_DEFAULTS.titleWeight],[c.keywords.join('\n'),BM25_DEFAULTS.keywordWeight],[body,BM25_DEFAULTS.bodyWeight]] as const){
     const tokens=tokenize(text);dl+=tokens.length;for(const term of tokens)if(terms.has(term)){tf[term]=(tf[term]??0)+weight;const field=weight===BM25_DEFAULTS.titleWeight?'title':weight===BM25_DEFAULTS.keywordWeight?'keyword':'body';if(!(fields[term]??=[]).includes(field))fields[term]!.push(field);}
    }
    const meta={id:c.id,kind:c.kind,title:Array.from(c.title).slice(0,64).join(''),...reviewExcerpt(remaining.content,[...current,...auxiliary]),fields,keywords:c.keywords,version:c.version,append_epoch:c.appendEpoch,observed_live_version:c.observedLiveVersion??c.version,content_hash:c.contentHash,section:c.section,person_id:c.personId,event_id:c.eventId,occurred_at:c.occurredAt,entities:c.entities};
    insert.push({id:c.id,dl,tf,meta});
    await new Promise<void>(resolve=>setImmediate(resolve));
   }
   if(insert.length)await tx.execute(sql`INSERT INTO recall_bm25_work SELECT id,dl,tf,meta FROM jsonb_to_recordset(${JSON.stringify(insert)}::jsonb) AS x(id text,dl integer,tf jsonb,meta jsonb)`);
  }
  const rankQuery=async(words:string[])=>{
   if(!words.length)return [] as {id:string;score:number}[];
   const rows=(await tx.execute<{id:string;score:number}>(sql`WITH stats AS(SELECT count(*)::float8 n,coalesce(nullif(avg(dl),0),1)::float8 avgdl FROM recall_bm25_work),
   postings AS(SELECT d.id,d.dl,t.key term,t.value::float8 f FROM recall_bm25_work d CROSS JOIN LATERAL jsonb_each_text(d.tf) t WHERE t.key IN(SELECT jsonb_array_elements_text(${JSON.stringify(words)}::jsonb))),
   df AS(SELECT term,count(*)::float8 n FROM postings GROUP BY term)
   SELECT p.id,sum(ln(1+(s.n-df.n+0.5)/(df.n+0.5))*p.f*${BM25_DEFAULTS.k1+1}::float8/(p.f+${BM25_DEFAULTS.k1}::float8*(1.0-${BM25_DEFAULTS.b}::float8+${BM25_DEFAULTS.b}::float8*p.dl/s.avgdl)))::float8 score
   FROM postings p JOIN df USING(term) CROSS JOIN stats s GROUP BY p.id ORDER BY score DESC,p.id COLLATE "C"`)).rows;
   return rows;
  };
  const currentHits=await rankQuery(current),auxHits=await rankQuery(auxiliary);
  const dfs=(await tx.execute<{term:string;df:number}>(sql`SELECT t.key term,count(*)::int df FROM recall_bm25_work d CROSS JOIN LATERAL jsonb_each_text(d.tf) t GROUP BY t.key`)).rows;
  const df=new Map(dfs.map(t=>[t.term,t.df]));
  const noCue=lacksRetrievalCue(query.current)||((isPureDeictic(query.current)||needsDisambiguation(query.current))&&!query.auxiliary);
  const diagnostics={corpus_count:corpusCount,evidence_corpus_count:corpusCount-delivered,cutoff_excluded:cutoffStats.cutoffExcluded,skipped_same_epoch:skippedSameEpoch,bm25_hits:currentHits.length,auxiliary_hits:auxHits.length,no_retrieval_cue:noCue,terms:dfs.map(t=>({term_hash:digest(t.term),df:t.df})),raw_bm25:currentHits.map(h=>h.score).sort((a,b)=>a-b).filter((_,i,a)=>i===0||i===a.length-1||i===Math.floor(a.length/2)),qualified:0,rejected_weak:0,unmatched:0,routes:{} as Record<string,number>};
  const rank=(ids:{id:string}[])=>new Map(ids.map((x,i)=>[x.id,i+1]));
  const bm25Rank=rank(currentHits),auxRank=rank(auxHits);
  const currentVectors=vectors.find(v=>v.provenance==='current'&&v.sourceKey===scope.sourceKey&&v.queryHash===digest(query.current))?.hits??[];
  const auxiliaryVectors=vectors.find(v=>v.provenance==='auxiliary'&&v.sourceKey===scope.sourceKey&&v.queryHash===digest(query.auxiliary??''))?.hits??[];
  const auxiliaryById=new Map(auxiliaryVectors.filter(h=>h.distance>=0&&h.distance<=VECTOR_CALIBRATED_MAX_DISTANCE).map((h,i)=>[h.id,{...h,rank:i+1}]));
  const filteredCurrentVectors=currentVectors.filter(h=>h.distance>=0&&h.distance<=VECTOR_CALIBRATED_MAX_DISTANCE);
  const vectorById=new Map(filteredCurrentVectors.map((h,i)=>[h.id,{...h,rank:i+1}]));
  const minCurrentDistance=filteredCurrentVectors.length?Math.min(...filteredCurrentVectors.map(h=>h.distance)):Number.POSITIVE_INFINITY;
  const owners=new Map<string,number>();let after='';
  // Only small canonical names, stamps, ranks and excerpts enter process memory.
  for(;;){const rows=(await tx.execute<{id:string;meta:CandidateEvidence}>(sql`SELECT id,meta FROM recall_bm25_work WHERE id>${after} ORDER BY id LIMIT 128`)).rows;if(!rows.length)break;for(const r of rows)for(const name of r.meta.entities??[]){const n=name.normalize('NFKC').toLowerCase();if(Array.from(n).length>=2)owners.set(n,(owners.get(n)??0)+1);}after=rows.at(-1)!.id;}
  const scored:CandidateEvidence[]=[];after='';
  for(;;){
   if(signal.aborted)throw new ReviewerError('reviewer_cancelled');
   const rows=(await tx.execute<{id:string;meta:CandidateEvidence}>(sql`SELECT id,meta FROM recall_bm25_work WHERE id>${after} ORDER BY id LIMIT 128`)).rows;if(!rows.length)break;
   for(const {meta:m}of rows){
    const vector=vectorById.get(m.id),v=vector&&vector.stamp.version===m.version&&vector.stamp.appendEpoch===m.append_epoch&&vector.stamp.contentHash===m.content_hash?vector:undefined;
    const av=auxiliaryById.get(m.id),a=av&&av.stamp.version===m.version&&av.stamp.appendEpoch===m.append_epoch&&av.stamp.contentHash===m.content_hash?av:undefined;
    const lexical=(words:string[])=>lexicalEvidence(words.filter(t=>Object.hasOwn(m.fields??{},t)).map(term=>({term,df:df.get(term)??corpusCount,title:m.fields![term]!.includes('title'),keyword:m.fields![term]!.includes('keyword'),body:m.fields![term]!.includes('body')} satisfies LexicalTerm)),corpusCount-delivered,words.length);
    const currentLex=lexical(current),auxiliaryLex=lexical(auxiliary);
    const explicit=(m.entities??[]).some(name=>owners.get(name.normalize('NFKC').toLowerCase())===1&&query.current.normalize('NFKC').toLowerCase().includes(name.normalize('NFKC').toLowerCase()));
    const strongVector=Boolean(v&&v.distance<=VECTOR_STRONG_DISTANCE);
    const calibratedVector=Boolean(
      v&&v.distance>VECTOR_STRONG_DISTANCE&&v.distance<=VECTOR_CALIBRATED_MAX_DISTANCE&&
      ((v.rank<=VECTOR_CALIBRATED_MAX_RANK&&v.distance<=minCurrentDistance+VECTOR_CALIBRATED_MARGIN)||currentLex.matched>0)
    );
    const qualification=qualifiesForReview({current:currentLex,auxiliary:auxiliaryLex,currentVector:strongVector,calibratedVector,auxiliaryVector:!!a,explicitEntity:explicit,auxiliaryAllowed:auxiliary.length>0,noCue});
    if(!qualification.eligible){if(bm25Rank.has(m.id)||auxRank.has(m.id)||v||a||explicit)diagnostics.rejected_weak++;else diagnostics.unmatched++;continue;}
    diagnostics.qualified++;diagnostics.routes[qualification.reason]=(diagnostics.routes[qualification.reason]??0)+1;
    const stamp={version:m.version,appendEpoch:m.append_epoch,contentHash:m.content_hash};
    // Qualification already occurred against the full canonical body above. This object
    // carries metadata only; scoreQualifiedRecallCandidate never treats it as fresh content.
    const candidate:Candidate={...stamp,id:m.id,agentId:agent,kind:m.kind,title:m.title,keywords:[],body:'',deliveryContent:'',readPolicy:'RECALL',lifecycle:'active',deleted:false,authorized:true,live:stamp,occurredAt:m.occurred_at};
    const score=scoreQualifiedRecallCandidate({candidate,scope,rejectionReasons:[],currentVectorRank:v?.rank,auxiliaryVectorRank:a?.rank,currentBM25Rank:bm25Rank.get(m.id),auxiliaryBM25Rank:auxRank.get(m.id),auxiliaryAllowed:auxiliary.length>0,explicitEntity:explicit,now:new Date().toISOString()});
    if(score.shadowScore>0){const reviewEvidence={reason:qualification.reason,current:currentLex,auxiliary:auxiliaryLex};delete m.fields;scored.push({...m,ranking_score:score.shadowScore,eligible_for_review:true,review_evidence:reviewEvidence,bm25_rank:bm25Rank.get(m.id)??null,vector_rank:v?.rank??null,auxiliary_bm25_rank:auxRank.get(m.id)??null,auxiliary_vector_rank:a?.rank??null,distance:v?.distance??null,score:score.shadowScore,features:score.features,reasons:score.reasonCodes});}
   }
   after=rows.at(-1)!.id;
  }
  scored.sort((a,b)=>b.score-a.score||(a.id<b.id?-1:a.id>b.id?1:0));
  const legacyRRF=fuse(legacy.keywordIds.slice(0,20),legacy.vectorIds.slice(0,20),12),bm25RRF=fuse(currentHits.slice(0,20).map(x=>x.id),currentVectors.slice(0,20).map(x=>x.id),12);
  scored.forEach((c,i)=>{c.custom_rank=i+1;c.legacy_rrf_rank=legacyRRF.indexOf(c.id)+1||null;c.bm25_rrf_rank=bm25RRF.indexOf(c.id)+1||null;});
  return{candidates:scored,corpusCount,delivered,cutoffExcluded:cutoffStats.cutoffExcluded,skippedSameEpoch,diagnostics,bm25Count:currentHits.length,legacyRRF,bm25RRF};
 });
}
