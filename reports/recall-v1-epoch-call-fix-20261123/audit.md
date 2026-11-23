# Recall V1 Epoch & Call Provenance Fixes — Audit Report

- **Task Spec**: `maocomet/yanlan` PR #44 (`docs/tasks/yanlan-recall-v1-epoch-call-fixes-autorelease-20261123.md`, commit `1d190f4`)
- **Base Codeline**: `feat/automatic-memory-organization` (`637ae9b`, containing live CC production baseline `d2a6ed7` and Call V1 `3275589`)
- **Implementation Branch**: `fix/recall-v1-epoch-call-20261123` (code commit `098c59dcb8ba38ebc33f3821f2da91c4e7ff50be`)

## Root Causes Verified Before Implementation

1. **Call V1 & Frozen Provenance Mismatches (`reviewer_source_changed` / `trigger_or_frozen_input_mismatch`)**:
   - `generation_message_link.content_snapshot` and `ContextAssembler` dropped/overwrote raw user text with runtime-only wrappers (`call_event_prefix`, `call_tone_suffix`, `renderedReference`, `context_budget_notice`).
   - `reviewerSourceProof` filtered `m.source_event IS NULL`, dropping every voice call turn (`source_event->>'kind' = 'call_turn'`), and only proved single-generation `origin.content_snapshot || renderedReference`.
   - Deleted/hidden/unproven ancient history beyond the auxiliary window (`slice(-2)`) aborted the entire job instead of degrading gracefully.
2. **Same-Generation Cutoff Missing**:
   - `candidates.ts` and `ManagedMemoryService.recall` did not filter memories/appends/social records written at or after `g.created_at` or via `tool_call` in the same generation.
3. **Version/Fragment/Truncation Drift Causing Repeat Delivery Within One Epoch**:
   - `recall-dedup.ts` relied solely on in-window `renderedReference` matching exact `(id, memoryVersion, contentHash)` or complete fragment byte ranges, re-injecting previously delivered memories after edits, partial deliveries, or context window eviction within the same Epoch.
4. **Unbundled `social_event` / `social_person` & Over-4 Injections**:
   - `service.ts` pushed `social_person` into `selected_ids` alongside `social_event`, expanding 4 items into 5 and mismatching Compare / Classic / Active / Shadow unit counts.
5. **P1 Reviewer Usability & Concurrency**:
   - Hardcoded 17-phrase regex (`<= 24` chars) missed natural Chinese follow-ups; `lexicalEvidence` lacked a rare-body term route; vector gating cut off strictly at `<= 0.35`; `parseReview` rejected clean ```` ```json ```` fences and repeated valid IDs; `'recall-reviewer-shadow'` had `maxRetries: 0` on 429; Shadow allowed 2 concurrent runs and marked deterministic batch failures as `'uncertain'`.

## Architectural & Code Changes (`098c59dcb8ba38ebc33f3821f2da91c4e7ff50be`)

- **Provenance & Call Turns**: `src/runtime/types.ts`, `src/chat/types.ts`, `src/context/history.ts`, `src/context/assembler.ts`, `src/chat/generation-create.ts`, `src/memory-retrieval/reviewer/{source,active}.ts`.
  - Preserved pure authored `sourceContent` alongside rendered `content`.
  - Allowed `source_event->>'kind' = 'call_turn'` while continuing to exclude `reading_summary`, `call_summary`, `user_send_cancelled`, `wakeup_trigger`.
  - Added deterministic multi-wrapper proof (`verifyInjectedComposition`) and safe degradation (`partialSourceEvidence`, `skippedHistoryCount`) for ancient history beyond `slice(-2)`.
- **Same-Generation Cutoff**: `src/memory-retrieval/{cutoff,candidates}.ts`, `src/managed-memory/service.ts`, `src/repository/generation.ts`, `src/memory-retrieval/reviewer/{scoring,service,active}.ts`.
  - Excluded records created/modified at or after `cutoffAt` (microsecond precision) or via same-generation `tool_call`.
  - Added format-2 `memory_mutation_v03` pre-cutoff state reconstruction for Shadow historical analysis; strict `allowHistoricalReconstruction: false` for Active injection.
- **Per-Epoch Delivery Ledger**: `drizzle/0047_recall_epoch_ledger_v1.sql`, `drizzle/meta/_journal.json`, `src/db/schema/index.ts`, `src/context/{recall-epoch-ledger,recall-dedup}.ts`, `src/call/service.ts`, `src/server/app.ts`, `src/chat/generation-create.ts`, `src/memory-retrieval/reviewer/{source,scoring,active}.ts`.
  - Added table `memory_recall_epoch_delivery_v1` with narrow DML grant inheritance from `memory_reviewer_run_v1`.
  - Recorded completed non-maintenance generations atomically (including Call V1 `settleInterruptedGeneration`) and inherited forked/compacted boundaries (`compacted-unverified`, `ccPlan.mode === 'fork'`).
- **Bundling & `<= 4` Unit Cap**: `src/memory-retrieval/reviewer/{units,service,active,compare}.ts`, `src/managed-memory/{prompts,service,snapshot-route}.ts`, `ui/diary/{recall-panels.js,resources.js,live.css}`.
  - Shared `MAX_RECALL_UNITS = 4` across Classic, Active Fallback, Active V1, Shadow V1, Compare, and UI.
  - Bundled FK `social_person` as `dependencies` on `social_event` (`[linked_person_id=...]`) so `event + person` counts as 1 unit.
- **P1 Reviewer Usability**: `src/memory-retrieval/scoring-experiment/query.ts`, `src/memory-retrieval/reviewer/{quality,vector,core,scoring,worker,service}.ts`, `src/runtime/{retry,openrouter/runtime,glm/runtime,deepseek/runtime}.ts`, `src/server/app.ts`.
  - Added `isPureDeictic`, expanded `needsDisambiguation` (`<= 48` chars), `rareBody` lexical qualification, calibrated `0.35 < distance <= 0.40` vector qualification, clean fence unwrap & stable valid-ID dedup in `parseReview`, abort-aware 429-only `Retry-After` backoff for `'recall-reviewer-shadow'`, serialized Shadow concurrency (`max 1` shadow running while Active keeps slot 2), and explicit `'failed'` vs `'uncertain'` batch status accounting.
