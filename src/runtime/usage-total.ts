import type{NormalizedUsage}from'./types.js';
/** Sum complete upstream rounds once; a missing round/field remains unavailable, never a fabricated zero. */
export function sumRoundUsage(rounds:NormalizedUsage[]):NormalizedUsage{
 const out:NormalizedUsage={accuracy:rounds.every(u=>u.accuracy==='official')?'official':rounds.some(u=>u.accuracy==='estimated')?'estimated':'unavailable'};
 for(const key of ['inputTokens','outputTokens','totalTokens','reasoningTokens','cacheReadTokens','cacheCreationTokens','costAmount'])out[key]=rounds.every(u=>typeof u[key]==='number')?rounds.reduce((n,u)=>n+Number(u[key]),0):null;
 const currencies=new Set(rounds.map(u=>u.currency));out.currency=currencies.size===1?rounds[0]?.currency??null:null;if(currencies.size>1)out.costAmount=null;
 out.derivedFields=[...new Set(rounds.flatMap(u=>u.derivedFields??[]))];out.estimatedFields=[...new Set(rounds.flatMap(u=>u.estimatedFields??[]))];return out;
}
