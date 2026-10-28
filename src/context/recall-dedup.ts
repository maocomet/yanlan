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

/** Recheck after the REAL budget fit: a candidate must return if adding another recall evicts its historical source. */
export function fitDeduplicatedRecall(input: {
  snapshot: MemoryRecallSnapshot;
  generationId: string;
  fit: (reference?: string) => ContextAssembled & { memoryReference?: string; memoryContextTruncated: boolean };
  eligible?: (entry: RecallContextEntry) => boolean;
  /** Verified entries still in a resumed native Session even when omitted from server replay. */
  nativeReferences?: RecallContextEntry[];
}) {
  const { snapshot, fit } = input;
  const covered = (messages: NormalizedInputMessage[], item: FrozenMemoryItem) => (input.nativeReferences ?? []).some(entry => same(item, entry)) || messages.some(m => !m.isTrigger && (m.recallReferences ?? []).some(entry => (!input.eligible || input.eligible(entry)) && same(item, entry)));
  const initial = fit();
  let suppressed = snapshot.items.filter(item => item.policy === 'RECALL' && covered(initial.messages, item));
  for (;;) {
    const items = snapshot.items.filter(item => !suppressed.includes(item));
    const next: MemoryRecallSnapshot = { ...snapshot, items,
      ...(snapshot.promptSections ? { promptSections: { ...snapshot.promptSections, recall: buildRecallMemoryPrompt(items.filter(i => i.policy === 'RECALL')) } } : {}),
      deduplicatedCount: suppressed.length,
    };
    delete next.renderedReference;
    const reference = renderUntrustedMemoryReference(next);
    const trace = reference ? '\n[Recall provenance ' + JSON.stringify({ generation_id: input.generationId, observed_at: snapshot.completedAt, versions: items.filter(i => i.policy === 'RECALL').map(i => ({ id: i.id, version: i.memoryVersion })) }) + ']' + reference : undefined;
    const fitted = fit(trace);
    const stillCovered = suppressed.filter(item => covered(fitted.messages, item));
    if (stillCovered.length !== suppressed.length) { suppressed = stillCovered; continue; }
    return { assembled: fitted, snapshot: { ...next, contextTruncated: fitted.memoryContextTruncated,
      ...(fitted.memoryReference !== undefined ? { renderedReference: fitted.memoryReference } : {}),
    } };
  }
}
