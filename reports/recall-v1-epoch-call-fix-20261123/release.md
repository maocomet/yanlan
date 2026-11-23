# Recall V1 Epoch & Call Provenance Fixes — Production Release Report

- **Deployed Commit SHA**: `098c59dcb8ba38ebc33f3821f2da91c4e7ff50be`
- **Previous Production SHA**: `d2a6ed78b9c2270a606b20ba0d0a1fa20c586bd3`
- **GitHub PR**: `https://github.com/maocomet/yanlan/pull/45` (`fix/recall-v1-epoch-call-20261123` -> `feat/yanlan-call-v1-p1-p3-20261122`)

## Pre-Deploy Drain & Backup (`ssh cc`)

- Live DB drain check on `yanlan_v03_preview_test`: `active_generations=0`, `active_calls=0`, `active_wakeups=0`, `active_readings=0`, `active_rotations=0`, `active_reviewer=0`.
- Compressed pre-migration backup created and verified via `pg_restore --list` (`691` TOC entries):
  `/var/backups/yanlan-v03/recall-v1-epoch-call-20261123/yanlan_v03_preview_test-pre-098c59d.dump` (`613M`).

## Migration & Artifact Rollout

- Backend staged to `/opt/yanlan-v03/releases/098c59dcb8ba38ebc33f3821f2da91c4e7ff50be` (`package-lock.json` SHA256 `b3037ea9c7adf881880767bbf0a0158ae9ee42b72eb0c981fbe8e287a9d48a18` byte-identical; `node_modules` linked cleanly).
- Frontend staged to `/opt/yanlan-v03/frontend-releases/098c59dcb8ba38ebc33f3821f2da91c4e7ff50be`.
- `dist/scripts/migrate.js` executed cleanly against `yanlan_v03_preview_test`:
  - `migrations:48` (`0000`–`0047`)
  - `table_exists:true` (`public.memory_recall_epoch_delivery_v1`)
  - `acl:true,true,true,true` (`yanlan-v03` granted `SELECT,INSERT,UPDATE,DELETE`)
- Systemd drop-ins installed:
  - `/etc/systemd/system/yanlan-v03-preview.service.d/~~~~~~~~~~~~yanlan-recall-v1-epoch-call-20261123.conf`
  - `/etc/systemd/system/yanlan-paper-ui-review.service.d/~~~~~~~~~~~~yanlan-recall-v1-epoch-call-20261123.conf`
- Symlinks `/opt/yanlan-v03/current` and `/opt/yanlan-v03/frontend-current` switched; services restarted cleanly (`d2a6ed7` retained on disk for instant rollback).

## Post-Deploy Verification (`ssh cc`)

- `yanlan-v03-preview.service`: `active (running)` (`MainPID=544609`, listening `127.0.0.1:4503`, startup recovery `0`, MCP servers `3`, toolsSeen `158`).
- `http://127.0.0.1:4503/healthz`: `200 OK` (`{"status":"ok","version":"0.3.0","build":"098c59dcb8ba38ebc33f3821f2da91c4e7ff50be"}`).
- `http://127.0.0.1:4503/readyz`: `200 OK` (`database_url`, `auth_token`, `secret_master_key`, `db` all `ok`).
- `http://127.0.0.1:4503/api/v1/conversations` (unauthenticated): `401`.
- `yanlan-paper-ui-review.service`: `active (running)` (`MainPID=544600`, listening `127.0.0.1:4526`, HTTP `/` -> `200`).
- HTTP vs Disk vs Local SHA256 Byte Parity (`127.0.0.1:4526`):
  - `recall-panels.js`: `5f02393f858a8a6d034b347b18104462682be3830d57469e8c315db57e946659`
  - `resources.js`: `e1b2fa37b83f06d3381b4635e4075c76a011f164f134de0a6c6fd01d85d0683e`
  - `live.css`: `16539ddd940fce1333714d5071e7d051c35a87036badab6216ad3b4b54a35f11`
- `yanlan-v03-worker-preview.service`: `active (running)` on untouched `fe28e6d682874964936badb8be12955f5fdd7c4e/dist/cc-worker/main.js`.

## Remaining Notes

- Unrelated untracked local workspace files (`.agents/skills/better-layout/`, `.agents/skills/frontend-design/`, `skills-lock.json`) were left untouched outside git commits.
- Android APK, Xray/GOST/Cloudflare Tunnel, Claude CLI login/Sessions, and worker service were not touched.
