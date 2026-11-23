/** Evidence qualification is separate from ranking: a positive rank is not relevance.
 * No top-K or count/output quota. Thresholds derive from corpus term prevalence. */
export interface LexicalTerm { term:string; df:number; title:boolean; keyword:boolean; body:boolean }
export function lexicalEvidence(terms:LexicalTerm[],corpus:number,queryTerms:number){
 const originalMatches=terms.length;
 // Dictionary substrings are correlated, not independent evidence routes.
 terms=terms.filter(t=>!terms.some(other=>other.term!==t.term&&other.term.includes(t.term)));
 const n=Math.max(1,corpus),background=Math.sqrt(n);
 const focused=terms.filter(t=>t.df<=background);
 const anchored=focused.some(t=>t.title||t.keyword);
 const rare=focused.some(t=>t.df===1);
 const rareBodyMaxDf=Math.max(2,Math.min(5,Math.floor(n*0.015)));
 const rareBody=n>=4&&focused.some(t=>t.body&&t.df<=rareBodyMaxDf&&t.df<n/2);
 // Multiple individually common terms can jointly identify a specific subject.
 const expected=n*terms.reduce((p,t)=>p*Math.min(1,t.df/n),1);
 const combined=terms.length>1&&expected<=background;
 // Homogeneous topical libraries have no DF contrast; complete, anchored topic
 // queries are evidence too. This is not a licence for one common nickname.
 const completeTopic=originalMatches===queryTerms&&terms.length>0&&terms.every(t=>t.df===n)&&terms.some(t=>t.title||t.keyword);
 return{eligible:terms.length>0&&(n<=2||anchored||rare||rareBody||focused.length>1||focused.length===1&&queryTerms===1||combined||completeTopic),matched:terms.length,focused:focused.length,expected_matches:expected};
}
export function qualifiesForReview(input:{current:ReturnType<typeof lexicalEvidence>;auxiliary:ReturnType<typeof lexicalEvidence>;currentVector:boolean;calibratedVector?:boolean;auxiliaryVector:boolean;explicitEntity:boolean;auxiliaryAllowed:boolean;noCue:boolean}){
 if(input.noCue)return{eligible:false,reason:'no_retrieval_cue'};
 if(input.currentVector)return{eligible:true,reason:input.current.matched?'dual_route':'current_vector'};
 if(input.explicitEntity)return{eligible:true,reason:'explicit_entity'};
 if(input.current.eligible)return{eligible:true,reason:'current_lexical_evidence'};
 if(input.calibratedVector)return{eligible:true,reason:input.current.matched?'dual_route':'calibrated_vector'};
 if(input.auxiliaryAllowed&&(input.auxiliaryVector||input.auxiliary.eligible))return{eligible:true,reason:'resolved_reference'};
 return{eligible:false,reason:'weak_lexical_overlap'};
}
/** Exact Unicode source windows, never an invented vector-localized passage.
 * Semantic-only candidates get distributed samples with an explicit sampling label. */
export function reviewExcerpt(body:string,terms:string[],limit=360){
 const chars=Array.from(body),normalized=body.normalize('NFKC').toLowerCase();
 const windows:{start:number;end:number}[]=[];
 for(const term of [...new Set(terms)].sort((a,b)=>Array.from(b).length-Array.from(a).length)){const at=normalized.indexOf(term.normalize('NFKC').toLowerCase());if(at<0)continue;
  // Normalization may change UTF-16 lengths; locate again in original-codepoint windows.
  const exact=body.toLowerCase().indexOf(term.toLowerCase());
  if(exact<0)continue;const offset=Array.from(body.slice(0,exact)).length;
  if(windows.some(w=>offset>=w.start&&offset<w.end))continue;
  windows.push({start:Math.max(0,offset-30),end:Math.min(chars.length,offset+90)});
  if(windows.length*120>=limit)break;
 }
 const mode=windows.length?'matched_windows':'distributed_samples';
 if(!windows.length){if(chars.length<=limit)return{excerpt:body,truncated:false,mode};
  for(const start of[0,Math.max(0,Math.floor(chars.length/2)-60),Math.max(0,chars.length-120)])windows.push({start,end:Math.min(chars.length,start+120)});
 }
 windows.sort((a,b)=>a.start-b.start);const merged:{start:number;end:number}[]=[];
 for(const w of windows){const last=merged.at(-1);if(last&&w.start<=last.end)last.end=Math.max(last.end,w.end);else merged.push({...w});}
 const excerpt=merged.map(w=>(w.start?'…':'')+chars.slice(w.start,w.end).join('')+(w.end<chars.length?'…':'')).join('\n');
 return{excerpt,truncated:merged.length!==1||merged[0]!.start!==0||merged[0]!.end<chars.length,mode};
}
