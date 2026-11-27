# 檐岚消息时间感知 V1、原生屏幕统计、UI 调整与本地金库锁机联合发布报告（2026-11-27）

## 1. 发布基线与版本标识

- **开发与部署基线**：`40c6f37`（`origin/codex/yanlan-android-preview-phase2`），对应 CC 线上原运行构建 `4e536d26e14bab80fbbe1471a7404a0f5db121ab`（Preview 9，`versionCode=9`）。
- **任务书分支合入**：`origin/docs/yanlan-message-time-v1-20261127`（`cc9c8b1`，含 `docs/tasks/yanlan-message-time-v1-20261127.md` 与 `docs/tasks/yanlan-native-usage-vault-joint-release-20261127.md`）。
- **功能实现 PR**：[PR #57](https://github.com/maocomet/yanlan/pull/57)（特性分支 `feat/joint-time-usage-vault-20261127`）合入 `codex/yanlan-android-preview-phase2`。
- **线上部署与 APK 构建提交（Release SHA）**：`503f15c365dd8cec42d42bbff5399e342528b179`。
- **CC Worker**：`fe28e6d682874964936badb8be12955f5fdd7c4e`（`src/cc-worker/` 无改动，保持原 Worker 构建运行）。

## 2. 数据库备份、迁移 `0048` 与线上发布

- **活跃任务检查**：CC 切换前核验 `generation`、`call_session_v1`、`cc_generation_run`、`rotation_task_v1`、`wakeup_run_v1`、`reading_task_v1`、`memory_check_run_v2` 在库活跃任务数为 `0`。
- **唯一备份与校验**：
  - 备份路径：CC 主机 `/var/backups/yanlan-joint-20261127/yanlan_v03_preview_test.pre-0048.dump`（`748M`）与 `/var/backups/yanlan-joint-20261127/SHA256SUMS`。
  - 切换前已完成 `pg_restore --list` 与 `sha256sum -c SHA256SUMS` 校验。
- **Schema 迁移 `0048_message_time_and_screen_usage.sql`**：
  - 新增列：`message.time_context_v1`、`wakeup_run_v1.time_context_v1`。
  - 新增表：`screen_usage_device_v1`、`screen_usage_daily_v1`。
  - 迁移记录：`drizzle.__drizzle_migrations` 新增第 49 条记录（`bb08c2ba0cfa26f7b2ac7040d85c3c12daca58f35cb8204807db6eda5c874766`）；已在本地 4 个隔离测试库验证 `0000~0048` 迁移（`tests/verify-migrations.unit.test.ts` 21/21 通过、`node --env-file=.env dist/scripts/verify-migrations.js` 通过，`TABLE_COUNT=88`），并在 CC 上核验运行角色 `yanlan-v03` 对两张新表的 `SELECT, INSERT, UPDATE, DELETE` 权限为 `true`。
- **CC 切换与线上核验**：
  - 通过 `/var/backups/yanlan-joint-20261127/switch-joint.sh` 切换后端 `/opt/yanlan-v03/current` 与前端 `/opt/yanlan-v03/frontend-current` 及 systemd drop-in override 至 `503f15c365dd8cec42d42bbff5399e342528b179`。
  - `http://127.0.0.1:4503/readyz` 返回 200（`db: ok`），`/healthz` 返回 `build == "503f15c365dd8cec42d42bbff5399e342528b179"`。
  - `https://miao.maomao.im/` 已服务 `?rev=503f15c365dd8cec42d42bbff5399e342528b179`，`/pwa/sw.js` 返回 200。
  - 未登录访问 `https://miao.maomao.im/api/v1/conversations`、`/api/v1/android-screen-usage/device`、`/api/v1/android-screen-usage/sync`、`/api/v1/android-screen-usage/revoke` 均返回 `401`。
  - `yanlan-v03-worker-preview.service` 随后端重启并自动重连恢复 `active`（cwd 仍指向 `fe28e6d682874964936badb8be12955f5fdd7c4e`）。
- **紧急回退命令**（CC 空闲时）：
  ```bash
  sudo bash /var/backups/yanlan-joint-20261127/switch-joint.sh rollback
  ```
  该命令会将后端、PWA 与 systemd override 回退至 `4e536d26e14bab80fbbe1471a7404a0f5db121ab`（`0048` 新增可空列与独立新表向后兼容旧版服务，回退期间保留新增聊天与记忆）。

## 3. 核心能力与验证结果

### 3.1 消息时间感知 V1
- `src/context/message-time.ts` 与 `src/context/message-time-store.ts`：统一使用 `Asia/Shanghai` 格式化 `[YYYY-MM-DD HH:mm]`、`[YYYY-MM-DD HH:mm · 间隔...]`、`[YYYY-MM-DD HH:mm · 用户已...未发言]`、`[YYYY-MM-DD HH:mm · 距上次发言... · 距助手回复...]`，并发下以 `WHERE time_context_v1 IS NULL` 原子首轮冻结。
- 兼容 OpenRouter / GLM / DeepSeek / OpenAI-Compatible / External (Claude P) 通道：仅在发送给模型的文本视图前置一次时间前缀，不修改 `message.content`、`content_snapshot`、`sourceContent`、`systemPrompt`、`ccConfigHash` 与 `cache_control`。
- 估算与轮换：`src/context/truncation.ts` 的 `estimateMessageTokens` 计入时间前缀（每条用户消息前缀约 +5 tokens）；同步更新 `tests/context-auto-rotation.db.test.ts` 第 191 行期望值 `5001 -> 5006`。
- 专项隔离测试：`tests/message-time-v1.db.test.ts` **3/3 通过**（覆盖 `Asia/Shanghai` 跨天跨年与缺失时间降级、连续消息/唤醒/通话/共读排除/前序删除、各通道及 Claude P new/resume/fork 线缆一致性与缓存锚点不变性）。

### 3.2 原生屏幕使用时长（Option B）与 `get_screen_usage`
- Android 端（`ScreenUsageCalculator.kt`、`ScreenUsageCollector.kt`、`ScreenUsageStore.kt`、`ScreenUsageSyncWorker.kt`、`ScreenUsageController.kt`、`NetworkPolicy.kt`）：
  - 基于系统 `UsageEvents`（`SCREEN_INTERACTIVE` / `SCREEN_NON_INTERACTIVE` / `KEYGUARD_HIDDEN` / 前台应用）按 `Asia/Shanghai` 自然日切分统计，区间不完整诚实标记 `partial` / `unavailable`。
  - 仅在总开关开启且 `AppOpsManager` 已授 `OPSTR_GET_USAGE_STATS` 时通过 `WorkManager`（30 分钟周期 + 切回前台 + 发消息触发）后台上报；授权凭据独立存于 `yanlan.usage.v1`，不读取聊天内容、不依赖解锁 `LocalVault`；关闭开关或登出立即停止并触发远端数据撤销清除。
- 后端与工具（`src/screen-usage/{service,routes,tool}.ts`）：
  - `get_screen_usage` 注册为内置本地工具，单助手独立授权（默认绿开关 OFF、黄工具箱开关默认 ON），执行前实时校验助手授权与设备统计开启状态。
- 专项隔离测试：`tests/screen-usage-v1.db.test.ts` **2/2 通过**。

### 3.3 UI 调整与代理透传
- `prototypes/diary-v1/app.js` 与 `ui/diary/live.js`：
  - APK 设置页在「消息通知」与「功能模型」之间增加「原生功能授权」（PWA 严格隐藏）；子页仅保留「读取屏幕使用时长」单行名称 + PencilSwitch，无多余状态标签与说明文字，系统未授权返回时开关保持关闭，离线关闭显示「联网后将清除云端统计」。
  - 助手 → 本地工具新增「设备工具」分组；移除 `ui/diary/live.js` 中中文工具别名映射表，所有内置本地工具及黄色工具箱开关统一显示真实注册 `tool.name`（如 `get_screen_usage`、`memory_search`、`apply_memory_todo`、`artifact_*`、`reading_*`），并在 `prototypes/diary-v1/style.css` 增加 `word-break:break-word` 防止小屏溢出。
  - `ui/diary/serve.mjs` 补齐 forwarding `authorization` 请求头，保证连接代理下 `/api/v1/android-screen-usage/{sync,revoke}` 的 Bearer 凭据透传与未认证 `401`。
- 浏览器测试：`tests/browser/joint-ui-20261127.browser.mjs` **12/12 通过**，并人工检查了 `/tmp/yanlan-joint-ui-evidence/` 下设置的布局与工具弹窗（360/390/430px 及 20px 放大字号无横向溢出）。

### 3.4 APK 锁机重构与 `YLV2` 信封加密迁移
- `VaultLockPolicy.kt` 与 `YanlanNativePlugin.kt`：
  - 基于单调时钟 `SystemClock.elapsedRealtime()` 实现「前台已解锁永不按时间自动锁机、进入后台累计满 5 分钟自动上锁」，并保留 `MainActivity.onPause` 立即开启 `FLAG_SECURE` 防后台截屏。
  - 修复 `unlocking` 并发标志避免系统解锁确认返回瞬间的后台锁竞争误锁定。
- `VaultKeyBackend.kt`、`CipherEnvelope.kt`、`VaultMigration.kt`、`LocalVault.kt`、`local-migrations/003.sql`（+ `NativeNetwork.kt`、`PrivateMediaClient.kt`、`NativeFiles.kt`、`apps/android-client/test/migrations.test.mjs`）：
  - 引入 AndroidKeyStore 包装密钥 `yanlan.local.wrap.v2`（要求系统认证）对随机 256-bit DEK 进行信封包裹；解锁解包 DEK 驻留内存，日常高频读写加解密使用 RAM 中 DEK + `YLV2` 格式。
  - 实现可断点续迁、原子写入、失败回退并保留 `yanlan.local.v1` 直至校验完成的 SQLite 记录与文件迁移；旧版 `v1` 读取与懒升级兼容；所有媒体/下载/HTTP 缓存路径改用 `vault.getCached()` 避免缓存读失效。

### 3.5 构建、后端、浏览器与 Android CI 汇总
- **代码静态检查与构建**：`npm run typecheck`、`npm run lint`、`npm run build`、`npm run build:scripts` 均通过（`503f15c`）。
- **Android 离线资源与脚本测试**：`apps/android-client` `npm run assets`（243 项本地资源）与 `npm test`（10/10 JS + 6/6 Python）均通过（`503f15c`）。
- **新增与修改专项测试**：
  - `tests/message-time-v1.db.test.ts`：3/3 通过
  - `tests/screen-usage-v1.db.test.ts`：2/2 通过
  - `tests/verify-migrations.unit.test.ts`：21/21 通过，4 库迁移脚本校验通过
  - `tests/context-auto-rotation.db.test.ts`：34/34 通过（含 `+5 tokens` 更新后验证）
  - `tests/browser/joint-ui-20261127.browser.mjs`：12/12 通过
- **Playwright 回归**：`ui/diary/cache.test.mjs` 通过，`tests/browser/call-v1.browser.mjs` 26/26 通过，`tests/browser/call-v11.browser.mjs` 7/7 通过，`tests/browser/pwa-viewport-composer-pet.browser.mjs` 33/33 通过。
- **Vitest 回归情况说明**：23 个目标专项文件共 20 个文件全部通过（196 项中 191 项通过，含通话/唤醒/MCP/轮换/预算/上下文历史等）；另有 3 个历史测试文件存在与基线一致的既有陈旧断言（`tests/toolbox.db.test.ts` 1 项期待旧「语音识别尚未接线」、`tests/context-continuity.db.test.ts` 2 项期待旧工具快照/向量召回基线、`ui/diary/browser.test.mjs` 第 997 行期待通话 V1 改版前的空输入框「发送消息」标签而非现猫爪「更多功能」，见 `reports/call-v12-release-20261126/report.md` 基线记录）。
- **Android CI（Gradle + Lint + Android 35 模拟器）**：
  - 特性分支 [Run 45959591391](https://github.com/maocomet/yanlan/actions/runs/45959591391)（commit `7a2f3e7`）及发布主干合并提交 [Run 45962572122](https://github.com/maocomet/yanlan/actions/runs/45962572122)（commit `503f15c`）均通过：
    - 33 项 JVM 单元测试（`ScreenUsageCalculatorTest`、`VaultLockPolicyTest`、`VaultEnvelopeMigrationTest`、`CipherEnvelopeTest` 等）全部通过；
    - Android Lint 与 Debug APK 构建通过；
    - 模拟器 `CallLifecycleTest` 通过；
    - 模拟器 `VaultKeystoreLifecycleTest`（真实 `AndroidKeyStore` 执行 `yanlan.local.v1` -> `YLV2` 迁移、断点续迁与 **310 秒前台真实耗时 Keystore 过期耐力对照实验**，直接 `v1` 密钥超时抛出 `UserNotAuthenticatedException` 而 `v2` DEK 持续可用）通过（`OK (1 test)`）；
    - **Preview 9 → Preview 10 固定签名覆盖升级**在 Android 35 模拟器上通过，验证升级前后 `im.maomao.yanlan.preview` UID、`versionCode=10`、应用私有目录测试文件及麦克风权限完整保留。

## 4. Android Preview 10 发布包信息

- **工作流 Run**：[Android fixed-signature private preview #45961915280](https://github.com/maocomet/yanlan/actions/runs/45961915280)
- **应用包名 / 版本**：`im.maomao.yanlan.preview` · `0.4.0-preview.10`（`versionCode=10`，`channel=fixed-preview`，`firebase_client_configured=true`）
- **APK 大小**：`89,508,514` 字节
- **APK SHA-256**：`9ea24e12401adbbd47c4119126166c1a274e5385431999320d97abc091c28e06`
- **签名证书 SHA-256**：`0a6ffd7163653d92ec3546f2761ae105e992f6944bbdadd761b6b59342387852`（与 Preview 9 完全一致）
- **私有 Draft Release**：`android-preview-10-503f15c365dd8cec42d42bbff5399e342528b179` · [Release 页面](https://github.com/maocomet/yanlan/releases/tag/untagged-84355e996c6cb7336c20)
- **APK 直接下载链接**：https://github.com/maocomet/yanlan/releases/download/untagged-84355e996c6cb7336c20/app-preview-release.apk

## 5. 模拟器覆盖边界与真机手测建议

由于本环境未连接真机且无生产私密用户数据迁移环境，以下项目经单元/模拟测试与模拟器覆盖后，仍建议安装 Preview 10 在真机重点抽测一次：
1. **覆盖安装已有 Preview 9 的真实用户数据迁移**：安装后系统锁屏认证解锁，确认原有离线聊天、草稿、附件、待发送队列正常保留且不再被 5 分钟 Keystore 过期打断（连续前台使用超过 5 分钟正常读写；切后台超过 5 分钟再返回触发重新解锁）。
2. **厂商系统使用情况访问授权弹窗与后台采集**：在「设置 → 原生功能授权」开启「读取屏幕使用时长」，跳转系统设置授权返回后开关自动同步 ON；真实锁屏/解锁数次并用已授权「设备工具 → `get_screen_usage`」的助手对话，核对「今天看了几分钟手机」「最常用哪些 app」回答口径与系统设置一致；关闭开关后再次询问确认立即拒绝提供统计。
3. **离线关闭开关后重连同步**：断网关闭「读取屏幕使用时长」，确认提示「联网后将清除云端统计」且联网后云端数据清理干净。
