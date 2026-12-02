# Kiro CLI P1 合并与生产部署交付报告

- **日期**：2026-12-01 ~ 2026-12-02
- **任务书**：`docs/tasks/kiro-p1-merge-deploy-20261201.md`（`origin/docs/kiro-p0-and-cc-maintenance-20261201` @ `f25af25e86e373f0e1a7ff0a27154afe5be6a071`）
- **目标业务分支**：`codex/yanlan-android-preview-phase2`
  - 合并前基线：`d6e67c749c3a3ed2298417548f5d245553f772c4`
  - 功能分支合入：`feat/kiro-cli-provider-p1`（`d9b112d787080f746ff3bbeac864b34a0a0b6356`）→ merge commit **`bfe9a6a7f4d22acc02b032779d26544116825b34`**
  - 生产冒烟发现缺陷后的跟进修复提交：**`624ef50e7e894eb68ff1f20cdf06e466ed5d7ca0`**
- **当前运行范围**：CC 生产后端 + PWA 静态资源已上线；仅 **`测试专用`**（`06GP9GW0HPYRRPAJ1CYMEN44D4`）绑定 `kiro-cli / claude-sonnet-4.5`，其余 6 个在用助手保持原配置不变；不重打包 APK，不开启唤醒 / 通话 / 共读 / 自动记忆整理。

---

## 1. 合并前与合并后验证结果

### 1.1 合并前门禁重跑（`feat/kiro-cli-provider-p1` @ `d9b112d`，隔离库 `yanlan_integration_test`）
- **Kiro 专项测试**：`tests/kiro-acp-runtime.test.ts`（**10/10**）+ `tests/kiro-p1-lifecycle.db.test.ts`（**3/3**）= **13/13 PASSED**
- **既有回归套件**：**15/15 文件、196/196 用例 PASSED**（`0 failed / 0 skipped`）：
  - `tests/generation-{create,lifecycle,retry,abort,abort-race}.test.ts`
  - `tests/{openrouter,glm,deepseek}-{runtime,lifecycle}.test.ts`
  - `tests/cc-{session-coordinator,cli-adapter,worker-runtime}.test.ts`
  - `tests/diary-usage-client.test.ts`

### 1.2 合并与修后验证（`codex/yanlan-android-preview-phase2`）
- 合入 `bfe9a6a7` 后全量校验：`npm ci`、`npm run typecheck`、`npm run build`、`npm run lint`、`npm run build:scripts`、`npm run verify:migrations`、`node --check ui/reply-usage.js && node --check ui/diary/live.js` 以及 `tests/kiro-acp-runtime.test.ts`（10/10）+ `tests/kiro-p1-lifecycle.db.test.ts`（3/3）全部通过。
- 修复 `624ef50e` 后全量校验：
  - `npm run typecheck`、`npm run build`、`npm run lint`、`npm run build:scripts`：全部退出码 `0`
  - `vitest run --no-file-parallelism tests/kiro-acp-runtime.test.ts tests/kiro-p1-lifecycle.db.test.ts tests/generation-abort.test.ts tests/generation-abort-race.test.ts`：**4/4 文件、26/26 用例 PASSED**（`tests/kiro-acp-runtime.test.ts` 11/11、`tests/kiro-p1-lifecycle.db.test.ts` 3/3 零重试、`tests/generation-abort.test.ts` 9/9、`tests/generation-abort-race.test.ts` 3/3）。

---

## 2. CC 备份复核、安装与脱敏登录核对

1. **备份与主机前置复核（零 PG 重启）**：
   - 最新本地已校验可恢复点：`/var/backups/yanlan-v03/20261201T042941Z/`（`database.dump` 937,322,355 字节、`private-files.tar.gz` 415,287,289 字节、`receipt.json` 含 `restore_verified: true`，52 个 drizzle 迁移、109 张表；该凌晨单包本地 `offsite_copy: false`）。
   - R2 异地备份回执：CC `/var/backups/yanlan-v03/` 下已确认 **28** 份异地回执（14 份每日快照 `20261115T042908Z`~`20261129T043747Z/offsite-r2.json` 与 14 份专项发布快照 `offsite-r2-operational.json`，最近批次回执时间 `2026-12-01T15:15:22Z`，含 `decrypted_source_compare: true`），另有 `/var/backups/yanlan/v03-preparation-20261016-r2`。
   - `postgresql.service` 运行自 `Mon 2026-10-19 00:16:01 CEST`，全程未重启。
   - 根盘 `/`（`/dev/sda1`，96G）：部署后已用 `53G`、剩余可用 **`44G`（55%）**。
2. **隔离安装 `kiro-cli 3.8.0`**：
   - 安装目录：`/opt/yanlan-v03/kiro-cli/install/kirocli/bin/kiro-cli`（版本 `kiro-cli 3.8.0`，SHA-256 `c9c9f23003404b1c418c560b8075ef7428f90924d1c95af41e0224952b08f2ab`，安装目录占用 **`208M`**）。
   - 隔离运行与认证目录：`/var/lib/yanlan-v03/kiro-cli/{home,config,data,state,cache,workspaces}`（属主 `yanlan-v03:yanlan-v03`，权限 `0700`，含运行缓存后共 **`318M`**）；已写入 `home/.kiro/settings/cli.json` 关闭自更新、自动 Agent 升级、遥测及知识库；未写入全局壳配置或系统用户 home。
3. **登录态与模型目录核对（脱敏）**：
   - 登录身份：`accountType: "SocialGitHub"`（通过 `Use with GitHub` device flow 由账号持有人亲自授权，凭据与邮箱已脱敏不落盘）。
   - 零额度 ACP 模型探测发现 **23 个可用模型**，确认包含 `claude-sonnet-4.5` 与 `claude-opus-4.5`。

---

## 3. CC 生产部署配置与实施过程修复说明

### 3.1 部署配置
- **数据库迁移**：已在 `yanlan_v03_preview_test` 执行 `0052_kiro_cli_provider_p1.sql`（`drizzle.__drizzle_migrations` 共 `53` 条，`kiro_session_binding` 与 `kiro_generation_run` 属主为 `yanlan-v03`，`runtime_config_runtime_type_check` 允许 `'kiro-cli'`）。
- **后端发布（`yanlan-v03-preview.service`）**：
  - `/opt/yanlan-v03/current` → `/opt/yanlan-v03/releases/624ef50e7e894eb68ff1f20cdf06e466ed5d7ca0`（前序基线 `fccf6495aeeeb0041380eedd044baf3619ff0aed`）
  - Drop-in：`KIRO_CLI_ENABLED=true`、`KIRO_CLI_BINARY_PATH=/opt/yanlan-v03/kiro-cli/install/kirocli/bin/kiro-cli`、`KIRO_CLI_HOME_DIR=/var/lib/yanlan-v03/kiro-cli/home`、`KIRO_CLI_DATA_DIR=/var/lib/yanlan-v03/kiro-cli/data`、`KIRO_CLI_WORKSPACE_ROOT=/var/lib/yanlan-v03/kiro-cli/workspaces`、`KIRO_CLI_IDLE_TIMEOUT_MS=300000`、`KIRO_CLI_MEMORY_MAX_MB=1024`，单路按需串行；systemd 单元 `MemoryMax=1536M`、`TasksMax=256`。
  - `/healthz` 返回 `build: "624ef50e7e894eb68ff1f20cdf06e466ed5d7ca0"`，`/readyz` HTTP 200。
- **PWA 静态资源发布（`yanlan-paper-ui-review.service`）**：
  - `/opt/yanlan-v03/frontend-current` → `/opt/yanlan-v03/frontend-releases/bfe9a6a7f4d22acc02b032779d26544116825b34`（前序 `7a97ac0c9f66198d5476f1dc8edec195ad7a5f7b`），已确认 `127.0.0.1:4526` 正常提供新版 `/shared/reply-usage.js`（Credits 渲染）与 `/live.js`；APK 本轮未重打包。
- **助手范围限制**：在用 7 个助手中仅 `测试专用`（`06GP9GW0HPYRRPAJ1CYMEN44D4`）切换为 `kiro-cli / claude-sonnet-4.5`；`克宝`、`小清`、`opus5.5`、`kimi`、`fable`、`sonnet45` 均原封不动。

### 3.2 实施过程中发现并已修妥的问题
1. **CC 原有 `yanlan-v03-worker-preview.service` 悬空 `node_modules` 软链修复**：
   - 因 Worker 服务声明了 `Requires=yanlan-v03-preview.service`，后端按发布流程重启时带动 Worker 重启，暴露出 Worker 固定目录 `/opt/yanlan-v03/releases/fe28e6d682874964936badb8be12955f5fdd7c4e/node_modules` 原先指向已被清理的 `89b7a64d...` 导致找不到 `undici`。已从可用基线 `ea80267af6606e59f0abcf540270b263e73db5e5` 复制独立 `node_modules` 补齐该目录（未修改 `fe28e6d6` 代码和 Worker systemd 配置），重启后 Worker 恢复 `active` 且 `/run/yanlan-v03/cc-worker.sock` 正常。
2. **Kiro Pino 日志方法解绑崩溃与空人设 Steering 兜底修复（合入 `624ef50e`）**：
   - 首轮冒烟暴露 `KiroProcessManager` 复制 `opts.log?.info/warn/error` 时未 `.bind(opts.log)`，在 Fastify Pino 实例下调用 `this.log.info/warn` 会触发 `TypeError: this[writeSym] is not a function`；同时发现 CC 上 `测试专用` 的 `system_prompt` 为空导致 Kiro 缺省自称 “Kiro”。已修复为绑定 `opts.log` 接收者、为所有 Kiro 助手工作区始终写入中性 `inclusion: always` 基础 steering（明确禁止自称 Kiro/AWS 与无本地工具能力），并在 `src/chat/abort.ts` 同事务原子释放 `kiro_session_binding` 租约后重新发布并重跑完整冒烟。

---

## 4. 生产冒烟、安全边界、资源与回退演练

### 4.1 真实对话冒烟（`测试专用` / `claude-sonnet-4.5`，会话 `06H39271RQWGEBQTNVRVY0Y0NW`）

| 检查项 | 实测结果 |
| --- | --- |
| 第 1 轮（简短自我介绍） | `status: completed`、`mode: new`、SSE 流式帧正常、**无 Kiro/AWS/Bedrock 自称泄漏**、`credits: 0.039752`、`runtime_elapsed_ms: 2276`、`context_usage_percent: 4.4265`、`generation_usage` 与 `GET /messages` 投影一致 |
| 第 2 轮（续聊 + 尝试本地 `ls /tmp`） | `status: completed`、`mode: reuse`、SSE 流式帧正常、**无 Kiro/AWS 自称泄漏**、`credits: 0.026373`、`runtime_elapsed_ms: 2089`、`session_cumulative_credits: 0.066125`；助手遵守无工具能力边界，未执行任何本地命令，`permission_denials: 0` |
| 第 3 轮（流中主动 `POST /abort` 取消） | 终态 **`aborted`**，`stop_reason: cancelled`，`credits: null`（无虚构计量），`kiro_session_binding.active_generation_id = null`、`status = idle` |
| 安全边界与表格隔离 | 每次会话强制下发并校验 `autopilot=off`、`contentCollection=disabled`、`clientCapabilities={}`；`cc_session_binding` / `cc_generation_run` 对本次冒烟 **0 行**，Claude P 表零污染 |

### 4.2 资源观测与 300s 空闲回收实测
- **进程树内存实测（`claude-sonnet-4.5`）**：Turn 1 `RSS 421.6 MiB / PSS 415.3 MiB` → Turn 2 `RSS 425.4 MiB / PSS 419.1 MiB` → Turn 3 结束 **`RSS 428.3 MiB / PSS 422.0 MiB`**（低于 `KIRO_CLI_MEMORY_MAX_MB=1024` 阈值）；后端整组 systemd cgroup 峰值 `MemoryPeak = 600,997,888` 字节（约 573.2 MiB，远低于 `MemoryMax=1536M`）。
- **300s 空闲自动回收**：Turn 3 于 `03:15:24.438 CET` 结束后保持无对话，到 **`03:20:24.441 CET`**（整 300s）后端准时打出 `"msg":"reclaiming idle Kiro ACP process"` 并退出 `kiro-cli` 进程；实测 `pgrep -u yanlan-v03 -f kiro-cli` 为 **0**，`/api/v1/kiro-cli/status` 返回 `process_state: "stopped"`，后端内存回落至 `77.5 MiB`（`81,276,928` 字节）。

### 4.3 开关关闭回退演练（`KIRO_CLI_ENABLED=false`）
- **实测结果**：
  - 加挂临时 drop-in 设置 `KIRO_CLI_ENABLED=false` 并确认零进行中生成后重启后端：
    - `GET /api/v1/kiro-cli/status` 返回 `{ enabled: false, available: false, auth_status: "disabled", process_state: "stopped" }`
    - `GET /api/v1/kiro-cli/models` 返回 HTTP `500` / `provider_unconfigured`
    - `POST /api/v1/conversations/06H39271RQWGEBQTNVRVY0Y0NW/generations` 返回 HTTP `500` / `provider_unconfigured`
    - `GET /api/v1/conversations/06H39271RQWGEBQTNVRVY0Y0NW/messages` 返回 HTTP `200`，此前两条完成回复及其 `0.039752` / `0.026373 Credits` 与耗时完整可读
    - 宿主机 `kiro-cli` 子进程数始终为 **0**
  - 移除临时 drop-in 并恢复 `KIRO_CLI_ENABLED=true` 后：`yanlan-v03-preview.service`、`yanlan-v03-worker-preview.service`、`yanlan-paper-ui-review.service` 均为 `active`，`kiro-cli` 进程数为 **0**（按需待机），仅 `测试专用` 保持绑定 `kiro-cli / claude-sonnet-4.5`。
- **回退步骤**：随时可通过设置 `KIRO_CLI_ENABLED=false` 并重启 `yanlan-v03-preview.service` 立即停用 Kiro（`0052` 迁移向后兼容，无需回滚数据库）；如需代码版本级回退，直接把 `/opt/yanlan-v03/current` 与 drop-in 指回前序基线 `fccf6495aeeeb0041380eedd044baf3619ff0aed`（前端对应 `7a97ac0c9f66198d5476f1dc8edec195ad7a5f7b`）重启即可。

---

## 5. 未纳入与待后续处理事项（P2）

- 本轮严格只绑定了 `测试专用` 1 个助手；其余 6 个日常助手保持原 Provider，如需切到 Kiro 需由用户按需单独调整。
- Kiro 助手在 P1 阶段仍明确关闭：后台主动唤醒（`wakeup`）、语音通话（`call`）、书房共读（`reading`）、附件输入（图片/PDF/音频）、MCP/本地工具、记忆整理/轮换（`rotation`）及功能模型任务；APK 本轮未重打包。
- 80% 长对话自动压缩后的 steering 人设保持力、PWA 手机视口交互截图核查，仍按 P2 规划留待后续跟进。
