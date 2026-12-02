# Kiro CLI Provider P2B（记忆系统适配、安全关联加固与每日整理待办）交付报告

- **日期**：2026-12-02
- **仓库 / 分支**：`maocomet/yanlan` @ `feat/kiro-cli-provider-p2b`
- **任务书**：[`docs/tasks/kiro-p2b-memory-20261202.md`](../tasks/kiro-p2b-memory-20261202.md)
- **前序基线**：
  - `origin/feat/kiro-cli-provider-p2b` @ `8546b0ce78a339f58484caada952082f0cea816b`
  - P2A：`feat/kiro-cli-provider-p2a` @ `766e57ea2a8d72c4837af6232c450884a0402cc3`
  - Phase 2：`codex/yanlan-android-preview-phase2` @ `29594647f13b342fea8fdd98a82688ad3d4f9e69`
- **隔离运行环境**：独立 worktree `/home/ahenonatir18/workspaces/yanlan-kiro-p2b`，独立测试库 PostgreSQL `yanlan_integration_test`，独立 `kiro-cli 3.8.0` 沙盒二进制（`/home/ahenonatir18/tools/kiro-cli-p0/install/kirocli/bin/kiro-cli`）与独立 OAuth 数据目录（`/home/ahenonatir18/tools/kiro-cli-p0/data`）。

---

## 1. 架构方案与 Phase 1A 协议安全实证

### 1.1 真实 `kiro-cli 3.8.0` 协议并发与权限包实测

通过专用实验脚本 [`docs/lab/kiro-acp-p2b/probe-security.mjs`](../lab/kiro-acp-p2b/probe-security.mjs) 与合成 MCP 服务 [`docs/lab/kiro-acp-p2b/synthetic-security-mcp.mjs`](../lab/kiro-acp-p2b/synthetic-security-mcp.mjs)，对真实 `kiro-cli 3.8.0`（`--agent-engine v3`，模型 `claude-sonnet-4.5`，会话 `sess_3f410cd2-b1ce-47ab-bd4e-b2a2ec0810b4`）发起并行同名工具调用 `yanlan_probe_add(11, 22)` 与 `yanlan_probe_add(33, 44)`，捕获到以下原始协议事实（摘要落盘 `/tmp/kiro-p2b-security-probe.json`，未入库）：

1. **参数只存在于前置 `session/update(tool_call, pending)`**：两次 `session/update`（`tooluse_BtrOP9iDno9rlLqltuKGWm` 与 `tooluse_ztMQRHXnZNL7GS8nKZaCx8`）均**严格早于**各自 `session/request_permission`（`pendingPrecedesPermissionForAll: true`），且携带完整 `rawInput`；而紧随其后的 `session/request_permission` 中 `toolCall.rawInput` 为 `null`（只带 `toolCallId`、`_meta.kiro.mcpTool.identity` 与 `requester.sessionId`）。
2. **MCP `tools/call` 线格式无 `_meta` / `toolCallId`**：`mcpCallsCount = 2`，但 `hasMetaOnMcpToolsCall = false`；`yanlan-mcp-bridge` Stdio 侧只能收到 `{ name, arguments }`。
3. **结论**：
   - `KiroAcpProcessManager` 缓存前置 `tool_call(pending)` 的 `{ serverName, rawInput, hasRawInput }`，在 `handlePermissionRequest` 时按规范化 JSON 摘要（`canonicalJson` + SHA-256 `hashToolArguments`）签发 `(toolCallId, toolName, argsHash, kiroSessionId)` 四元组强绑定票据，并回调 `checkLiveAuthorization(toolName, rawInput)`。
   - **Fail-closed 与并发安全**：缺失前置 `rawInput`、会话不匹配、重复 `toolCallId`、或同一活跃会话内存在未消费的相同 `(toolName, argsHash)` 并发调用（导致 `tools/call` 无法无歧义归因）均在 `KiroToolBridgeBroker` 拒绝放行（并发不同参数调用仍可乱序并行正常消费）。

### 1.2 Steering 隔离与动态 `toolbox_tool` 实时授权

- **会话目录隔离（[`src/kiro-acp/steering.ts`](../../src/kiro-acp/steering.ts)）**：`agentWorkspaceDir(workspaceRoot, agentId, conversationId?)` 在提供 `conversationId` 时隔离至 `agent-<id>/conv-<convId>`，目录权限 `0o700`、steering 文件权限 `0o600`、使用随机临时文件原子替换写入；[`src/kiro-acp/process-manager.ts`](../../src/kiro-acp/process-manager.ts) 将 steering 落盘严格延后至单会话 lane 串行区内（`runInLane` 中提示词真正下发之前）执行，消除了预写污染与跨会话覆盖风险。
- **动态 `toolbox_tool` 实时复核（[`src/server/app.ts`](../../src/server/app.ts)）**：当模型通过 Kiro 桥调用动态工具网关 `toolbox_tool` 时，`checkKiroLiveAuthorization` 会结合 Generation 冻结快照中的 `toolbox_catalog` 与实时 `ManagedMemoryService.settings(agentId)` 进行双重校验：
  - 目标工具必须在 `isKiroAllowedToolName(...)` 白名单内；
  - `social_*`、`reading_*`、`wakeup_*`、`maintenance_*`、`read_attachment`、`read_history_result` 继续物理阻断；
  - 若助手后续关闭了某个动态工具授权或切换到非 `kiro-cli` 运行时，未执行的工具或撤销后的工具调用零副作用拦截。

### 1.3 记忆注入、去重账本与 Reviewer / Abort 边界

- **开关默认关闭**：新增配置 `kiroCliMemoryEnabled`（环境变量 `KIRO_CLI_MEMORY_ENABLED`，默认值 `false`）。关闭时维持 P1/P2A 行为不变（拦截 `MEMORY_TOOL_NAMES` 与 `TODO_TOOL_NAMES`、`skipMemoryForKiro = true`、跳过 `recall_shadow`）。
- **固定资料与 `ALWAYS` / `RECALL` 分层**：
  - 开启时，`4` 张固定资料卡（`AI_PROFILE`、`USER_PROFILE`、`ANNIVERSARIES`、`INTIMACY`）与 `ALWAYS` 记忆随 `assembled.systemPrompt` 写入隔离 steering 并参与 `configHash` 计算；任一固定卡或 `ALWAYS` 变更触发 `configuration_changed` 并以 `mode: 'new'` 重建 Kiro 会话。
  - 增量复用或重加载轮次（`mode: 'reuse' | 'load'`）通过 `kiroNativeRecallEntries`（[`src/context/native-recall.ts`](../../src/context/native-recall.ts) 查询独立的 `kiro_generation_run`，绝不读取或复用 `cc_generation_run` / `cc_session_binding`）结合 `memory_recall_epoch_delivery_v1` 去重账本，确保同一 Epoch / Kiro 会话内已下发且未变更版本的 `RECALL` 不重复注入；仅在版本更新或 `context_epoch_v1` 轮换（`context_epoch_changed`）后再次按需下发。
- **Active & Shadow Reviewer 适配**：[`src/memory-retrieval/reviewer/source.ts`](../../src/memory-retrieval/reviewer/source.ts) 与 [`src/memory-retrieval/reviewer/active.ts`](../../src/memory-retrieval/reviewer/active.ts) 支持从 Kiro `kiro_generation_run` 提取已送达条目与 `renderedReference`，完整保留 `ALWAYS` 候选豁免、`keyword_fallback`、与源变更失效保护。
- **Abort 前后语义（[`src/kiro-acp/runtime.ts`](../../src/kiro-acp/runtime.ts)、[`src/chat/abort.ts`](../../src/chat/abort.ts)）**：
  - 在派发 ACP `session/prompt` 之前中止（例如 active reviewer 阶段或排队期间取消）：保留原 `kiroSessionId` 为 `idle`，零误失效。
  - 在派发 `session/prompt` 之后（`kiroRun.status === 'running'` 或 `promptDispatched === true`）中止或进程崩溃：将 `kiro_session_binding` 置为 `invalidated` 并清空 `kiroSessionId`，下一轮自动重建并重放边界内历史。

---

## 2. 代码变更与文件清单

> 严格零修改 `src/cc-worker`、`cc_session_binding`、`cc_generation_run`、`ui/` 与数据库 schema migration；`reports/memory-recall-checkup-quality-20261117/mock-metrics.json` 因回归测试副产物改动已恢复原状，未纳入变更。

| 模块 | 文件路径 | 核心变更 |
|---|---|---|
| 配置加载 | [`src/config/types.ts`](../../src/config/types.ts), [`src/config/load.ts`](../../src/config/load.ts) | 新增 `KIRO_CLI_MEMORY_ENABLED`（默认 `false`）及 `kiroCliMemoryEnabled` 配置字段 |
| 协议与哈希 | [`src/kiro-acp/protocol.ts`](../../src/kiro-acp/protocol.ts) | 新增 `canonicalJson`、`hashToolArguments`、解析前置 `tool_call(pending)` `rawInput` 与 `serverName` |
| 安全 Broker | [`src/kiro-acp/bridge-broker.ts`](../../src/kiro-acp/bridge-broker.ts) | 四元组 `(toolCallId, toolName, argsHash, kiroSessionId)` 票据绑定与同参数并发歧义拒绝 |
| Steering 隔离 | [`src/kiro-acp/steering.ts`](../../src/kiro-acp/steering.ts) | 按 `agent-<id>/conv-<convId>` 隔离目录、`0o700`/`0o600` 权限及随机原子临时文件写入 |
| 会话规划与提示 | [`src/kiro-acp/session-coordinator.ts`](../../src/kiro-acp/session-coordinator.ts) | 新增 `filterKiroTools`（按 `memoryEnabled` 放行 11 个 `memory_*` + 4 个 `TODO_TOOL_NAMES` 保留黑名单）、空 `toolbox_catalog` 过滤、`conversationId` 绑定及 `renderMessageText` 拼接 `withMemoryReference` text parts |
| 进程与运行时 | [`src/kiro-acp/process-manager.ts`](../../src/kiro-acp/process-manager.ts), [`src/kiro-acp/runtime.ts`](../../src/kiro-acp/runtime.ts) | `memory_enabled` 状态、`pendingToolInputs` 关联、`runInLane` 延后写 steering、`onPromptDispatched` 精确判定 abort 后置失效 |
| 原生去重与 Reviewer | [`src/context/native-recall.ts`](../../src/context/native-recall.ts), [`src/memory-retrieval/reviewer/source.ts`](../../src/memory-retrieval/reviewer/source.ts), [`src/memory-retrieval/reviewer/active.ts`](../../src/memory-retrieval/reviewer/active.ts) | 新增 `kiroNativeRecallEntries` 查询 `kiro_generation_run`；支持 Kiro 快照在 active & shadow reviewer 中的来源核验与送审去重 |
| 生成与中止主链路 | [`src/chat/generation-create.ts`](../../src/chat/generation-create.ts), [`src/chat/abort.ts`](../../src/chat/abort.ts), [`src/server/app.ts`](../../src/server/app.ts) | 接入 `kiroMemoryEnabled`、固定卡/`ALWAYS`/`RECALL` 分支、`checkKiroLiveAuthorization` 动态 `toolbox_tool` 实时校权、`runtimeToolExecutor` runtime 边界校验、前/后 abort 语义 |
| 实验探测与实机验证 | [`docs/lab/kiro-acp-p2b/synthetic-security-mcp.mjs`](../lab/kiro-acp-p2b/synthetic-security-mcp.mjs), [`docs/lab/kiro-acp-p2b/probe-security.mjs`](../lab/kiro-acp-p2b/probe-security.mjs), [`docs/lab/kiro-acp-p2b/verify-live.mjs`](../lab/kiro-acp-p2b/verify-live.mjs) | 真实 `kiro-cli 3.8.0` 协议安全探针与 P2B Stage 1 / Stage 2 实机全链路验证脚本 |
| 自动化测试 | [`tests/helpers/kiro-mock-acp.mjs`](../../tests/helpers/kiro-mock-acp.mjs), [`tests/kiro-acp-runtime.test.ts`](../../tests/kiro-acp-runtime.test.ts), [`tests/kiro-p2b-security.test.ts`](../../tests/kiro-p2b-security.test.ts), [`tests/kiro-p2b-memory-lifecycle.db.test.ts`](../../tests/kiro-p2b-memory-lifecycle.db.test.ts) | 更新 Mock ACP 前置 `pending` 与仅匹配当前轮 trigger；新增 P2B 并发安全测试与隔离 PostgreSQL 记忆/整理全生命周期测试 |

---

## 3. 本地与真实账号（`kiro-cli 3.8.0`）联调结果

> 执行命令（已加载 `/home/ahenonatir18/workspaces/yanlan/.env` 指向隔离测试库 `yanlan_integration_test`）：
> `node docs/lab/kiro-acp-p2b/verify-live.mjs`（完整 JSON 摘要存于 `/tmp/kiro-p2b-live-verify.json`，未入库）。
>
> **透明披露**：
> 1. `yanlandev` 开发机未放置外部付费功能模型 API Key，因此 Reviewer 功能模型使用本地 OpenAI-compatible HTTP Mock 服务（`127.0.0.1`，经 `OpenRouterRuntime` + `compatibleFetch` 走真实 HTTP JSON 请求、提示词构造、`parseReview` 与用量计费路径），主对话与工具调用则 100% 运行真实 `kiro-cli 3.8.0`（`SocialGitHub` 测试账号）；
> 2. 实机拉取 `GET /api/v1/kiro-cli/models` 可用目录为 `["auto","claude-sonnet-4.5","claude-haiku-4.5","deepseek-3.2","minimax-m2.5","minimax-m2.1","glm-5","qwen3-coder-next"]`，**不含 `claude-opus-4.5`**，`PUT /agents/:id/runtime` 绑定 `claude-opus-4.5` 按校验规则返回 `400 validation_error`（诚实记录，未虚构）。

### 3.1 Stage 1 & Stage 2 实测汇总表

| 阶段 / 轮次 | 模型 | Plan -> Effective 会话模式 | 核心验收行为与观测 | 耗时 (ms) | Credits | 进程内存 (PSS / RSS MiB) |
|---|---|---|---|---:|---:|---|
| **Stage 1 T1**<br>`s1_turn1_new_cards_always_recall1` | `claude-sonnet-4.5` | `new -> new` | 4 张固定资料卡（`AI_PROFILE`/`USER_PROFILE`/`ANNIVERSARIES`/`INTIMACY`）+ `ALWAYS` + 首轮 `RECALL`（`琥珀银杏书签` `LIVE-RECALL1-771`）全部准确回显，`memory_recall_epoch_delivery_v1 = 1` | 2,216 | 0.054216 | 456.9 / 492.5 |
| **Stage 1 T2**<br>`s1_turn2_reuse_dedup_recall2` | `claude-sonnet-4.5` | `load -> reuse` | 同时提及旧关键字 `琥珀书签` 与新关键字 `海盐柠檬茶`：`琥珀银杏书签` 成功去重未重发，仅下发 `海盐柠檬茶配方`（`LIVE-RECALL2-882`），回复同时答对两条验证码 | 1,793 | 0.049196 | 465.9 / 501.5 |
| **Stage 1 T3**<br>`s1_turn3_load_after_recycle_recall3` | `claude-sonnet-4.5` | `load -> load` | 主动 `stopChild()` 回收子进程后触发 `session/load`：已交付记忆保持去重，仅新增召回 `雨夜爵士唱片`（`LIVE-RECALL3-993`） | 1,688 | 0.033117 | 454.8 / 490.4 |
| **Stage 1 T4**<br>`s1_turn4_config_changed_rebuild` | `claude-sonnet-4.5` | `new (configuration_changed) -> new` | 修改 `USER_PROFILE` 为 `LIVE-CARD-PROFILE-UPDATED-6606`，触发 `configuration_changed` 重建、隔离 steering 文件同步更新，模型准确读取新值，未重放旧 `RECALL` 事件 | 1,947 | 0.048054 | 492.4 / 564.2 |
| **Stage 1 T5**<br>`s1_turn5_active_reviewer` | `claude-sonnet-4.5` | `load -> reuse` | 开启 Active Reviewer（local HTTP OpenAI Mock）：命中 `玻璃风铃故事`（`LIVE-ACTIVE-CHIME-321`），`retrievalMode="active"`，`retrievalReason="selected"`，`memory_reviewer_run_v1` 记录 `completed / active` | 1,424 | 0.049744 | 503.6 / 575.5 |
| **Stage 1 T6**<br>`s1_turn6_shadow_reviewer` | `claude-sonnet-4.5` | `load -> reuse` | 回落经典正式模式 + Shadow 对照：主回复准确读取 `LIVE-SHADOW-MOSS-654`，`RecallReviewerWorker.tick()` 产出 `completed / shadow` | 1,446 | 0.034080 | 514.9 / 586.9 |
| **Haiku T1 / T2** | `claude-haiku-4.5` | `new -> new` / `load -> reuse` | T1 召回 `黑胶唱机`（`LIVE-HAIKU-441`）；T2 `reuse` 成功去重（`itemTitles = []`），均 `completed` | 1,304 / 1,090 | 0.013258 / 0.013430 | 545.9 / 656.9 -> 559.2 / 670.3 |
| **Stage 2 记忆写读**<br>`s2_memory_create_and_read` | `claude-sonnet-4.5` | `new -> new` | 真实模型通过 `yanlan-mcp-bridge` 依次执行 `memory_create`（写入 `实时工具验收卡` / `LIVE-TOOL-WRITE-9527`）与 `memory_search`，DB 检索落盘成功，无越权调用 | 12,613 | 0.291515 | 622.3 / 773.9 |
| **Stage 2 待办整理**<br>`s2_memory_todos_list_get_apply` | `claude-sonnet-4.5` | `load -> reuse` | 真实模型依次执行 `list_memory_todos` -> `get_memory_todo` -> `apply_memory_todo(action="update")`，待办状态变为 `handled`，源记忆内容更新为 `TODO-APPLIED-BY-KIRO-999` | 14,790 | 0.396283 | 670.3 / 821.9 |
| **隔离与退出清理** | — | `app.close()` | `cc_session_binding = 0`、`cc_generation_run = 0`；`pgrep -af 'kiro-cli\|mcp-bridge-main'` 为空；`/tmp/kiro-bridge-*` socket 目录数为 `0` | — | **合计 0.982893** | — |

---

## 4. 全量静态检查、自动化测试与移动端 Playwright UI 验证矩阵

### 4.1 静态检查与构建（全部代码落盘后执行）

| 检查命令 | 结果 | 备注 |
|---|---|---|
| `npm run typecheck` | 退出码 `0` | TypeScript 严格类型检查零报错 |
| `npm run build` & `npm run build:scripts` | 退出码 `0` | `dist/`、`dist/scripts/`、`v0.1` provenance 与 release layout 校验全过 |
| `npm run lint` | 退出码 `0` | ESLint 0 errors, 0 warnings |
| `node --check ui/*.js ui/diary/*.js` | 退出码 `0` | 前端脚本语法无误（本轮零前端改动） |

### 4.2 自动化测试结果（全部连跑于隔离 PostgreSQL `yanlan_integration_test`，`--no-file-parallelism`）

| 测试分组 | 文件数 | 通过 / 失败 / 跳过 | 说明 |
|---|---:|---|---|
| **Kiro P1 / P2A / P2B 专项套件**（`kiro-acp-runtime`, `kiro-p1-lifecycle.db`, `kiro-p2a-tool-bridge`, `kiro-p2a-lifecycle.db`, `kiro-p2b-security`, `kiro-p2b-memory-lifecycle.db`） | 6 | **34** 通过 / 0 失败 / 0 跳过 | 覆盖协议安全强绑定、动态 toolbox 校权、`agent-<id>/conv-<convId>` 隔离、P1/P2A 默认关闭态、去重账本、active/shadow reviewer、前后 abort、crash 重建、同轮写入防重召、retry/edit、epoch 轮换、11 项 `memory_*` + 4 项 `todo` 工具与跨助手切换 |
| **批次 1：Kiro + P2A + Generation + MCP Bridge + Toolbox + CC 上下文** | 41 | 39 文件 **345** 用例通过 / 2 文件 4 用例失败 | 2 处失败均为上游基线既有问题，与本次 P2B 无关：`tests/schema.test.ts`（硬编码 `TABLE_COUNT=60`，当前库已演进为 `85` 张表）与 `tests/context-continuity.db.test.ts`（既有 todo 工具工具集/去重基线差异） |
| **批次 2：Memory + Recall + Reviewer + Checkup + Rotation + Wakeup** | 37 | 27 文件 **381** 用例通过 / 10 文件 22 失败 / 27 跳过 | 10 个失败文件均为既有测试或测试库角色限制：`permission denied to create role`（非 superuser 无法执行 `CREATE ROLE`，涉及 `memory-checkup.db`、`memory-v2-integration.db`、`memory-relations.db`、`recall-human-first.db`、`recall-reviewer.db`、`rotation.db`）、无外网向量端点的 `memory-vector.db`/`unit` 超时与既有的 `memory-hybrid.db`/`memory-prompts` 基线拷贝差异；`memory-todo-*`、`recall-dedup`、`recall-quality`、`recall-scoring`、`recall-v1-epoch-call-fixes`、`context-auto-rotation*`、`manual-rotation-v1`、`wakeup-recall-dedup-cc` 等 27 个文件全过 |
| **批次 3：P1 OpenRouter / GLM / DeepSeek / Tool Call / Usage UI** | 18 | **168** 通过 / 0 失败 / 0 跳过 | 全数通过，确认多 Provider 与工具调用链零回归 |
| **批次 4：MCP Discovery / Client / Server Route & CC Attachments / Timeout / Upgrade** | 8 | **59** 通过 / 0 失败 / 0 跳过 | 全数通过，确认 MCP HTTP 与 CC Claude P 链路零回归 |

### 4.3 移动端（`390x844`）Playwright UI 验证

在真实 `ui/diary/serve.mjs` + `buildApp`（Mock ACP + 隔离 PG `yanlan_integration_test` + stub ReviewerRunner）下使用 headless Chromium（viewport `390x844`、`deviceScaleFactor: 2`、`hasTouch: true`，临时脚本与 `/tmp/kiro-p2b-ui-*.png` 截图未入库）：

1. **长对话发送、`memory_create` 工具执行与“回忆”面板展示**：在预置 10 条历史消息的会话中发送含关键词与工具测试 Turn 1，点开助手消息“回忆”按钮（`[data-action="recall"]`），`.recall-content` 正常展示“本会话初始化 / 固定资料”与当轮 RECALL 卡片（`UI樱桃派`），DB 确认 `UI工具新建卡` 持久化成功，`scrollWidth: 390 <= 390`。
2. **长对话流式中途点击停止中止**：发送 `[scenario:cancel]` 后在流式期间点击发送区停止按钮，`generation` 干净中止，`scrollWidth: 390 <= 390`。
3. **伙伴记忆设置（Reviewer 状态与历史诊断）**：进入伙伴 `记忆` -> `记忆设置`，展开“对照与诊断”查看 `.memory-reviewer-recent`，正常渲染“审核完成”运行记录，`scrollWidth: 390 <= 390`。
4. **记忆待办（`memory-todos` 星图与卡片弹窗）**：进入伙伴 `记忆待办`，验证星图按钮 `aria-label="待处理 · UI老旧日记"`，点击弹出 `.memory-todo-card` 正确显示待办标题与状态，`scrollWidth: 390 <= 390`。
5. **默认关闭态兼容性（`KIRO_CLI_MEMORY_ENABLED=false`）**：独立实例返回 `memory_enabled: false`，打开设置 -> 模型与连接 -> Kiro CLI 详情页无异常，`scrollWidth: 390 <= 390`。
6. **全局健壮性**：全流程 `pageErrors = []`，`server5xx = []`（0 个浏览器 JS 异常，0 个 5xx 响应）。

---

## 5. 已知限制、范围/安全边界核对与 P2C 衔接边界

### 5.1 已知限制
1. **并发同参调用保守拒绝**：由于 `kiro-cli 3.8.0` 的 MCP `tools/call` 不携带 `toolCallId` 或 `_meta`，当同一会话同时发起两笔 `(toolName, argsHash)` 完全相同的并发工具调用时，Broker 会主动拒绝未决冲突票据以避免跨参数错配；同一工具不同参数的并发调用则正常乱序放行。
2. **测试库与模型目录约束**：`yanlan_integration_test` 非 superuser 测试角色限制了 `CREATE ROLE` 类测试；测试用 Kiro 账号目录暂未开放 `claude-opus-4.5`。
3. **功能模型调用路径**：`yanlandev` 开发环境未保存付费第三方 Provider 凭据，Active / Shadow Reviewer 功能模型联调通过本地 OpenAI-compatible HTTP Mock 完成协议闭环。

### 5.2 范围与安全边界核对
- [x] 未合并任何业务分支（仅工作于独立 worktree 的 `feat/kiro-cli-provider-p2b`）。
- [x] `KIRO_CLI_MEMORY_ENABLED` 保持默认 `false`，不破坏 P1 / P2A 默认关闭态契约。
- [x] `social_*`、`reading_*`、`wakeup_*`、`maintenance_*`、`read_attachment`、`read_history_result` 在 Kiro 桥保持物理禁止。
- [x] 未修改 `src/cc-worker`、`cc_session_binding`、`cc_generation_run`（实机与测试查询 CC 两张表均为 `0` 行）。
- [x] 未修改 `ui/`、未新增数据库 migration，未部署 CC 生产、未发布 PWA、未打包 Android APK、未启动 P2C。
- [x] 提交前已清理无关测试改动与 `/tmp` 临时产物，零 `.env`、零 Token/Secret、零真实私聊数据入库。

### 5.3 P2C 衔接边界建议
- **待接入能力**：`reading_*` 陪读、`wakeup_*` 定时唤醒与长对话 `context_epoch_v1` 自动轮换策略（特别是 Kiro 内置 `summarizationThreshold: 80` 与 Yanlan Epoch 边界的协同 invalidation）留待 P2C 阶段统一设计与联调。
- **可直接复用基础**：`agent-<id>/conv-<convId>` 隔离 steering、`(toolCallId, toolName, argsHash, kiroSessionId)` 权限票据校验、`kiroNativeRecallEntries` 与 `KIRO_CLI_MEMORY_ENABLED` / `isKiroAllowedToolName` 总控开关可直接被 P2C 复用。
