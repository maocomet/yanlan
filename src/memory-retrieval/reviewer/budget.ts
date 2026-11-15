import { digest } from '../projection.js';
import { resolveContextBudget } from '../../context/budget.js';

// Kept only to read old policy fingerprints/diagnostics. These are NOT execution quotas.
export const REVIEWER_OUTPUT_POLICY = 'provider-default-v3';
export const REVIEWER_TOTAL_OUTPUT_CEILING = Number.POSITIVE_INFINITY;
export const REVIEWER_VISIBLE_OUTPUT_BUDGET = Number.POSITIVE_INFINITY;
export const reviewerConsentFingerprint = (modelFingerprint: string) => digest([modelFingerprint, REVIEWER_OUTPUT_POLICY]);

/** Input accounting still reserves output space. Supported chat APIs choose their own
 * output defaults; no fabricated model capability, JSON quota or reasoning cap is sent. */
export function reviewerOutputBudget(input: Parameters<typeof resolveContextBudget>[0] & {rawMetadata?: unknown}) {
 const budget = resolveContextBudget(input);
 return {total: budget.outputReserve, visible: 0, source: 'provider-default-local-reserve', reasoningHeadroom: 0};
}
