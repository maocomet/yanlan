# Independent Yanlan development environment

This host is for development and isolated testing. Production remains on CC.

## Baseline

Initial source: `antigravity/stickers-v1-html-artifact-js-v11` at `aa1fe18a9e4bcf474a5594de1341db7697e5c6f3`, which includes the currently deployed application build `ea80267af6606e59f0abcf540270b263e73db5e5` and its release report. The default `dev` branch is not the starting point. Recheck branch inheritance and current production on future tasks.

The setup fixes one clean-install issue: the glob override requested minimatch 11.0.1 while the lock already contained 11.0.4. The override now matches the existing locked patch version. No application code, package-lock entries, production services, or production database are changed by this correction.

## Local tools and databases

- Node.js 22 LTS and npm; Git, GitHub CLI, Python/build utilities, ffprobe.
- PostgreSQL 16 and pgvector 0.8.2, matching the project integration-test extension version.
- `yanlan_dev` and `yanlan_integration_test` are local-only, independent databases, with a non-superuser development owner. The test role can create isolated test databases.
- Local credentials are generated from scratch, kept in mode-600 files, and excluded from Git.
- Codex CLI, Google Antigravity CLI (`agy`), and Cloudflare Wrangler are user-local. Their accounts are not automatically authenticated.
- Playwright Chromium and browser libraries are installed. Android SDK/signing and live model credentials are intentionally not replicated.

## Routine use

```bash
cd ~/workspaces/yanlan
npm ci
npm run build
npm run build:scripts
npm run lint

yanlan-dev start
yanlan-dev status
yanlan-dev stop
# Applies migrations only when DATABASE_URL names this local development database:
yanlan-dev migrate

# Starts the coding tool in the repository:
yanlan-codex
yanlan-agy
```

The development backend listens on `127.0.0.1:4400`; frontend on `127.0.0.1:4518`; PostgreSQL on loopback. No public preview route, production tunnel, DNS, firewall or proxy configuration is created. Use an SSH local forward to view the frontend.

Start/stop helpers affect only the `yanlan-dev-api` and `yanlan-dev-ui` tmux sessions. They are convenience development processes, not a production deployment system or boot service.

To run scoped database tests, use the generated local environment, for example:

```bash
node --env-file=.env node_modules/vitest/vitest.mjs run tests/smoke.test.ts tests/memory-migrations.db.test.ts
```

Tests must never use production data, secrets or a production database URL. Missing required test infrastructure is not a passing result. Full application/provider/Android acceptance is separate from environment smoke verification.

## Independent authorization

- Repository Git access uses a new Yanlan-only SSH deploy key, with write access for feature branches. No personal GitHub token is copied. Do not force-push or overwrite default/release branches.
- GitHub API/PR operations: run `gh auth login --hostname github.com --git-protocol ssh --web` yourself, without copying the one-time code or token into chat.
- Codex: run `codex login --device-auth` and complete the official account flow. No paid model calls are part of setup verification.
- Antigravity: run `agy` in your SSH session and complete its remote sign-in. Do not enable paid ADC or API-key billing by default.
- Cloudflare: create a separately scoped development token as needed, then run `yanlan-auth-cloudflare` and enter it in the hidden terminal prompt. The helper verifies token status and saves it privately; it changes no Cloudflare resources. Use `yanlan-wrangler` for explicitly authorized work. No production account-wide token is copied or preloaded.

## Autonomy and production boundary

At the user's explicit request, this dedicated development account uses Codex `approval_policy=never` with `danger-full-access`, and Antigravity `toolPermission=always-proceed`. Routine coding, tests and commands therefore need fewer approvals. These settings do not grant blanket task authorization for production changes.

The machine has a dedicated `ssh cc` deployment identity. Its public key is restricted to this host's current external source IP, has forwarding/PTY disabled, and uses a pinned CC host key. The private key never leaves this host. A changed source IP requires updating that one authorized-key entry, not weakening host verification.

Follow repository AGENTS.md and development/release guidance. Use only task-authorized production operations; preserve live generations, data, Claude versions, login state, Sessions, proxies, Xray, GOST and Tunnel. Build and test here; transfer only the reviewed artifacts needed for an authorized release. Do not copy a development `.env` to production or pull production credentials into this checkout. Small fixes do not require repeated full backups.

## Rollback of setup

Stop the two named development tmux sessions before removing this checkout. Retain any new user-created data and branches first. Remove only the dedicated GitHub repository deploy key and the dedicated `yanlandev-to-cc-deploy-20261121` CC authorized-key entry to revoke this host; do not remove other keys or change SSH/network configuration. Production application rollback is a separate, task-scoped procedure.
