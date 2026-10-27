# Independent Claude P quota authorization renewal

This operator-only helper is separate from model execution. It runs the pinned
existing official CLI's interactive `/usage` command in a bounded PTY, with no
ordinary prompt, no tools/MCP servers and no inherited chat token/API key. Raw
terminal output is discarded. It is **not** an implementation of a private OAuth
refresh API and does not replace the application's credential reader.

Production verification on 2026-10-26 UTC: `auth status` reported logged in but did
not renew the expired file. Official interactive startup with `/usage` renewed the
independent file without user login. A subsequent read-only usage request returned
HTTP 200 with actual five-hour and seven-day windows. This is verified behavior of
the pinned CLI version, not a guarantee of future CLI compatibility. RikkaHub main
reads quota from the CLI's own `.credentials.json`; its quota reader has no refresh
implementation. Its shared-profile lifecycle differs from this independent profile.

Use a dedicated oneshot as the existing Yanlan Worker user and a 60-second timer.
It does not start a CLI unless the access token has at most five minutes left.
A private process lock, at most three startups per hour, three-minute backoff,
25-second CLI limit and whole-process-group termination bound failures. The CLI
hash is checked before startup. The independent profile's account UUID must match
`CC_QUOTA_EXPECTED_ACCOUNT_ID`; no identifier/token is printed. A different/missing
account, unsafe file permissions, missing refresh credential or renewal failure
never falls back to the chat credential. The ordinary worker quota reader continues
to enforce its own expiry/scope/pin checks before every uncached query.

A refresh credential may still expire or be revoked. Then the quota endpoint reports
reauthorization required; manual independent login is necessary. Renewal failure
must never block chat, launch a model request or silently overwrite chat identity.
If the official CLI changes, disable only this timer and the quota endpoint pending
revalidation. No global CLI upgrade, proxy reconfiguration or chat Session reset.

`python3 scripts/ops/quota-renew.test.py` uses only fictional profiles. It covers
renewal, missing credentials/scope, account pin before/after CLI, environment isolation,
symlinks/permissions, persisted finite backoff, no-token state and real PTY timeout
cleanup. The test suite makes no external requests or paid model calls.

Deploying units/profile configuration is a production operation and requires explicit
user approval. The current user approved this release's independent authorization
configuration and renewal. Unit/config contents and identity pins are retained only
in the private production operations receipt, not committed here.
