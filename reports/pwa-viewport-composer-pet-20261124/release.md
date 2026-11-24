# Yanlan PWA Viewport Fix & Composer Pet Frontend Release (2026-11-24)

- **Deployed Frontend Commit SHA**: `e8ee65376509326e5f0c4faf2d3644c9a2f683ef`
- **Previous Frontend Release SHA (Rollback Target)**: `e44193ba5c12d092896f827b03296e670168706c`
- **GitHub Branch / PR**: `feat/pwa-viewport-composer-pet-20261124` -> `release/yanlan-20261124-ui-memory` ([PR #48](https://github.com/maocomet/yanlan/pull/48))
- **Specification Baseline**: [PR #47](https://github.com/maocomet/yanlan/pull/47) (`docs/tasks/yanlan-pwa-viewport-composer-pet-20261124.md`)
- **Pet Binary Asset Source**: `37ff94eeaec049d9d7446a378ac646de169ed1f5` (`pets/codex-clawd-demo`)
- **Deployment Scope**: Frontend PWA UI review service (`yanlan-paper-ui-review.service`) only. No backend, worker, database migration, or Android APK changes.

## Root Cause & Changes Summary

1. **Android PWA Soft-Keyboard Viewport Fix**:
   - Added `interactive-widget=resizes-content` to `prototypes/diary-v1/index.html`.
   - Added `ui/diary/viewport.js` (`window.YanlanViewport`) to synchronize `--app-vh`, `--app-vtop`, `--app-kb-inset`, and `data-keyboard-open`, maintain per-orientation baseline heights, handle focus-retained IME dismiss recovery with bounded settle timers (`120ms` / `320ms`), guard pinch zoom, and lock unintended chat document scroll back to `y = 0`.
   - Scoped fixed chat viewport sizing in `ui/diary/live.css`, `ui/diary/voice-input.css`, and `ui/diary/stickers.css` using `html[data-page="chat"]` and `--app-vh` / `--app-vtop`.
   - Separated persisted `sparkAnchor` from viewport-clamped `sparkPosition` in `prototypes/diary-v1/app.js` so transient keyboard compression never overwrites saved Spark coordinates in `localStorage`.
   - Added zero-width/disconnected guard in `setupCarousel` `sync()` in `prototypes/diary-v1/app.js`.

2. **Composer Small Pet (`Codex` & `Clawd`)**:
   - Selectively imported verified GIFs and `clawd.svg` from `37ff94eeaec049d9d7446a378ac646de169ed1f5` into `ui/diary/pets/`, plus generated static transparent RGBA idle PNG `ui/diary/pets/codex/idle-static.png` (`192x208`, `7709` bytes) from frame 0 of `idle.gif`.
   - Implemented `ui/diary/composer-pet.js` and `ui/diary/composer-pet.css` seating the pet flush on the composer upper-left rounded border (`<form>`), with static idle, `3–6s` idle wait, `25%` stay-idle / `75%` non-repeating action transitions, bounded single-cycle / exact-multiple durations, instant poke interruption keeping textarea focus (`pointerdown` `preventDefault`), `visibilitychange` / `prefers-reduced-motion` handling, immutable `?rev=` asset URLs, and independence from Spark and SSE streaming updates.

3. **Appearance (`外观`) Settings**:
   - Added the 3rd row `小宠物` with a single equal-width hand-drawn rounded segmented control `[ Codex | Clawd ]` below `字体大小` in `prototypes/diary-v1/app.js` and `ui/diary/live.js`, defaulting to `codex` and persisting via `/api/v1/me/preferences` CAS merge (`composerPetChanged`).

## Verification Results

All checks below ran cleanly (exit `0`) after the final code edit prior to committing `e8ee65376509326e5f0c4faf2d3644c9a2f683ef`:

- Scoped ESLint (`viewport.js`, `composer-pet.js`, `live.js`, `serve.mjs`, `app.js`, `viewport-and-pet.test.mjs`, `pwa-viewport-composer-pet.browser.mjs`): **passed**
- `npm run typecheck`: **passed**
- `npm run build:scripts`: **passed**
- `node --test tests/viewport-and-pet.test.mjs ui/diary/cache.test.mjs ui/diary/preferences.test.mjs`: **7/7 passed**
- `node --env-file=../yanlan/.env tests/browser/pwa-viewport-composer-pet.browser.mjs`: **29/29 passed**
- `node --env-file=../yanlan/.env tests/browser/chat-sticker-voice-ui-fixes.browser.mjs`: **23/23 passed**
- `node ui/diary/browser.test.mjs --send-confirmation`: **18/18 passed**

> **Verification Scope Note**: Real physical Android phone / installed Android PWA hardware testing was not performed on `yanlandev` (no Android hardware or emulator attached). Soft-keyboard open/close recovery (`resizes-content` and `resizes-visual` + `offsetTop`) and mobile widths (`360px`, `390px`, `430px`, `1024px`, landscape `844x390`) were verified in Playwright Chromium.

## Production Deployment & Live Checks (CC)

- **Archive**: `yanlan-frontend-e8ee65376509326e5f0c4faf2d3644c9a2f683ef.tar.gz` (`package.json`, `prototypes`, `ui`), SHA-256 `2cff671b38858ac9965eabd7942ec5307c204af5fdc2bfac4ac05e7a54c405d1`
- **Target Directory**: `/opt/yanlan-v03/frontend-releases/e8ee65376509326e5f0c4faf2d3644c9a2f683ef` (linked at `/opt/yanlan-v03/frontend-current`)
- **Systemd Drop-in**: `/etc/systemd/system/yanlan-paper-ui-review.service.d/~~~~~~~~~~~~~~~~~yanlan-1124-pwa-viewport-pet.conf`
- **Service State After Restart**:
  - `yanlan-paper-ui-review.service`: `ActiveState=active`, `MainPID=642899`, `WorkingDirectory=/opt/yanlan-v03/frontend-releases/e8ee65376509326e5f0c4faf2d3644c9a2f683ef`
  - `yanlan-v03-preview.service`: unchanged (`MainPID=638372` before & after; `http://127.0.0.1:4503/healthz` -> `{"status":"ok","version":"0.3.0","build":"e44193ba5c12d092896f827b03296e670168706c","uptime_s":3333}`)
  - `yanlan-v03-worker-preview.service`: unchanged (`MainPID=638444` before & after)
- **Live HTTPS Endpoint Checks (`https://yanlan.maomao.im/`)**:
  - `GET /`: `200`, `cache-control: no-store, no-transform`, contains `interactive-widget=resizes-content`, `viewport.js?rev=e8ee65376509326e5f0c4faf2d3644c9a2f683ef`, `composer-pet.js?rev=e8ee65376509326e5f0c4faf2d3644c9a2f683ef`, `composer-pet.css?rev=e8ee65376509326e5f0c4faf2d3644c9a2f683ef`
  - `GET /pwa/sw.js`: `200`, `cache-control: no-store, no-transform`, contains `yanlan-diagnostics-fallback-e8ee65376509326e5f0c4faf2d3644c9a2f683ef`
  - Versioned public assets (`viewport.js`, `composer-pet.js`, `composer-pet.css`, `pets/codex/idle-static.png`, `pets/codex/waving.gif`, `pets/clawd/clawd.svg`, `pets/clawd/Clawd-Dancing.gif` with `?rev=e8ee65376509326e5f0c4faf2d3644c9a2f683ef`): `200`, expected MIME types, `cache-control: public, max-age=31536000, immutable`, SHA-256 byte-identical to local repository
  - `GET /api/v1/agents`: `401`, `cache-control: no-store, no-transform`

## Instant Rollback Procedure

```bash
sudo rm -f '/etc/systemd/system/yanlan-paper-ui-review.service.d/~~~~~~~~~~~~~~~~~yanlan-1124-pwa-viewport-pet.conf'
sudo ln -sfn /opt/yanlan-v03/frontend-releases/e44193ba5c12d092896f827b03296e670168706c /opt/yanlan-v03/frontend-current
sudo systemctl daemon-reload
sudo systemctl restart yanlan-paper-ui-review.service
```
