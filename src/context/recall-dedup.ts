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
  }).map(item => ({ id: item.id, contentHash: item.contentHash, memoryVersion: item.memoryVersion, generationId: source.id, createdAt: source.createdAt.toISOString() }));
}

function same(item: FrozenMemoryItem, entry: RecallContextEntry): boolean {
  return item.id === entry.id && item.contentHash === entry.contentHash && item.memoryVersion === entry.memoryVersion;
}

/** Bounded v2 selection after effective-history dedup. ALWAYS never consumes this allowance. */
function selectRecall(items:FrozenMemoryItem[],limit:number,tokens:number,trace:(items:FrozenMemoryItem[])=>string|undefined){
 const always=items.filter(i=>i.policy!=='RECALL'),candidates=items.filter(i=>i.policy==='RECALL').slice(0,limit),selected:FrozenMemoryItem[]=[];
 const share=Math.floor(tokens/Math.max(1,candidates.length));
 for(const item of candidates){
  const points=Array.from(item.content);let lo=0,hi=points.length;
  while(lo<hi){const mid=Math.ceil((lo+hi)/2),candidate={...item,content:points.slice(0,mid).join(''),truncated:item.truncated||mid<points.length};
   if(estimateTokens(candidate.content)<=share&&estimateTokens(trace([...always,...selected,candidate])??'')<=tokens)lo=mid;else hi=mid-1;
  }
  if(!lo)continue;
  let content=points.slice(0,lo).join('');
  if(lo<points.length){const end=content.lastIndexOf('\n');if(end>content.length*.6)content=content.slice(0,end);}
  selected.push({...item,content,contentHash:createHash('sha256').update(content).digest('hex'),truncated:item.truncated||content!==item.content});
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
  recallLimit?:number;
  recallTokenBudget?:number;
}) {
  const { snapshot, fit } = input;
  const covered = (messages: NormalizedInputMessage[], item: FrozenMemoryItem) => (input.nativeReferences ?? []).some(entry => same(item, entry)) || messages.some(m => !m.isTrigger && (m.recallReferences ?? []).some(entry => (!input.eligible || input.eligible(entry)) && same(item, entry)));
  const initial = fit();
  let suppressed = snapshot.items.filter(item => item.policy === 'RECALL' && covered(initial.messages, item));
  for (;;) {
    const render=(items:FrozenMemoryItem[])=>{
      const reference=renderUntrustedMemoryReference({...snapshot,items,...(snapshot.promptSections?{promptSections:{...snapshot.promptSections,recall:buildRecallMemoryPrompt(items.filter(i=>i.policy==='RECALL'))}}:{})});
      return reference?'\n[Recall provenance '+JSON.stringify({generation_id:input.generationId,observed_at:snapshot.completedAt,versions:items.filter(i=>i.policy==='RECALL').map(i=>({id:i.id,version:i.memoryVersion,...(i.truncated?{truncated:true}:{})}))})+']'+reference:undefined;
    };
    const pool=snapshot.items.filter(item=>!suppressed.includes(item));
    const items=input.recallLimit?selectRecall(pool,input.recallLimit,input.recallTokenBudget??4000,render):pool;
    const next: MemoryRecallSnapshot = { ...snapshot, items,
      ...(snapshot.promptSections ? { promptSections: { ...snapshot.promptSections, recall: buildRecallMemoryPrompt(items.filter(i => i.policy === 'RECALL')) } } : {}),
      deduplicatedCount: suppressed.length,
    };
    delete next.renderedReference;
    const reference = renderUntrustedMemoryReference(next);
    const trace = reference ? '\n[Recall provenance ' + JSON.stringify({ generation_id: input.generationId, observed_at: snapshot.completedAt, versions: items.filter(i => i.policy === 'RECALL').map(i => ({ id: i.id, version: i.memoryVersion,...(i.truncated?{truncated:true}:{}) })) }) + ']' + reference : undefined;
    const fitted = fit(trace);
    const stillCovered = suppressed.filter(item => covered(fitted.messages, item));
    if (stillCovered.length !== suppressed.length) { suppressed = stillCovered; continue; }
    return { assembled: fitted, snapshot: { ...next,
      ...(next.retrieval?{retrieval:{...next.retrieval,estimatedTokens:estimateTokens(fitted.memoryReference??''),injectedCount:deliveredRecallEntries({...next,renderedReference:fitted.memoryReference},{id:input.generationId,createdAt:new Date(snapshot.completedAt),status:'completed'}).length}}:{}),
      truncated:next.truncated||items.some(i=>i.truncated)||pool.filter(i=>i.policy==='RECALL').length>items.filter(i=>i.policy==='RECALL').length,contextTruncated: fitted.memoryContextTruncated,
      ...(fitted.memoryReference !== undefined ? { renderedReference: fitted.memoryReference } : {}),
    } };
  }
}
