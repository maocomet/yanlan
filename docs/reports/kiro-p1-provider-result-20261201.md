# Kiro CLI P1 接入实施与联调验证报告

- **日期**：2026-12-01
- **任务书**：`docs/tasks/kiro-p1-provider-20261201.md`
- **基线分支 / SHA**：`origin/codex/yanlan-android-preview-phase2`（`d6e67c749c3a3ed2298417548f5d245553f772c4`，未从旧 `dev` 开发）
- **交付分支**：`feat/kiro-cli-provider-p1`
- **联调环境**：仅 `yanlandev` + 本地隔离 PostgreSQL（未触碰 CC 生产机、未合并业务分支、未发布 PWA/APK）

---

## 1. 实现摘要与安全硬边界

本次 P1 在独立功能分支实现受管 `kiro-cli` ACP V3 提供商首版纯文本试运行，**与 Claude P（`cc_session_binding` / `cc_generation_run` / `src/cc-worker`）物理及表结构完全隔离**：

1. **默认关闭开关（Fail-Closed）**
   - `KIRO_CLI_ENABLED` 缺省为 `false`（关闭）。
   - 关闭时：不启动任何 `kiro-cli` 子进程；`GET /api/v1/kiro-cli/status` 返回 `{ enabled: false, process_state: 'stopped' }`；`GET /api/v1/kiro-cli/models`、`POST /api/v1/kiro-cli/models:refresh`、`PUT /api/v1/agents/:id/runtime`（`kiro-cli`）及已有绑定触发的新生成均显式返回 `provider_unconfigured`，不回落其他 Provider。
2. **受管连接与模型白名单**
   - `runtime_type = 'kiro-cli'` 独立于 HTTP API-key `provider_connection` 加密分支与 URL `/models` 探测，不接收 `provider_connection_id` / `external_runtime_config_id`。
   - 模型目录实时从 ACP V3 `configOptions[id="model"].options` 读取（支持 `session/new` 后异步推送 `config_option_update`）；保存 runtime 与发起回合前均按白名单校验，并识别服务侧 `-32000 / InvalidModelError` 显式报错，**绝不静默切换/fallback 到其他模型**。
3. **ACP V3 权限与安全门禁（每次新建/加载强制执行）**
   - `initialize` 固定声明空能力 `clientCapabilities: {}`。
   - 服务端发起 `session/request_permission` 一律返回 `{ outcome: { outcome: 'cancelled' } }`；任何 `fs/*`、`terminal/*` 方法返回 JSON-RPC `-32601`。
   - 每次 `session/new` 与 `session/load` 后、发送 `session/prompt` 前，强制调用 `session/set_config_option` 设定 `autopilot = "off"` 与 `contentCollection = "disabled"`，并校验回执 `currentValue`，不符直接 fail-closed 中止。
4. **系统角色注入与稳态续聊边界**
   - 每个助手按受控隔离 `cwd` 写入 `.kiro/steering/yanlan-persona.md`（YAML frontmatter `inclusion: always`），不依赖 ACP V3 未暴露的 `systemPrompt` / 自定义 Agent JSON。
   - 隔离表 `kiro_session_binding` 与 `kiro_generation_run` 仅记录会话映射与审计。仅当 `config_hash`（含助手/模型/人设/历史编辑版本戳）、`context_epoch_id`、`last_message_id` 一致时走 `load`/`reuse` 增量 delta 续聊；发生消息编辑（兼容 PR #69）、重试、epoch 切换或人设/模型变更时重建 `new` 会话并按预算注入冻结 `<conversation_history>`。
5. **精确 Credits 计量与 Replay 过滤**
   - 消费 `params.update._meta.kiro`：`turn_completion.promptTurnSummaries[].usage`（unit=`credit`/`credits`）与 `elapsedTime`。
   - **过滤 `params.update._meta.kiro.replay === true`** 的全部重放帧（`session/load` 历史文本与重放计量均不入 live 输出和入账）。
   - `session_usage` 仅落入 `usage_provenance` 供对账，绝不作为单轮消息 footer 展示。取消/失败或 `promptTurnSummaries` 为空时 `credits = null`，绝不反推 token 或货币。
6. **单路按需进程模型与内存看门狗**
   - 按需单路串行调度，子进程环境变量严格裁剪（仅传递必要路径与隔离认证目录环境变量）；空闲超时自动回收（默认 300s），每次回合后采样 `/proc` 进程树 RSS/PSS；超过 `KIRO_CLI_MEMORY_MAX_MB`（默认 `1024 MiB`）则在回合结束后自动回收重建进程并记录告警日志。

---

## 2. 改动文件清单

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| DB Migration & Schema | `drizzle/0052_kiro_cli_provider_p1.sql`, `drizzle/meta/_journal.json`, `src/db/schema/index.ts`, `scripts/verify-migrations.ts` | 扩充 `runtime_config_runtime_type_check` 允许 `'kiro-cli'`；`generation_usage` 增加可空列 `provider`、`credits`、`runtime_elapsed_ms`、`context_usage_percent`、`usage_provenance`；新增隔离表 `kiro_session_binding`、`kiro_generation_run` |
| Config | `src/config/types.ts`, `src/config/load.ts` | 新增 `KIRO_CLI_ENABLED`（默认 `false`）及二进制、隔离目录、工作区、空闲超时、内存上限、模型白名单配置 |
| Repository | `src/repository/kiro-session.ts`, `src/repository/index.ts`, `src/repository/generation-usage.ts`, `src/repository/message.ts` | 新增 `KiroSessionBindingRepository` / `KiroGenerationRunRepository`；扩展 `generation_usage` 写入与 `usageForMessages` 投影 |
| Kiro Runtime & ACP V3 | `src/kiro-acp/{protocol,steering,process-manager,session-coordinator,runtime,index}.ts` | ACP V3 解析、`replay: true` 丢弃、安全选项校验、`.kiro/steering` 写入、单路按需进程/内存监控、`ChatRuntime` 实现 |
| Chat / Routes / App | `src/runtime/types.ts`, `src/events/types.ts`, `src/chat/{types,generation-create,lifecycle,retry}.ts`, `src/routes/{kiro-cli,runtime-config,generation}.ts`, `src/server/app.ts` | 注册 `kiro-cli` 运行时、`/api/v1/kiro-cli/*` 路由、Creation/Retry/Lifecycle 接线与中止状态回收；并修复 `GenerationRetryService.retry()` 返回 `childSnapshot` 以反映重试快照 |
| Non-Chat P1 Rejections | `src/wakeup/service.ts`, `src/call/service.ts`, `src/reading/service.ts`, `src/rotation/service.ts` | 显式拒绝 `kiro-cli` 助手的唤醒、语音通话、书房共读与自动记忆整理/轮换 |
| Client UI | `ui/reply-usage.js`, `ui/diary/live.js` | `usage?.provider === 'kiro-cli'` 时渲染 `X Credits · Ys`（缺失时 `Credits 未提供 · Ys`），其余提供商零改动；`live.js` 仅在启用开关时显示 `Kiro CLI` 连接并禁用工具开关 |
| Automated Tests | `tests/helpers/kiro-mock-acp.mjs`, `tests/kiro-acp-runtime.test.ts`, `tests/kiro-p1-lifecycle.db.test.ts` | ACP V3 协议/安全与全链路隔离 PostgreSQL 集成测试 |

---

## 3. 静态检查、迁移与自动化测试结果

### 3.1 构建、检查与迁移验证

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| TypeScript 类型检查 | `npm run typecheck` | 通过（exit 0） |
| TypeScript 编译构建 | `npm run build` | 通过（exit 0） |
| ESLint 检查 | `npm run lint` | 通过（0 errors, 0 warnings） |
| 前端 JS 语法检查 | `node --check ui/reply-usage.js && node --check ui/diary/live.js` | 通过（exit 0） |
| 脚本构建与跨版本迁移校验 | `npm run build:scripts && npm run verify:migrations` | **全部通过**：`0000~0052` journal、空库建表（110 表 + 48 关键索引 + 41 CHECK）、二次幂等、`0010→0052`、`v0.1→0052`、`0012→0052` |

### 3.2 Kiro 专项单测与隔离 PG 集成测试（13/13 通过）

- `tests/kiro-acp-runtime.test.ts`：**10/10 PASSED**
  - 单轮流式输出 + steering 注入 + exact Credits 与运行时长
  - 多轮续聊（live `reuse` + 重启后 `session/load` delta）
  - `session/load` 带 `_meta.kiro.replay: true` 的历史文本与 `9.99` Credits 帧完全忽略，不污染输出或入账
  - 流中取消（`AbortSignal` + `session/cancel`）：终态 `aborted`、`credits: null`
  - 子进程中途崩溃（exit 42）：干净失败、**不自动重发**
  - 非法/不可用模型（白名单拦截 + 服务端 `-32000 / InvalidModelError`）：显式报错、**无静默 fallback**
  - `promptTurnSummaries` 缺失时（即使存在非零 `session_usage: 0.99`）：`credits: null`，不挪用累计用量
  - `session/request_permission` 返回 `cancelled`，`fs/*` 与 `terminal/*` 返回 `-32601`
  - 开关关闭时 zero spawn、fail-closed `provider_unconfigured`
  - `ui/reply-usage.js`（Node VM 渲染验证）：正常 `0.04 Credits · 2.1s`、缺失 `Credits 未提供 · 1.9s`、旧 token 提供商保持 `↑1.2k tokens ↓340 tokens 500 cache read`
- `tests/kiro-p1-lifecycle.db.test.ts`（隔离库 `yanlan_integration_test`）：**3/3 PASSED**
  - 开关关闭时 `/api/v1/kiro-cli/status` 显示 `disabled`、`/models` 与绑定 `PUT /runtime` 返回 `provider_unconfigured`
  - 端到端 HTTP→PG→Kiro→SSE→PG：`credits` / `runtime_elapsed_ms` / `usageForMessages` 正确持久化与投影，增量 `load` 仅发 delta，编辑消息（PR #69）与 `/retry` 自动触发 `new` 重建，`cc_session_binding` / `cc_generation_run` 始终 0 行（严格隔离）
  - 显式拒绝附件消息（`422 unsupported_attachment`）、后台唤醒（`400 validation_error`）、语音通话（`400 validation_error`），并验证 `POST /generations/:id/abort` 正常释放 `activeGenerationId` 且不伪造 Credits

### 3.3 既有回归套件（15 文件 / 196 用例全部通过）

在 `yanlan_integration_test` 上跑完下列既有回归套件，**15/15 文件、196/196 用例全部通过（0 failed / 0 skipped）**：
- `tests/generation-create.test.ts`、`tests/generation-lifecycle.test.ts`、`tests/generation-retry.test.ts`、`tests/generation-abort.test.ts`、`tests/generation-abort-race.test.ts`
- `tests/openrouter-runtime.test.ts`、`tests/openrouter-lifecycle.test.ts`
- `tests/glm-runtime.test.ts`、`tests/glm-lifecycle.test.ts`
- `tests/deepseek-runtime.test.ts`、`tests/deepseek-lifecycle.test.ts`
- `tests/cc-session-coordinator.test.ts`、`tests/cc-cli-adapter.test.ts`、`tests/cc-worker-runtime.test.ts`
- `tests/diary-usage-client.test.ts`

*(注：本轮联调已先清理旧 `BuilderId` Free 登录残余，仅保留官方 `SocialGitHub / KIRO STUDENT` 隔离认证目录。)*

---

## 4. `yanlandev` 真实 `kiro-cli 3.8.0` 联调实测与回退演练

### 4.1 真实全链路实测（`kiro-cli 3.8.0` + `KIRO STUDENT` + `yanlan_integration_test`）

| 项目 | 实测结果 |
| --- | --- |
| 启动前（`KIRO_CLI_ENABLED=1`，未发消息） | `process_state: "stopped"`、`active_session_id: null`、0 常驻子进程 |
| `/api/v1/kiro-cli/models` 实时发现 | 发现 23 个模型，确认包含 `claude-sonnet-4.5` 与 `claude-opus-4.5` |
| Turn 1（`claude-sonnet-4.5`, `mode: "new"`） | `status: "completed"`，`credits: "0.038984"`，`runtime_elapsed_ms: 2027`，`context_usage_percent: 4.418`，进程树 **RSS 438.7 MiB / PSS 432.2 MiB**，未出现 Kiro/AWS 自称泄漏 |
| Turn 2（`claude-sonnet-4.5`, `mode: "load"` 续聊） | `status: "completed"`，`credits: "0.022074"`，`runtime_elapsed_ms: 1564`，`context_usage_percent: 4.441`，进程树 **RSS 442.3 MiB / PSS 435.7 MiB** |
| Turn 3（切换 `claude-opus-4.5` → 自动重建 `new`） | `rebuildReason: "configuration_changed"`，`status: "completed"`，`credits: "0.063528"`，`runtime_elapsed_ms: 2038`，`context_usage_percent: 4.463`，进程树 **RSS 446.2 MiB / PSS 439.6 MiB**（配置上限 `MemoryMax = 1024 MiB`） |
| 关闭应用后进程清理 | `pgrep -af kiro-cli` 输出为空（0 残留进程） |

### 4.2 回退步骤与演练结果

**回退方式**：将环境开关设为 `KIRO_CLI_ENABLED=false`（或移除该环境变量恢复默认关闭）并重启后端；若存在活跃 Kiro worker，关闭流程（或 `SIGTERM`）即停止子进程。`0052` 迁移全部为向后兼容可空增量扩展，旧代码/关闭开关状态下无需回滚数据库结构即可正常工作。

**实际演练结果（开启写入 3 轮真实记录 → 以 `KIRO_CLI_ENABLED=false` 重启同库）**：
- `GET /api/v1/kiro-cli/status` 返回 `{ enabled: false, available: false, auth_status: "disabled", process_state: "stopped" }`。
- `GET /api/v1/kiro-cli/models`、`PUT /agents/:id/runtime`（`kiro-cli`）、向已绑定 `kiro-cli` 助手发新生成 `POST /generations` 均返回 HTTP `500` / `provider_unconfigured`。
- 宿主机 `kiro-cli` 子进程数为 **0**。
- `GET /api/v1/conversations/:id/messages` 仍完整读取此前生成的 **3 条历史回复及其 exact `credits` 与 `runtime_elapsed_ms`**。

---

## 5. P1 明确未纳入功能清单（均已做服务端显式拒绝或安全隔离）

- 后台定时/空闲主动唤醒（`wakeup`）
- 书房共读（`reading`）
- 实时语音通话（`call`）
- MCP 工具调用与 Kiro 内置 `fs/*` / `terminal/*` / bash 工具（能力关闭 + `clientCapabilities: {}` + 权限 fail-closed 拒绝）
- 图片 / PDF / 音频等附件输入（本地直接拒绝 `422 unsupported_attachment`，不降级占位）
- 功能模型（摘要评审、记忆检索评审、贴纸推荐、TTS 等）
- 记忆自动写入、每日记忆检查与上下文自动轮换（`rotation`）

---

## 6. 进入生产前仍缺的事项与 P2 待测项

1. **长对话 80% 自动压缩后的系统角色保持力（P2 待测）**：P0-Auth 未验证 Kiro CLI 原生会话触发 80% compaction 后 `.kiro/steering` 人设保持程度；当前 P1 以 Yanlan 保守 `DEFAULT_CONTEXT_TOKEN_BUDGET`（32,768 tokens）与有界重建兜底。
2. **浏览器真机视觉/交互回归**：`ui/reply-usage.js` 已通过 Node `vm` 单测及 `node --check`，`ui/diary/live.js` 已通过语法检查与 API 契约核对，但尚未在完整浏览器/移动端视口中对 `live.js` 设置面板做 Playwright E2E 点击与截图核查。
3. **生产主机内存与 cgroup 预算评估**：实测 1 路热进程树约 **432–440 MiB PSS**（P0 活跃流式峰值 **508.5 MiB PSS**，`MemoryMax` 缺省设 **1024 MiB**）；后续若部署至生产主机，需结合目标机器可用 RAM 与 systemd `MemoryMax`/空闲回收时间窗口再行评估。
4. **生产部署前置**：分支审阅、异地冷备份体系完善、以及明确的生产授权发布窗口（本次未做任何生产操作或合并）。
