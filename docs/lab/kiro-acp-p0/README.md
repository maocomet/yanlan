# Kiro CLI ACP V3 Isolated P0 Harness

Standalone zero-dependency Node.js experiment harness for Kiro CLI ACP V3 verification.
Does not import Yanlan source code, connect to Yanlan PostgreSQL, or modify any login/config outside `--kiro-base`.

## Modes

1. **Mock V3 suite (zero external dependencies, no credentials):**
   ```bash
   node docs/lab/kiro-acp-p0/harness.mjs --mode mock-v3
   ```
   Verifies ACP V3 initialization, Sonnet 4.5 / Opus 4.5 config selection, invalid model rejection (no fallback), session isolation, `session/load` replay filtering (`_meta.kiro.replay=true`), tool permission fail-closed / `allow_once`, `session/cancel`, `refusal`/`max_tokens`, null Credits preservation, and mid-turn crash reconciliation.

2. **Real offline handshake & resource benchmark (requires isolated official `kiro-cli` binary, no login):**
   ```bash
   node docs/lab/kiro-acp-p0/harness.mjs --mode real-offline --kiro-base /path/to/isolated-kiro-p0
   ```
   Measures spawn/init latency, captures real `initialize` capabilities and `authMethods`, verifies V3 launch flag constraints, records unauthenticated `session/new` error response, measures 1-way & 2-way RSS/PSS/cgroup memory and isolated state disk growth, and verifies clean exit.

3. **Real live Sonnet 4.5 verification (gated — requires confirmed licensing + prior account-holder device login):**
   ```bash
   node docs/lab/kiro-acp-p0/harness.mjs --mode real-live --kiro-base /path/to/isolated-kiro-p0 --confirm-authorized-account
   ```
