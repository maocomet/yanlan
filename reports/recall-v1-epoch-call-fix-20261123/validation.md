# Recall V1 Epoch & Call Provenance Fixes — Validation Report

- **Validated Code Commit**: `098c59dcb8ba38ebc33f3821f2da91c4e7ff50be` (`fix/recall-v1-epoch-call-20261123`)
- **Database Migration**: `drizzle/0047_recall_epoch_ledger_v1.sql` (`48` migrations total `0000`–`0047`)

## Static & Build Verification (Local `yanlandev`)

- `npm run typecheck`: PASS (`0` errors)
- Scoped `npx eslint src/ tests/recall-v1-epoch-call-fixes.unit.test.ts tests/recall-v1-epoch-call-fixes.db.test.ts`: PASS (`0` errors)
  - Note: Pre-existing repo-wide `npm run lint` reports one untouched unused variable in `tests/memory-checkup.db.test.ts:124`.
- `node --check ui/diary/recall-panels.js && node --check ui/diary/resources.js`: PASS
- `npm run build && npm run build:scripts`: PASS (script entrypoints, v0.1 fixture provenance, and release layout verifiers green)

## Vitest Suites Executed on Final Code

### Unit Suites (`7/7` files, `88/88` tests passed)
- `tests/recall-scoring.unit.test.ts`: `31 passed`
- `tests/recall-dedup.test.ts`: `20 passed`
- `tests/recall-quality.unit.test.ts`: `6 passed`
- `tests/recall-human-first.unit.test.ts`: `4 passed`
- `tests/recall-v1-epoch-call-fixes.unit.test.ts`: `6 passed`
- `tests/recall-reviewer.unit.test.ts`: `19 passed`
- `tests/interrupted-context.test.ts`: `2 passed`

### PostgreSQL Integration Suites (Isolated `yanlan_integration_test`)
- `tests/recall-v1-epoch-call-fixes.db.test.ts`: `8 passed`
  - 12-turn Call V1 provenance (`call_turn`, `call_event_prefix`, `call_tone_suffix`, `renderedReference`, `context_budget_notice`)
  - Pre-fix legacy wrapped history verification & rejection of unproven injection/tampering
  - Safe ancient history degradation (`partial_source_evidence=true`)
  - Same-Generation cutoff across Classic, Active V1 (`allowHistoricalReconstruction: false`), and Shadow format-2 reconstruction
  - Per-Epoch delivery ledger across edits, aborts, `social_event + social_person` bundling, 4-unit cap, and Epoch rotation
  - Claude native `compacted-unverified` boundary reset
  - Shadow concurrency serialization (`max 1`), deterministic `batches_failed` vs `batches_uncertain`, and migration `0047` idempotency + privilege verification
  - Calibrated vector distance (`0.35 < d <= 0.40`) & `rareBody` lexical route in `scorePagedCorpus`
- `tests/v03-memory.test.ts`: `14 passed`
- `tests/call-v1.db.test.ts`: `3 passed`
- `tests/recall-quality.db.test.ts`: `7 passed`
- `tests/context-assembler.db.test.ts`: `6 passed`
- `tests/cc-recall-dedup.db.test.ts`: `1 passed`
- `tests/wakeup-recall-dedup-cc.db.test.ts`: `1 passed`
- `tests/recall-human-first.db.test.ts` (`-t "^(?!migration inherits)"`): `23 passed | 1 skipped` (skipped `CREATE ROLE` probe because local test DB role lacks `rolcreaterole`)
- `tests/recall-reviewer.db.test.ts` (`-t "^(?!new table ACL)"`): `69 passed | 1 skipped` (skipped `CREATE ROLE` probe because local test DB role lacks `rolcreaterole`)
- `tests/memory-hybrid.db.test.ts` (`five actual api/claude`, `no relevant`, `long-chat`, `partial delivery`, `classic recall never uses`): all passed (`five actual claude` verified Claude `fork` Epoch ledger + compaction inheritance); note pre-existing `legacy active mode cannot change classic recall` & `legacy modes cannot be selected` on baseline reflect `mode='active'` re-enablement from commit `ee579e8`.

## Browser UI Verification (Playwright Chromium, Zero Paid Calls)

- `node tests/browser/recall-human-first.browser.mjs`: `24/24` PASS (`360px`, `390px`, `430px`, `1024px`)
- Focused bundled UI & settings breakdown check (`verify-bundled-ui.mjs`): PASS (`360px`, `390px`, `430px`, `0` horizontal overflow, `0` page errors)
  - Verified bundled `social_event + social_person` displays as 1 row (`关联人物：...`)
  - Verified click modal renders `.recall-detail-card` + `.recall-dependencies`
  - Verified `partial_source_evidence` note and `resources.js` counts (`初选`/`生效`/`关联人物`/`同周期去重`/`同轮隔离`)
