import type { RecallContextEntry } from '../../context/recall-dedup.js';
import type { NormalizedInputMessage } from '../../runtime/types.js';

export interface Stamp { version: number; appendEpoch: number; contentHash: string }
/** Caller-supplied, already authorized frozen projection; never fetches data itself. */
export interface Candidate extends Stamp {
  id: string;
  agentId: string;
  kind: 'managed_memory' | 'social_person' | 'social_event';
  title: string;
  keywords: string[];
  body: string;
  /** Exact current canonical model-readable payload (including append labels), from trusted materialization. */
  deliveryContent: string;
  readPolicy: 'ALWAYS' | 'RECALL' | 'MANUAL';
  lifecycle: 'active' | 'superseded';
  deleted: boolean;
  authorized: boolean;
  live: Stamp;
  /** Explicit canonical entity names, not ambiguous aliases. */
  entities?: string[];
  timeSensitiveEvent?: boolean;
  occurredAt?: string;
}
export interface Scope {
  agentId: string;
  sourceKey: string;
  currentSourceKey: string;
  /** Only the assembler's effective, retained messages, not a raw history scan. */
  retainedMessages: NormalizedInputMessage[];
  /** Only the session coordinator's verified current Session/Epoch evidence. */
  nativeReferences: RecallContextEntry[];
  /** Authoritative per-Epoch delivered memory IDs (including bundled dependencies). */
  epochDeliveredIds?: string[];
  /** Same-Generation cutoff so post-cutoff writes/edits cannot leak into this generation. */
  cutoff?: { asOf?: string; excludeGenerationId?: string };
}
export interface QuerySource {
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** Original visible prose; never a prompt with injected attachments/reasoning/tools. */
  prose: string;
  effective: boolean;
  internal: boolean;
}
export interface QueryPlan { current: string; auxiliary?: string; sourceKey: string }
export type Reason = 'agent_mismatch' | 'not_authorized' | 'not_recall' | 'deleted' | 'inactive'
  | 'stale_version' | 'stale_append_epoch' | 'stale_content' | 'empty' | 'delivered'
  | 'source_changed' | 'social_legacy_only' | 'no_current_vector' | 'no_aux_vector' | 'no_entity'
  | 'no_current_hit' | 'no_reliable_event_time' | 'invalid_stamp';
export interface Features { E0: number; B0: number; E1: number; B1: number; D: number; N: number; T: number }
export interface CandidateEvidence {
  candidate: Candidate;
  scope: Scope;
  rejectionReasons: Reason[];
  currentVectorRank?: number;
  currentBM25Rank?: number;
  auxiliaryVectorRank?: number;
  auxiliaryBM25Rank?: number;
  auxiliaryAllowed: boolean;
  explicitEntity: boolean;
  now: string;
}
export interface ScoredCandidate {
  id: string;
  version: number;
  appendEpoch: number;
  eligible: boolean;
  reasonCodes: Reason[];
  features: Features;
  /** Experimental score, NOT probability, NOT an injection decision. */
  shadowScore: number;
}
export interface VectorEvidence {
  provenance: 'current' | 'auxiliary' | 'legacy_mixed';
  queryHash: string;
  sourceKey: string;
  hits: { id: string; stamp: Stamp; distance: number }[];
}
export interface ExperimentInput {
  recallScoringExperiment?: { enabled: boolean };
  scope: Scope;
  query: QueryPlan;
  /** Complete authorized projection pool BEFORE the production keyword top20 cap. */
  corpus: Candidate[];
  vectors?: VectorEvidence[];
  legacy: { keywordIds: string[]; vectorIds: string[] };
  dictionary?: string[];
  now: string;
  /** Test injection or ICU capability probe; unavailable tokenizer fails shadow only. */
  tokenizer?: (text: string) => string[];
}
export interface ExperimentResult {
  mode: 'offline_shadow';
  legacyRRF: string[];
  bm25RRF: string[];
  customV1: string[];
  scored: ScoredCandidate[];
  rejected: { id: string; reasons: Reason[] }[];
  bm25: { id: string; score: number }[];
  /** Social retrieval stays on the existing controlled path, unmodified. */
  socialLegacyIds: string[];
  /** Private in-process excerpts of the undelivered portion; NEVER diagnostics or public DTO. */
  reviewExcerpts?: { id:string; excerpt:string }[];
  elapsedMs: number;
  missingCurrentVector: boolean;
}

/** Design contract ONLY: no reviewer implementation/network client in Stage A. */
export interface FutureReviewerInput {
  policyVersion: string;
  currentQuery: string;
  auxiliaryContext?: string;
  candidates: { id: string; title: string; kind: Candidate['kind']; summary: string; occurredAt?: string }[];
  // All relevant authorized candidates, batched against the selected model window.
}
export type FutureReviewerOutput = string[]; // [] or distinct unchanged offered IDs; no invented IDs or local count quota.
