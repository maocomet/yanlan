import { estimateTokens } from '../../context/truncation.js';
import { ReviewerError, reviewerPrompt, type ReviewInput } from './core.js';
import { REVIEWER_POLICY } from './policy.js';

/** Transport batches follow the selected model's real input budget, never a candidate quota.
 * Every offered candidate occurs exactly once and keeps its original relevance ordering. */
export function reviewBatches(input: ReviewInput, inputTokens: number): ReviewInput[] {
  if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) throw new ReviewerError('reviewer_context_limit');
  if (!input.candidates.length) return [];
  const fixed = estimateTokens(REVIEWER_POLICY);
  const fits = (candidates: ReviewInput['candidates']) => fixed + estimateTokens(reviewerPrompt({...input, candidates})) <= inputTokens;
  const batches: ReviewInput[] = [];
  let current: ReviewInput['candidates'] = [];
  for (const candidate of input.candidates) {
    const proposed = [...current, candidate];
    if (fits(proposed)) { current = proposed; continue; }
    if (current.length) batches.push({...input, candidates: current});
    current = [candidate];
    if (!fits(current)) throw new ReviewerError('reviewer_context_limit');
  }
  if (current.length) batches.push({...input, candidates: current});
  return batches;
}
