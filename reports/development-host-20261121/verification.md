# Development host verification — 2026-11-21

## Implemented

An independent development checkout was created from `aa1fe18`, including actual production build `ea80267`; no default-branch replacement or production deployment occurred. The initial environment branch is `work/yanlandev-baseline-20261121`.

Installed and version checked: Node 22.23.5, npm 10.9.9, PostgreSQL 16.15, pgvector 0.8.2, Codex CLI 0.171.0, Google Antigravity CLI 1.5.14, Wrangler 4.166.0, GitHub CLI, Python/build utilities, ffprobe, Playwright Chromium and required browser libraries.

Development services bind loopback only. Their `.env`, auth/bootstrap secrets and database credentials were generated anew. Two development/test databases have 46 migrations; repeat migration runs succeed. No production data, model/API credentials, Claude login state, Firebase keys, Android keystore or Cloudflare account token was transferred.

Git clone/fetch and a new feature-branch push were verified using a dedicated Yanlan-only GitHub deploy key. This does not authenticate GitHub CLI API/PR operations. A separate source-restricted SSH key and pinned host key establish `ssh cc` for task-authorized deployment, without exporting any existing private key.

The user's requested autonomous CLI settings are enabled; see `docs/development-host.md` for permissions and production boundaries. This is broad development-host command access, not a technical guarantee that an agent cannot reach production.

## Verification

- `npm ci`: passed after aligning the glob minimatch override with the already locked 11.0.4 patch. No lock file re-resolution or application change.
- `npm run build`: passed.
- `npm run build:scripts`: passed, including baseline provenance and release-layout checks. Required historical tags were fetched rather than bypassing checks.
- `npm run lint`: passed.
- `tests/smoke.test.ts` and `tests/memory-migrations.db.test.ts`: 3 tests passed using the local isolated test database and fictional records.
- Development and test migrations: 46, pgvector 0.8.2, local-only database endpoints. Development migration repeat succeeded.
- Development backend health and readiness: HTTP 200. Frontend: HTTP 200.
- Real headless Chromium, viewport 390×844: homepage HTTP 200, no page JavaScript errors. Screenshot and machine output are retained privately on the development host.
- Cloudflare hidden-input setup helper: Python syntax verification passed. No real token was supplied or API resource changed.
- Dependency scan: 1 low, 13 moderate, 0 high, 0 critical (14 total). This is not zero risk; dependency remediation is outside host setup.
- CC backend, frontend and Yanlan Worker remained active with the same PIDs throughout setup. No production restart, migration, model request, APK build, proxy/DNS/firewall change or real-data test.

## Pending user authorization and limits

Codex ChatGPT login, Antigravity account login, and GitHub CLI API login require the account owner's independent sign-in. Cloudflare requires a separately scoped token entered directly on the host. No credential is to be pasted into chat.

No real Provider chat, paid generation, Claude subscription login, Ears call, FCM delivery, Android build/signing, or full business regression suite was run. Android SDK and the isolated PDF renderer are not installed as part of core host preparation. Existing GitHub build workflows and signing identities were preserved.

See `docs/development-host.md` for commands and setup-revocation guidance. Keep the production environment intact; moving the development workspace is not permission to delete the old workspace or backups.
