import {createHash} from 'node:crypto';
import {estimateTokens} from './truncation.js';
import type { FrozenMemoryItem, MemoryRecallSnapshot } from '../memory-recall/types.js';
import { renderUntrustedMemoryReference } from '../memory-recall/service.js';
import { buildRecallMemoryPrompt } from '../managed-memory/prompts.js';
import type { NormalizedInputMessage } from '../runtime/types.js';
import type { ContextAssembled } from './types.js';

/** Backend provenance only. Never infer delivery from user-authored text or a permanent seen-ID list. */
export interface RecallContextEntry {
  id: string;
  contentHash: string;
  memoryVersion?: number;
  fragment?: FrozenMemoryItem['fragment'];
  /** Allows conservative prefix verification for legacy partial snapshots. */
  contentLength?: number;
  /** Linked person dependency IDs delivered together with this event unit. */
  dependencyIds?: string[];
  generationId: string;
  createdAt: string;
}

export function deliveredRecallEntries(snapshot: MemoryRecallSnapshot | undefined, source: { id: string; createdAt: Date; status: string }): RecallContextEntry[] {
  if (source.status !== 'completed' || snapshot?.toolName !== 'managed_memory' || snapshot.status !== 'completed' || snapshot.mode === 'off' || !snapshot.renderedReference) return [];
  return snapshot.items.filter(item => {
    if (item.policy !== 'RECALL' || !item.content || !item.contentHash) return false;
    // Match the complete canonical entry, including its ID and text. A truncated reference is not proof of full delivery.
    const single = buildRecallMemoryPrompt([item]);
    const start = single.indexOf(item.personId ? '[person_id=' : '[memory_id=');
    return start >= 0 && snapshot.renderedReference!.includes(single.slice(start, single.lastIndexOf('</memory_recall>')));
  }).map(item => ({
    id: item.id,
    contentHash: item.contentHash,
    memoryVersion: item.memoryVersion,
    fragment: item.fragment,
    contentLength: Array.from(item.content).length,
    ...(item.dependencies?.length ? { dependencyIds: item.dependencies.map(d => d.id) } : {}),
    generationId: source.id,
    createdAt: source.createdAt.toISOString(),
  }));
}

const hash = (text:string) => createHash('sha256').update(text).digest('hex');

/** Only verified delivered ranges count. Absence of evidence (Epoch/compaction) restores eligibility. */
function remaining(item:FrozenMemoryItem,entries:RecallContextEntry[]):FrozenMemoryItem|undefined {
 const points=Array.from(item.content),ranges:Array<[number,number]>=[];
 for(const entry of entries){
  if(item.id!==entry.id||item.memoryVersion!==entry.memoryVersion)continue;
  if(item.contentHash===entry.contentHash){ranges.push([0,points.length]);continue;}
  const f=entry.fragment;
  const start=f?.start??0,end=f?.end??entry.contentLength;
  if(end===undefined||!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start||end>points.length)continue;
  if(f&&f.sourceHash!==item.contentHash)continue;
  if(hash(points.slice(start,end).join(''))===entry.contentHash)ranges.push([start,end]);
 }
 ranges.sort((a,b)=>a[0]-b[0]);let start=0,end=points.length;
 for(const [lo,hi]of ranges){if(lo>start){end=lo;break;}start=Math.max(start,hi);}
 if(start>=points.length)return;
 if(start===0&&end===points.length)return item;
 const content=points.slice(start,end).join('');
 return {...item,content,contentHash:hash(content),truncated:true,fragment:{sourceHash:item.contentHash,start,end}};
}

/** Bounded v2 selection after effective-history dedup. ALWAYS never consumes this allowance. */
function selectRecall(items:FrozenMemoryItem[],limit:number,tokens:number,trace:(items:FrozenMemoryItem[])=>string|undefined){
 const always=items.filter(i=>i.policy!=='RECALL'),candidates=items.filter(i=>i.policy==='RECALL').slice(0,limit),selected:FrozenMemoryItem[]=[];
 const share=Math.floor(tokens/Math.max(1,candidates.length));
 for(const item of candidates){
  const points=Array.from(item.content);let lo=0,hi=points.length;
  while(lo<hi){const mid=Math.ceil((lo+hi)/2),candidate={...item,content:points.slice(0,mid).join(''),truncated:item.truncated||mid<points.length,
    ...(item.fragment||mid<points.length?{fragment:{sourceHash:item.fragment?.sourceHash??item.contentHash,start:item.fragment?.start??0,end:(item.fragment?.start??0)+mid}}:{})};
   if(estimateTokens(candidate.content)<=share&&estimateTokens(trace([...always,...selected,candidate])??'')<=tokens)lo=mid;else hi=mid-1;
  }
  if(!lo)continue;
  let content=points.slice(0,lo).join('');
  if(lo<points.length){const end=content.lastIndexOf('\n');if(end>content.length*.6)content=content.slice(0,end);}
  selected.push({...item,content,contentHash:hash(content),truncated:item.truncated||content!==item.content,
   ...(item.fragment||content!==item.content?{fragment:{sourceHash:item.fragment?.sourceHash??item.contentHash,start:item.fragment?.start??0,end:(item.fragment?.start??0)+Array.from(content).length}}:{})});
 }
 return [...always,...selected];
}

/** Recheck after the REAL budget fit: a candidate must return if adding another recall evicts its historical source. */
export function fitDeduplicatedRecall(input: {
  snapshot: MemoryRecallSnapshot;
  generationId: string;
  fit: (reference?: string) => ContextAssembled & { memoryReference?: string; memoryContextTruncated: boolean };
  eligible?: (entry: RecallContextEntry) => boolean;
  /** Verified entries still in a resumed native Session even when omitted from server replay. */
  nativeReferences?: RecallContextEntry[];
  /** Authoritative per-Epoch delivered memory IDs; overrides fragment/version drift within the same Epoch. */
  epochDeliveredIds?: ReadonlySet<string>;
  recallLimit?:number;
  recallTokenBudget?:number;
}) {
  const { snapshot, fit } = input;
  const epochDeliveredIds = input.epochDeliveredIds;
  const evidence = (messages:NormalizedInputMessage[]) => [...(input.nativeReferences??[]),...messages.filter(m=>!m.isTrigger).flatMap(m=>(m.recallReferences??[]).filter(e=>!input.eligible||input.eligible(e)))];
  let retained=evidence(fit().messages);
  for (;;) {
    const render=(items:FrozenMemoryItem[])=>{
      const reference=renderUntrustedMemoryReference({...snapshot,items,...(snapshot.promptSections?{promptSections:{...snapshot.promptSections,recall:buildRecallMemoryPrompt(items.filter(i=>i.policy==='RECALL'))}}:{})});
      return reference?'\n[Recall provenance '+JSON.stringify({generation_id:input.generationId,observed_at:snapshot.completedAt,versions:items.filter(i=>i.policy==='RECALL').map(i=>({id:i.id,version:i.memoryVersion,...(i.fragment?{fragment:i.fragment}:{}),...(i.truncated?{truncated:true}:{})}))})+']'+reference:undefined;
    };
    const retainedDeliveredIds = new Set<string>(retained.flatMap(e => [e.id, ...(e.dependencyIds ?? [])]));
    let skippedSameEpochCount = 0;
    const seenPrimaryOrDepInRound = new Set<string>();
    const pool=snapshot.items.flatMap(item=>{
      if(item.policy!=='RECALL')return[item];
      if(epochDeliveredIds?.has(item.id)){skippedSameEpochCount++;return[];}
      const rest=remaining(item,retained);
      if(!rest)return[];
      let cleaned = rest;
      if(rest.dependencies?.length){
        const deps = rest.dependencies.filter(dep =>
          !epochDeliveredIds?.has(dep.id) &&
          !retainedDeliveredIds.has(dep.id) &&
          !seenPrimaryOrDepInRound.has(dep.id)
        );
        for(const d of deps)seenPrimaryOrDepInRound.add(d.id);
        cleaned = deps.length === rest.dependencies.length ? rest : { ...rest, dependencies: deps.length ? deps : undefined };
      }
      seenPrimaryOrDepInRound.add(cleaned.id);
      return[cleaned];
    });
    const suppressed=snapshot.items.filter(i=>i.policy==='RECALL').length-pool.filter(i=>i.policy==='RECALL').length;
    const items=input.recallLimit?selectRecall(pool,input.recallLimit,input.recallTokenBudget??4000,render):pool;
    const next: MemoryRecallSnapshot = { ...snapshot, items,
      ...(snapshot.promptSections ? { promptSections: { ...snapshot.promptSections, recall: buildRecallMemoryPrompt(items.filter(i => i.policy === 'RECALL')) } } : {}),
      deduplicatedCount: suppressed,
    };
    delete next.renderedReference;
    const reference = renderUntrustedMemoryReference(next);
    const trace = reference ? '\n[Recall provenance ' + JSON.stringify({ generation_id: input.generationId, observed_at: snapshot.completedAt, versions: items.filter(i => i.policy === 'RECALL').map(i => ({ id: i.id, version: i.memoryVersion,...(i.fragment?{fragment:i.fragment}:{}),...(i.truncated?{truncated:true}:{}) })) }) + ']' + reference : undefined;
    const fitted = fit(trace);
    // Monotonic evidence removal terminates even when recall itself evicts its old source.
    const actual=new Set(evidence(fitted.messages).map(e=>JSON.stringify(e)));
    const stillRetained=retained.filter(e=>actual.has(JSON.stringify(e)));
    if(stillRetained.length!==retained.length){retained=stillRetained;continue;}
    return { assembled: fitted, skippedSameEpochCount, snapshot: { ...next,
      ...(next.retrieval?{retrieval:{...next.retrieval,estimatedTokens:estimateTokens(fitted.memoryReference??''),injectedCount:deliveredRecallEntries({...next,renderedReference:fitted.memoryReference},{id:input.generationId,createdAt:new Date(snapshot.completedAt),status:'completed'}).length}}:{}),
      truncated:next.truncated||items.some(i=>i.truncated)||pool.filter(i=>i.policy==='RECALL').length>items.filter(i=>i.policy==='RECALL').length,contextTruncated: fitted.memoryContextTruncated,
      ...(fitted.memoryReference !== undefined ? { renderedReference: fitted.memoryReference } : {}),
    } };
  }
}
