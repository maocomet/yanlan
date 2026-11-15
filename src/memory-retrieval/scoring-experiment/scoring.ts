import type { Candidate, CandidateEvidence, Features, Reason, Scope, ScoredCandidate } from './types.js';
import { digest } from '../projection.js';
import { compareIds } from './bm25.js';
export const candidateHash = (c: Pick<Candidate, 'title' | 'keywords' | 'body'>) => digest([c.title, c.keywords.join('、'), c.body].join('\n'));
export function gateCandidate(c: Candidate, scope: Scope): Reason[] {
  const reasons: Reason[] = [];
  if (![c.version, c.live.version].every(n => Number.isSafeInteger(n) && n > 0) || ![c.appendEpoch, c.live.appendEpoch].every(n => Number.isSafeInteger(n) && n >= 0) || !scope.sourceKey) reasons.push('invalid_stamp');
  if (scope.sourceKey !== scope.currentSourceKey) reasons.push('source_changed');
  if (c.agentId !== scope.agentId) reasons.push('agent_mismatch');
  if (!c.authorized) reasons.push('not_authorized');
  if (c.readPolicy !== 'RECALL') reasons.push('not_recall');
  if (c.deleted) reasons.push('deleted');
  if (c.lifecycle !== 'active') reasons.push('inactive');
  if (c.version !== c.live.version) reasons.push('stale_version');
  if (c.appendEpoch !== c.live.appendEpoch) reasons.push('stale_append_epoch');
  if (c.contentHash !== c.live.contentHash || c.contentHash !== candidateHash(c)) reasons.push('stale_content');
  if (!c.body.trim() || !c.deliveryContent.trim()) reasons.push('empty');
  return reasons;
}
export interface ScoreParams { weights: Omit<Features, 'T'>; eventTimeBonus: number }
export const SCORE_DEFAULTS: Readonly<ScoreParams> = Object.freeze({ weights: Object.freeze({ E0: .43, B0: .33, E1: .09, B1: .04, D: .06, N: .05 }), eventTimeBonus: 0 });
export const normalizeRank = (r?: number) => r !== undefined && Number.isInteger(r) && r > 0 ? 1 / Math.log2(1 + r) : 0;
export function scoreRecallCandidate(e: CandidateEvidence, params: ScoreParams = SCORE_DEFAULTS): ScoredCandidate {
  if (Object.values(params.weights).some(n => !Number.isFinite(n) || n < 0) || !Number.isFinite(params.eventTimeBonus) || params.eventTimeBonus < 0 || params.eventTimeBonus > .05) throw new Error('invalid_score_params');
  const features: Features = { E0: 0, B0: 0, E1: 0, B1: 0, D: 0, N: 0, T: 0 };
  const rejected = [...new Set([...gateCandidate(e.candidate, e.scope), ...e.rejectionReasons])];
  if (rejected.length) return { id: e.candidate.id, version: e.candidate.version, appendEpoch: e.candidate.appendEpoch, eligible: false, reasonCodes: rejected, features, shadowScore: 0 };
  return scoreQualifiedRecallCandidate(e, params);
}
/** Scoring only, for rows already qualified while streaming canonical database projections. */
export function scoreQualifiedRecallCandidate(e: CandidateEvidence, params: ScoreParams = SCORE_DEFAULTS): ScoredCandidate {
  const features: Features = { E0: 0, B0: 0, E1: 0, B1: 0, D: 0, N: 0, T: 0 };
  features.E0 = normalizeRank(e.currentVectorRank); features.B0 = normalizeRank(e.currentBM25Rank);
  features.E1 = e.auxiliaryAllowed ? normalizeRank(e.auxiliaryVectorRank) : 0;
  features.B1 = e.auxiliaryAllowed ? normalizeRank(e.auxiliaryBM25Rank) : 0;
  features.D = features.E0 > 0 && features.B0 > 0 ? 1 : 0; features.N = e.explicitEntity ? 1 : 0;
  const occurred = Date.parse(e.candidate.occurredAt ?? ''), now = Date.parse(e.now);
  if (e.candidate.timeSensitiveEvent && Number.isFinite(occurred) && Number.isFinite(now)) features.T = Math.exp(-Math.max(0, (now - occurred) / 86400000) / 30);
  const reasonCodes: Reason[] = [];
  if (!features.E0) reasonCodes.push('no_current_vector'); if (!features.E1) reasonCodes.push('no_aux_vector');
  if (!features.N) reasonCodes.push('no_entity'); if (!features.E0 && !features.B0) reasonCodes.push('no_current_hit');
  if (!features.T) reasonCodes.push('no_reliable_event_time');
  const score = (Object.keys(params.weights) as (keyof ScoreParams['weights'])[]).reduce((s, key) => s + params.weights[key] * features[key], 0);
  return { id: e.candidate.id, version: e.candidate.version, appendEpoch: e.candidate.appendEpoch, eligible: true, reasonCodes, features, shadowScore: score * (1 + params.eventTimeBonus * features.T) };
}
export function rankRecallCandidates(evidence: CandidateEvidence[], params: ScoreParams = SCORE_DEFAULTS): ScoredCandidate[] {
  return evidence.map(e => scoreRecallCandidate(e, params)).filter(e => e.eligible && e.shadowScore > 0).sort((a, b) => b.shadowScore - a.shadowScore || compareIds(a.id, b.id));
}
