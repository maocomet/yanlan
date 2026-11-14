import { digest } from '../projection.js';
import { resolveContextBudget } from '../../context/budget.js';

export const REVIEWER_OUTPUT_POLICY = 'visible-v2-8192-total';
export const REVIEWER_TOTAL_OUTPUT_CEILING = 8192;
export const REVIEWER_VISIBLE_OUTPUT_BUDGET = 1024;
/** Consent covers the paid TOTAL ceiling, not merely the visible JSON. */
export const reviewerConsentFingerprint = (modelFingerprint: string) => digest([modelFingerprint, REVIEWER_OUTPUT_POLICY]);

/** No model-name guessing or unsupported reasoning controls. Unknown output capabilities
 * retain the old compatibility ceiling and explicitly report that limitation. */
export function reviewerOutputBudget(input: Parameters<typeof resolveContextBudget>[0] & {rawMetadata?: unknown}) {
 const raw = (input.rawMetadata ?? {}) as Record<string, unknown>;
 const top = (raw.top_provider ?? {}) as Record<string, unknown>;
 const hard = [raw.max_output_tokens, raw.max_completion_tokens, top.max_completion_tokens]
  .filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0);
 const original = resolveContextBudget({...input, params: {max_tokens: 1024}});
 // Larger output consumes the SAME existing window. Never enlarge the input window.
 const room = original.windowTokens - original.safetyReserve - original.noticeReserve - 4096;
 const total = Math.min(hard.length ? REVIEWER_TOTAL_OUTPUT_CEILING : 1024, ...hard, Math.max(64, room));
 return {total, visible: REVIEWER_VISIBLE_OUTPUT_BUDGET,
  source: hard.length ? 'provider-metadata' : 'unverified-output-compatibility-limit',
  reasoningHeadroom: Math.max(0, total - REVIEWER_VISIBLE_OUTPUT_BUDGET)};
}
