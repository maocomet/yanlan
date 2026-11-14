import { performance } from 'node:perf_hooks';
import { fitDeduplicatedRecall } from '../../context/recall-dedup.js';
import type { MemoryRecallSnapshot } from '../../memory-recall/types.js';
import { buildRecallMemoryPrompt } from '../../managed-memory/prompts.js';
import { digest, fuse } from '../projection.js';
import { ChineseBM25 } from './bm25.js';
import { gateCandidate, rankRecallCandidates } from './scoring.js';
import { needsDisambiguation } from './query.js';
import { chineseTokenizer } from './tokenizer.js';
import type { Candidate, ExperimentInput, ExperimentResult, Reason, Stamp } from './types.js';

export type ShadowOutcome = { status: 'disabled' } | { status: 'failed'; errorCode: 'shadow_unavailable' | 'shadow_capacity' | 'shadow_source_changed' } | { status: 'completed'; result: ExperimentResult };
const sameStamp = (a: Stamp, b: Stamp) => a.version === b.version && a.appendEpoch === b.appendEpoch && a.contentHash === b.contentHash;
/** No imports into Generation/hybrid/runtime. No network, DB, timers, logs, or persistent configuration. */
export function runRecallScoringExperiment(input: ExperimentInput): ShadowOutcome {
  if (input.recallScoringExperiment?.enabled !== true) return { status: 'disabled' };
  if (input.scope.sourceKey !== input.scope.currentSourceKey || input.query.sourceKey !== input.scope.sourceKey) return { status: 'failed', errorCode: 'shadow_source_changed' };
  const start = performance.now();
  // Offline resource guard: fail shadow, never silently truncate the candidate corpus.
  if (input.corpus.length > 10000 || input.corpus.reduce((n, c) => n + c.body.length + c.deliveryContent.length + c.title.length + c.keywords.join('').length, 0) > 16_000_000
    || input.query.current.length > 8000 || (input.query.auxiliary?.length ?? 0) > 1600) return { status: 'failed', errorCode: 'shadow_capacity' };
  try {
    const rejected: ExperimentResult['rejected'] = [], allowed: Candidate[] = [], ids = new Set<string>();
    for (const c of input.corpus) {
      const reasons = gateCandidate(c, input.scope);
      if (reasons.length) { rejected.push({ id: c.id, reasons }); continue; }
      if (ids.has(c.id)) {
        if (!sameStamp(allowed.find(a => a.id === c.id)!, c)) throw new Error('ambiguous_projection');
        continue;
      }
      ids.add(c.id); allowed.push(c);
    }
    // Reuse exact production fragment/version/native proof logic, without fitting or injecting any live prompt.
    const items = allowed.map(c => ({ id: c.id, policy: 'RECALL' as const, title: c.title, content: c.deliveryContent, contentHash: digest(c.deliveryContent), memoryVersion: c.version, truncated: false }));
    const snapshot: MemoryRecallSnapshot = { schemaVersion: 1, mode: 'auto', query: null, normalizedQuery: null, queryHash: null,
      toolName: 'managed_memory', toolVersion: 'offline-shadow-v1', bridgeVersion: 'offline', requestedAt: input.now, completedAt: input.now,
      status: 'completed', budget: { topK: 20, maxItemChars: 4000, maxTotalChars: 12000, maxEstimatedTokens: 4000, timeoutMs: 800, maxConcurrent: 1 },
      items, truncated: false, contextTruncated: false, promptSections: { always: '', recall: buildRecallMemoryPrompt(items) } };
    const remaining = new Map(fitDeduplicatedRecall({ snapshot, generationId: 'offline-shadow-only', nativeReferences: input.scope.nativeReferences,
      fit: () => ({ systemPrompt: '', messages: input.scope.retainedMessages, triggerMessageIds: [], truncatedCount: 0, memoryContextTruncated: false }) }).snapshot.items.map(i => [i.id, i.content]));
    const pool = allowed.filter(c => { if (remaining.has(c.id)) return true; rejected.push({ id: c.id, reasons: ['delivered'] }); return false; });
    const tokenize = input.tokenizer ?? chineseTokenizer(input.dictionary);
    const index = new ChineseBM25(pool.map(c => ({ ...c, body: remaining.get(c.id) === c.deliveryContent ? c.body : remaining.get(c.id)! })), tokenize);
    const auxiliaryQuery = needsDisambiguation(input.query.current) ? input.query.auxiliary : undefined;
    const bm25 = index.search(input.query.current), auxiliary = auxiliaryQuery ? index.search(auxiliaryQuery) : [];
    const rank = (list: { id: string }[], id: string) => { const at = list.findIndex(h => h.id === id); return at < 0 ? undefined : at + 1; };
    const vectorList = (provenance: 'current' | 'auxiliary') => {
      const query = provenance === 'current' ? input.query.current : auxiliaryQuery;
      if (!query) return [];
      const list = input.vectors?.find(v => v.provenance === provenance && v.sourceKey === input.scope.sourceKey && v.queryHash === digest(query));
      const seen = new Set<string>();
      // Preserve supplied retrieval ranks, reject stale snapshots/distance; no new embeddings are requested.
      return (list?.hits ?? []).filter(h => {
        const c = pool.find(c => c.id === h.id);
        if (!c || seen.has(h.id) || !sameStamp(c, h.stamp) || !Number.isFinite(h.distance) || h.distance < 0 || h.distance > .35) return false;
        seen.add(h.id); return true;
      }).slice(0, 20);
    };
    const currentVector = vectorList('current'), auxiliaryVector = vectorList('auxiliary');
    const entityOwners = new Map<string, Set<string>>();
    for (const c of allowed) for (const name of c.entities ?? []) {
      // Exact multi-character canonical entities only; no blanket ban on two-character names.
      const normalized = name.normalize('NFKC').toLowerCase(); if (Array.from(normalized).length < 2) continue;
      const owners = entityOwners.get(normalized) ?? new Set<string>(); owners.add(c.id); entityOwners.set(normalized, owners);
    }
    const scored = rankRecallCandidates(pool.map(candidate => ({ candidate, scope: input.scope, rejectionReasons: [] as Reason[],
      currentVectorRank: rank(currentVector, candidate.id), currentBM25Rank: rank(bm25, candidate.id),
      auxiliaryVectorRank: rank(auxiliaryVector, candidate.id), auxiliaryBM25Rank: rank(auxiliary, candidate.id), auxiliaryAllowed: !!auxiliaryQuery,
      explicitEntity: (candidate.entities ?? []).some(name => { const n = name.normalize('NFKC').toLowerCase(); return entityOwners.get(n)?.size === 1 && input.query.current.normalize('NFKC').toLowerCase().includes(n); }), now: input.now })));
    const cleanLegacy = (list: string[]) => [...new Set(list)].filter(id => pool.some(c => c.id === id)).slice(0, 20);
    return { status: 'completed', result: { mode: 'offline_shadow',
      legacyRRF: fuse(cleanLegacy(input.legacy.keywordIds), cleanLegacy(input.legacy.vectorIds), 12),
      bm25RRF: fuse(bm25.map(h => h.id), currentVector.map(h => h.id), 12),
      customV1: scored.slice(0, 12).map(c => c.id), scored, rejected, bm25,
      socialLegacyIds: [...new Set([...input.legacy.keywordIds, ...input.legacy.vectorIds])].filter(id => input.corpus.some(c => c.id === id && c.kind !== 'managed_memory' && gateCandidate(c, input.scope).every(reason => reason === 'social_legacy_only'))),
      reviewExcerpts: scored.slice(0,12).map(c=>({id:c.id,excerpt:Array.from(remaining.get(c.id)!).slice(0,160).join('')})),
      elapsedMs: performance.now() - start, missingCurrentVector: currentVector.length === 0 } };
  } catch {
    // Never export arbitrary exception messages (may contain private text).
    return { status: 'failed', errorCode: 'shadow_unavailable' };
  }
}
