# Yanlan Stickers V1 + HTML Artifact V1.1 JS Sandbox + Compact Header Release Report

- **Date**: 2026-11-19
- **Task Spec**: `docs/tasks/yanlan-stickers-v1-html-artifact-js-v11-20261119.md` (PR #40)
- **Implementation Branch**: `antigravity/stickers-v1-html-artifact-js-v11`
- **Implementation PR**: https://github.com/maocomet/yanlan/pull/41 (base: `antigravity/html-artifact-v1-composer-polish`)
- **Status**: 代码完成 · 自动测试通过 · CI 绿灯 · 正式 PWA 已上线 · 待手机端实机验收

## 1. Deployed & Tracked SHAs

| Component / Artifact | SHA | Notes |
|---|---|---|
| **Product Build SHA (Deployed Backend & Frontend)** | `ea80267af6606e59f0abcf540270b263e73db5e5` | Exact SHA verified by GitHub Actions CI Run `#44549319941` and deployed to both backend and frontend services |
| **Previous Backend SHA (Rollback Target)** | `77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05` | Immutable release preserved on disk |
| **Previous Frontend SHA (Rollback Target)** | `82f21dfdcfad79f688e42905797f3f0e57aea18d` | Immutable release preserved on disk |
| **Claude P Worker SHA** | `fe28e6d682874964936badb8be12955f5fdd7c4e` | Code untouched; unit cascade-restarted due to `Requires=` dependency on backend service, returned `active` cleanly |
| **Release Report Commit SHA** | Separate `[skip ci]` docs commit on PR #41 | Distinct from product build SHA |

## 2. Delivered Scope

1. **表情包 V1（Stickers V1）**
   - Hand-drawn sticker button positioned to the left of `.voice-mic` and 4-column bottom drawer (`.sticker-drawer`) with dashed `+` cell 0 multi-file upload (`JPG/JPEG, PNG, GIF, SVG, WebP`).
   - Default empty name (`""` / `点击命名`), centered inline naming/renaming and deletion (preserving historical message snapshots).
   - Click-to-insert `（）名称（）` / `（）表情（）` with `sticker_bindings` ID tracking (invalidated if token is edited).
   - Shared user & AI `（）名称（）` parser and ordered multi-segment rendering (user text in bubbles + bubble-free stickers; AI text & stickers bubble-free; unmatched tokens preserved verbatim).
   - 4-stage matching with negation/antonym guard, duplicate-name random selection persisted on first resolution in `message_sticker_v1`, and dedicated optional **表情包 Embedding 模型** in `设置 → 功能模型` (`sticker_function_model_v1`), isolated from `memory_function_model_v2` and `memory_recall_embedding_v3`.
   - Additive migration `drizzle/0045_stickers_v1.sql` applied idempotently (total migrations: 46).
2. **HTML Artifact V1.1（严格隔离的可交互 JavaScript 预览）**
   - Dedicated `GET /html-artifact-sandbox` opaque-origin document with HTTP CSP `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'` and runtime guard preamble (`window.open`, `navigator.sendBeacon`, timer cap, blocked href/form guards).
   - Parent PWA strict `script-src 'self'` CSP remains completely unchanged.
   - Live interactive DOM/JS state preserved when toggling `预览 | 代码`.
3. **HTML 作品卡片紧凑表头**
   - Single-row `39px` `.html-artifact-head` across `360/390/430/1024px` and `390×480` keyboard viewport.
   - `12px` truncated title with `13px` icon and `24px` visual pill buttons keeping real `>= 44×44 CSS px` non-overlapping touch targets.

## 3. Verification Evidence

- **Static & Build**: `npm run typecheck`, `npm run build`, and `eslint` on changed TS surfaces: **PASS** (0 errors, 0 warnings).
- **Unit & Policy**: `node --test tests/html-artifact.unit.test.mjs apps/android-client/test/policy.test.mjs`: **8/8 PASS**.
- **Stickers Unit & Isolated PG16 DB/API**: `vitest run --retry=0 tests/stickers-v1.unit.test.ts tests/stickers-v1.db.test.ts`: **19/19 PASS**.
- **Migration & Recovery Rehearsal** (`reports/yanlan-stickers-html-js-20261119/recovery.json`): **PASS** (idempotent migrate x2, `0045` rollback/reapply, `pg_dump`/`pg_restore` 100/100 table hash parity, memory tables untouched).
- **Real Chromium Acceptance** (`reports/yanlan-stickers-html-js-20261119/browser/evidence.json`): **21/21 PASS** (0 page errors, 0 external requests, malicious JS escape blocked with `SecurityError`, responsive checks across `360/390/430/1024px` and `390×480`).
- **GitHub Actions CI**: Run [#44549319941](https://github.com/maocomet/yanlan/actions/runs/44549319941) on `ea80267af6606e59f0abcf540270b263e73db5e5`: **SUCCESS** (3m18s, all jobs green including regressions, recovery rehearsal, and real Chromium acceptance).
- **Paid External Calls**: `0` (all tests used synthetic fixtures and local mock providers; real paid LLM/embedding providers were not invoked).

## 4. Production Deployment & Post-Flight Verification

- **Pre-migration Safety**: Verified `0` active generations (`queued`/`running`/`streaming`) before migration and switch; took targeted pre-migration PostgreSQL custom-format dump (`533M`, `sha256: af6d49ada3456171b165ba8da908d03d1d96e0bfc05c5baf47fc92ae07bf0da7`, `pg_restore -l` TOC verified, private files untouched).
- **Database Migration**: Applied `drizzle/0045_stickers_v1.sql` (`46` total migrations), assigned ownership of `sticker_asset_v1`, `message_sticker_v1`, and `sticker_function_model_v1` to the application role, verified `memory_function_model_v2` untouched.
- **Live Post-Flight Checks** (`reports/yanlan-stickers-html-js-20261119/production-deployment.json`):
  - Backend `/healthz` (`build: ea80267af6606e59f0abcf540270b263e73db5e5`) & `/readyz`: **200 OK**
  - `https://miao.maomao.im/`: **200 OK**, parent CSP retains strict `script-src 'self'`
  - `https://miao.maomao.im/html-artifact-sandbox`: **200 OK**, isolated sandbox CSP verified
  - `/stickers.js`, `/stickers.css`, `/html-artifact.js`, `/html-artifact.css`: **200 OK**
  - Unauthenticated `GET /api/v1/stickers` & `GET /api/v1/function-models/stickers`: **401 Unauthorized**
- **Unrelated Services**: PostgreSQL, Xray, GOST, Cloudflare Tunnel, Ears, and other host services were not restarted or reconfigured.

## 5. Rollback Plan

- **Code Rollback (Instant, Data-Preserving)**: Remove the new `~~~~~~~~yanlan-stickers-html-js-v11.conf` systemd drop-ins for backend and frontend, run `systemctl daemon-reload`, and restart backend + frontend to restore `77e4b6c67ef47fcc80af2b5649f68b4e81e8fc05` / `82f21dfdcfad79f688e42905797f3f0e57aea18d`.
- **Data Safety**: `0045_stickers_v1.sql` is purely additive; rolling back code does not require dropping tables or restoring the database over new post-release chats.

## 6. Phone PWA Acceptance Checklist

1. 打开 `https://miao.maomao.im`（如遇 PWA 缓存可下拉刷新一次），进入任意聊天页。
2. 点击语音按钮左侧的手绘表情按钮，确认四列手绘风表情抽屉弹出；点击左上角虚线 `+` 上传 2~3 张图，测试默认「点击命名」、原位改名、点击插入 `（）名称（）` 发送（验证用户文字气泡 + 无气泡独立表情分段），以及删除表情后历史消息表情仍正常显示。
3. 进入 `设置 → 功能模型`，确认新增「表情包 Embedding 模型」（可选配置，不影响现有记忆 Embedding 模型）。
4. 查看或让助手生成一段含内联 `<script>` 的 HTML 作品，确认：卡片表头为紧凑单行（标题截断、按钮不换行且好点），预览内按钮/输入框/计时器真实可交互，切到 `代码` 再切回 `预览` 状态不丢失。
