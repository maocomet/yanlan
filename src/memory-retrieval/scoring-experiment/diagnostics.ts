import { createHmac } from 'node:crypto';
import type { ExperimentResult } from './types.js';
/** Ephemeral per-run salt is caller-owned; never a persisted/global memory identifier. */
export function sanitizedDiagnostics(result: ExperimentResult, salt: string) {
  if (salt.length < 16) throw new Error('diagnostic_salt_required');
  const hash = (id: string) => createHmac('sha256', salt).update(id).digest('hex').slice(0, 24);
  return {
    schema: 'recall-scoring-shadow-v1', mode: result.mode, elapsedMs: result.elapsedMs,
    missingCurrentVector: result.missingCurrentVector,
    rankings: Object.fromEntries((['legacyRRF', 'bm25RRF', 'customV1'] as const).map(key => [key, result[key].map((id, index) => ({ idHash: hash(id), rank: index + 1 }))])),
    scored: result.scored.map(c => ({ idHash: hash(c.id), version:c.version, appendEpoch:c.appendEpoch, score: c.shadowScore, features: c.features, reasons: c.reasonCodes })),
    rejected: result.rejected.map(c => ({ idHash: hash(c.id), reasons: c.reasons })),
    socialLegacyCount: result.socialLegacyIds.length,
  };
}
