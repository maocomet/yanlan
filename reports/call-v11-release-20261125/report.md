# Yanlan 语音通话 V1.1 发布与验收报告（2026-11-25）

## 1. 交付与版本信息

- **代码实现 PR**：[#53](https://github.com/maocomet/yanlan/pull/53)（已合入 `codex/yanlan-android-preview-phase2`）
- **需求任务书**：PR #52（`docs/tasks/yanlan-call-v11-pwa-apk-low-latency-20261125.md`）
- **运行时 / PWA / Preview 8 APK 构建提交 SHA**：`6a290ed181b2caade54c1f71d53f1eb3aeee64b2`
- **线上海外预览环境（CC）**：
  - **后端服务 (`yanlan-v03-preview.service`)**：`/opt/yanlan-v03/current` -> `6a290ed181b2caade54c1f71d53f1eb3aeee64b2`
    - 回滚版本：`e44193ba5c12d092896f827b03296e670168706c`
    - `/healthz`：`{"status":"ok","version":"0.3.0","build":"6a290ed181b2caade54c1f71d53f1eb3aeee64b2"}`
    - Claude P Worker (`yanlan-v03-worker-preview.service`)：保持 `active`，未改动且未中断
  - **官方 PWA (`https://miao.maomao.im/` / `yanlan-paper-ui-review.service`)**：`/opt/yanlan-v03/frontend-current` -> `6a290ed181b2caade54c1f71d53f1eb3aeee64b2`
    - 回滚版本：`20a007f883380a30a71cac21687995998a399bff`
    - 已线上校验 `call.js?rev=6a290ed181b2caade54c1f71d53f1eb3aeee64b2` 与 `live.js?rev=6a290ed181b2caade54c1f71d53f1eb3aeee64b2` SHA-256 与代码仓完全一致
    - 未授权访问 `/api/v1/calls/.../events` 与 `/segments/.../stream` 返回 HTTP `401`
- **固定签名 Preview 8 APK（仅内测私有 Draft Release）**：
  - **Draft Release**：`android-preview-8-6a290ed181b2caade54c1f71d53f1eb3aeee64b2`（[Release 页面](https://github.com/maocomet/yanlan/releases/tag/untagged-3c4c8d237ac5971a1779)）
  - **APK 下载链接**：[app-preview-release.apk](https://github.com/maocomet/yanlan/releases/download/untagged-3c4c8d237ac5971a1779/app-preview-release.apk)
  - **包名**：`im.maomao.yanlan.preview`
  - **版本**：`0.4.0-preview.8`（`versionCode=8`，由 `versionCode=7` 单调递增）
  - **APK SHA-256**：`cc1772235e33562390c84d7f35a2f56c6ff2cb238f6e3a6e33327d31faae1850`
  - **签名证书 SHA-256**：`0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`
  - **Firebase Push**：`firebase_client_configured=true`

## 2. GitHub Actions CI 与覆盖升级验证

| 检查项 | Workflow Run | 结论 |
| --- | --- | --- |
| PR 候选基线（Gradle 单测 / Debug APK / Lint / Android 35 熄屏通话模拟器测试） | [Run 45632566228](https://github.com/maocomet/yanlan/actions/runs/45632566228) | `success` |
| Preview 8 固定签名 APK 构建与私有 Draft Release | [Run 45634931423](https://github.com/maocomet/yanlan/actions/runs/45634931423) | `success` |
| Preview 7 → Preview 8 模拟器覆盖升级与熄屏通话复检 | [Run 45636230402](https://github.com/maocomet/yanlan/actions/runs/45636230402) | `success`（`Signed Preview upgrade preserved UID, app-scoped fixture file, and microphone grant.`） |

## 3. 核心改动摘要（P0–P3）

- **P0 轻声收音与 VAD Endpointing**：
  - Android `CallCapture.kt` 集成 Silero VAD（`com.github.gkonovalov.android-vad:silero:2.0.10`）与 `AdaptiveRmsVoiceDetector` 回退，启用 `AutomaticGainControl` / AEC / NS 诊断信息、512 采样帧滑动缓冲、短回答 PCM 补齐（`>= 15360` 字节）及 `onCancel` 回调防止界面卡死；在 `apps/android-client/THIRD_PARTY_NOTICES.md` 补充 MIT 许可声明。
  - PWA `ui/diary/call.js` 细化阶段状态文案（`正在讲话…`、`正在转写…`、`正在等待首声…`、`正在说话…`），自适应底噪门限与 `580ms` 尾音保持，并上报 `vad_tail_ms`。
- **P1 流式 TTS 首声播报与兼容性**：
  - 后端 `src/tts/provider.ts`（`Mp3FrameAccumulator`、`synthesizeStream`）、`src/call/parser.ts`（剥离 `【...】` 舞台提示标签，收敛首段切分阈值）与 `src/call/{service,routes}.ts`（`LiveSegmentStream`、`GET /api/v1/calls/:callId/turns/:turnId/segments/:segmentId/stream`）支持在 TTS 上游仍推送音频帧时即向双端吐出首块 MP3，同时完整保留 `/audio` 接口以兼容 Preview 7 APK。
  - PWA 支持 MSE / HTTP 流式播放，精确在 `playing` 事件上报 `first_play_ms` / `client_first_audio_byte_ms` / `client_decode_ms`。
  - Android `StreamingAudioPlayer.kt`（`Mp3FrameReader` + `MediaCodec` + `AudioTrack`）实现首帧到达即播，异常时优雅回退至 `MediaPlayer`，打断时上报精确 `playedDurationMs()`。
- **P2 SSE 增量事件与原生状态推送**：
  - 后端新增鉴权与可断点续传的 `GET /api/v1/calls/:callId/events`（支持 `Last-Event-ID` 增量回放与快照恢复），修复 `src/server/app.ts` 中 `@fastify/multipart` 的 `limits.parts`（`2 -> 12`）以支持带 `vad_ms`/`vad_tail_ms`/`interrupt` 多字段的音频上传。
  - Android `CallTransport.kt` / `CallService.kt` / `YanlanNativePlugin.kt` 通过 SSE 接收事件（异常回退轮询）并向 WebView 推送 `callState` 事件；PWA `ui/diary/live.js` 在通话激活期间跳过后台 `loadChat(cid)` 轮询重载。
- **P3 准备阶段优化与单调阶段耗时**：
  - `validatePcmWavBuffer` 内存快速校验 16k/48k PCM WAV（跳过 `ffprobe` 子进程），30 秒 `(file, mtimeMs)` 语音令牌缓存，通话轮次跳过表情包数据库查询，复用 `modelMetadata`，并端到端记录 `audio_validate_ms`、`stt_ms`、`prev_gen_wait_ms`、`turn_db_ms`、`context_ms`、`context_assemble_ms`、`memory_recall_ms`、`active_recall_ms`、`first_token_ms`、`first_segment_ms`、`first_tts_req_ms`、`first_tts_chunk_ms`、`first_tts_ms`、`client_first_audio_byte_ms`、`client_decode_ms`、`first_play_ms`，保留原有 Claude P `ccConfigHash` 与 Session 连续性。

## 4. 自动化测试与隔离延迟基准对比

### 自动化测试结果（均在独立隔离测试库 / 无头浏览器运行）
- `npm run typecheck && npm run lint && npm run build`：通过
- Vitest 12 个套件（`--no-file-parallelism`）：`12/12` 文件、`109/109` 用例通过（含 `call-v11-streaming.db.test.ts`、`tts-stream.unit.test.ts`、`call-v1.db.test.ts`、`recall-v1-epoch-call-fixes.db.test.ts`、`cc-recall-dedup.db.test.ts`、`attachment-route.test.ts` 等）
- Playwright 浏览器端到端：`call-v1.browser.mjs`（`26/26`）、`call-v11.browser.mjs`（`7/7`）、`pwa-viewport-composer-pet.browser.mjs`（`33/33`）全部通过
- Android 资源与脚本单测（`cd apps/android-client && npm run assets && npm test`）：`243` 个本地资源打包校验、10 项 JS 测试与 6 项 Python 测试通过

### 隔离 Mock 端到端延迟对比（5 次采样，相同 Mock 条件）
> 测试条件：Mock Ears（120ms）、Mock 流式 LLM（200ms TTFT + 25ms/chunk）、Mock 分块 MP3 TTS（首块 150ms、后续 4 块间隔 120ms，整段 630ms）。

| 指标 | V1 基线（ffprobe + 整段下载 + 450ms 轮询） | V1.1 优化（内存 WAV 校验 + 流式 `/stream` + SSE `/events`） | 变化 |
| --- | --- | --- | --- |
| 首帧到达客户端耗时 P50 | `1606 ms` | `677 ms` | **-57.8%** |
| 首帧到达客户端耗时 P90 | `1647 ms` | `691 ms` | **-58.0%** |
| 单轮平均 HTTP 请求次数 | `5` 次 | `2` 次 | **-60%** |

> 说明：上述基准与 E2E 测试基于本地隔离测试库与 Mock ASR/LLM/TTS 提供商；真实手机麦克风声学、移动网络抖动与真实 ElevenLabs/Fish/Ears 延时需真机验收后最终确认。

## 5. 待真机验收项目

1. 真实安卓手机轻声短回答（“嗯”“好”“晚安”）收音触发准确率、回声抑制表现与熄屏/切后台保活稳定性；
2. 真实 ElevenLabs / Fish Audio 上游下的首声感知延迟及真机打断重说体验；
3. PWA 在移动端 Safari / Chrome 下的渐进流式播放与状态切换一致性。
