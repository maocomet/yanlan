# Yanlan Chat User Newline Fix, `<表情：名称>` Syntax & Voice UI Release Report

- **Date**: 2026-11-21
- **Branch**: `fix/chat-message-sticker-voice-ui-20261121` (based on `work/yanlandev-baseline-20261121` / `aa1fe18`)
- **Status**: 代码完成 · 自动测试通过 · 实机 Chromium 验收通过 · 正式 PWA 与后端已上线 · 待手机端实机验收

## 1. Deployed & Tracked SHAs

| Component / Artifact | SHA | Notes |
|---|---|---|
| **Product Build SHA (Deployed Backend & Frontend)** | `457d2e741b9bbe67b88f3e3781edd8ed0c803198` | Built and verified locally on yanlandev; deployed to `yanlan-v03-preview.service` & `yanlan-paper-ui-review.service` |
| **Previous Backend SHA (Rollback Target)** | `ea80267af6606e59f0abcf540270b263e73db5e5` | Immutable release preserved at `/opt/yanlan-v03/releases/ea80267af6606e59f0abcf540270b263e73db5e5` |
| **Previous Frontend SHA (Rollback Target)** | `ea80267af6606e59f0abcf540270b263e73db5e5` | Immutable release preserved at `/opt/yanlan-v03/frontend-releases/ea80267af6606e59f0abcf540270b263e73db5e5` |
| **Claude P Worker SHA** | `fe28e6d682874964936badb8be12955f5fdd7c4e` | Code, Claude Code proxy egress, OAuth/login state, and Sessions untouched; cascade-restarted cleanly via `Requires=yanlan-v03-preview.service` |
| **Release Report Commit SHA** | Separate `[skip ci]` docs commit | Distinct from product build SHA |

## 2. Delivered Scope

1. **用户消息换行与发送中/正式渲染一致性修复**
   - 统一用户消息正文及含表情分段气泡均以纯文本 `textContent` + `white-space: pre-wrap` 渲染，修复 `prototypes/diary-v1/app.js` 原先对用户含表情消息错误调用 `markdown-it`（`renderChatText`）输出 `<p>123</p>\n` / `<p>123<br>\n456</p>\n` 导致“单次换行显示为两次换行、末尾多一行空白”的根因。
   - 表单提交与草稿追踪统一将 `\r\n`/`\r` 规范化为 `\n`。
   - `ui/diary/stickers.js` `buildOptimisticSegments` 与后端 `src/stickers/parser.ts` `buildMessageStickerSegments` 对齐边界换行剥离（在独立表情行紧邻边界最多剥离 1 个 `\n`，保留正文内部换行与显式空行），并在乐观消息转为正式消息时同步更新 `.user-message-meta` 与正文节点，保证发送中与发送完成后及刷新后布局完全一致。
   - `ui/diary/last-turn.js` 打开最后一条消息编辑器时清理 `.has-sticker-segments` 与签名缓存。

2. **表情包语法更新为 `<表情：具体表情>`**
   - 后端 `src/stickers/parser.ts` / `src/stickers/service.ts` 与前端 `ui/diary/stickers.js` 将表情包插入、提示词（`STICKER_PROMPT`）和解析语法切换为 `<表情：具体表情>`（如 `<表情：开心>`，解析器兼容半角冒号 `<表情:开心>`，支持 `\<表情：...>` 转义并忽略代码块、行内代码、HTML 标签/属性与 LaTeX 公式）。
   - `StickerService.views()` 保留对旧 `（）...（）` 历史消息在 `message_sticker_v1` 已落库记录的读取兼容，不破坏既有聊天记录显示；新发送消息不再解析旧 `（）...（）` 语法。

3. **语音气泡对齐、转文字/语气字号与外观字体适配**
   - 去除 `.user-voice` 顶部 `4px` padding 与 `.user-voice .voice-row` `8px` margin，并让 `.voice-transcript-button` 不拉偏气泡垂直位置（同时保留 `>=44px` 触控热区），使用户语音气泡顶部与用户头像框严格平齐（`topDelta = 0px`）。
   - 用户语音转文字 `.user-voice-transcript` 改为 `font-size: var(--chat-font, 16px)` 与外观字体大小严格一致；语气分析 `small` 使用 `var(--thought-font, 12.48px)`（`0.78×` 随外观字号缩放且更轻更小）。
   - 助手与用户语音气泡（胶囊高度、宽度、内边距、圆角、播放图标、波形柱、时长文字）改为基于 `--chat-font` 的 `em` 响应式缩放，在 `12px / 16px / 22px` 及 `360 / 390 / 430 / 1024px` 视口下自然缩放且无水平溢出。

## 3. Verification Evidence

- **Static & Build**: `npm run typecheck`, `npm run build`, `eslint` on changed TS files, `node --check` on changed JS files: **PASS** (0 errors, 0 warnings).
- **Stickers Unit & Isolated PG16 DB/API**: `vitest run --retry=0 tests/stickers-v1.unit.test.ts tests/stickers-v1.db.test.ts`: **21/21 PASS** (including new `<表情：名称>` syntax, newline boundary handling, and legacy persisted `message_sticker_v1` preservation).
- **Real Chromium Acceptance**:
  - `tests/browser/chat-sticker-voice-ui-fixes.browser.mjs`: **19/19 PASS** (user voice bubble `topDelta = 0px` at 12/16/22px; transcript font = 12/16/22px; tone font = 9.36/12.48/17.16px; both user & assistant capsules scale smoothly; `<表情：开心>` insertion; optimistic vs formal vs reload layout pixel-identical for `"123"` and `"123\n456\n<表情：开心>\n789"`; 0 overflow across 360/390/430/1024px; 0 page errors).
  - `tests/browser/stickers-html-js.browser.mjs`: **21/21 PASS**.
  - `tests/browser/voice-input.browser.mjs`: **49/49 PASS**.
  - `tests/browser/tts.browser.mjs`: all 22 voice & attachment assertions passed (stopped at an unrelated pre-existing `[data-rotation-loading]` locator check on partner local-tools page).
- **Paid External Calls**: `0` (synthetic fixtures and local mock providers only; no live model API called).

## 4. Production Deployment & Post-Flight Verification

- **Risk Level**: Low (no DB schema migration; 46 existing migrations untouched; per `docs/development-and-release.md` Section 5, no redundant full DB backup/restore rehearsal performed).
- **Pre-switch Safety**: Verified `0` active generations (`queued`/`running`/`streaming`) in `yanlan_v03_preview_test` immediately before switch; disk free `31G` (`69%` used).
- **Live Post-Flight Checks**:
  - `yanlan-v03-preview.service`: `active`, PID `398336`, `/healthz` `build: 457d2e741b9bbe67b88f3e3781edd8ed0c803198`, `/readyz` `200 OK` (`db: ok`).
  - `yanlan-paper-ui-review.service`: `active`, PID `398324`, `http://127.0.0.1:4526/healthz` `200 OK`.
  - `yanlan-v03-worker-preview.service`: `active`, PID `398384`, untouched SHA `fe28e6d682874964936badb8be12955f5fdd7c4e`.
  - `https://miao.maomao.im/`: `HTTP/2 200`, strict CSP `script-src 'self'`, `rev=457d2e741b9bbe67b88f3e3781edd8ed0c803198`.
  - Verified live `/stickers.js` (`<表情：`), `/voice-input.css` (`var(--chat-font,16px)`), `/voice.css` (`2.875em`), `/app.js` (`normalizeLineEndings`), and unauthenticated `GET /api/v1/stickers` -> `401`.
  - Unrelated services (`postgresql`, proxy egress, Claude Code login/Sessions) untouched.

## 5. Rollback Plan

Remove `/etc/systemd/system/yanlan-v03-preview.service.d/~~~~~~~~~yanlan-chat-sticker-voice-20261121.conf` and `/etc/systemd/system/yanlan-paper-ui-review.service.d/~~~~~~~~~yanlan-chat-sticker-voice-20261121.conf`, run `sudo systemctl daemon-reload`, and restart `yanlan-v03-preview.service yanlan-paper-ui-review.service` to restore immutable `ea80267af6606e59f0abcf540270b263e73db5e5` without touching database data.

## 6. Phone PWA Acceptance Checklist

1. 打开 `https://miao.maomao.im`（若命中旧缓存下拉刷新一次），进入任意聊天页。
2. 分别发送纯文本 `123`、带换行的 `123\n456`、以及表情混合消息 `123\n456\n<表情：开心>\n789`，观察发送中预览、发送完成后与刷新页面后的排版完全一致，无双倍换行和末尾多余空行。
3. 打开表情抽屉点击任意已命名/未命名表情，确认插入格式为 `<表情：具体名称>` / `<表情：表情>`，并核对历史旧表情消息仍正常显示。
4. 发送一条用户语音（或查看已有语音），确认语音气泡顶部与右侧头像框平齐；点击转文字按钮，确认转写正文与外观设置字号一致且语气分析字体更小；到「外观」调整字体大小后返回聊天页，确认用户语音气泡与助手语音气泡均随字号自然缩放。
