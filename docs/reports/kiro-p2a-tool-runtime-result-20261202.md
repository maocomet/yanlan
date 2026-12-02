# Kiro CLI P2A 开发与实测验收报告：Yanlan Tool Runtime / MCP 接入闭环

**日期**：2026-12-02（UTC）  
**仓库**：`maocomet/yanlan`  
**交付分支**：`feat/kiro-cli-provider-p2a`（起点 `f70754463b5010c131493fabcba26f97b2f8e657`，业务基线 `origin/codex/yanlan-android-preview-phase2` @ `29594647f13b342fea8fdd98a82688ad3d4f9e69`）  
**执行环境**：`yanlandev`（Linux `7.0.0-1017-gcp`，Node.js `v22.23.5`，内存 16 GiB，独立 worktree `/home/ahenonatir18/workspaces/yanlan-kiro-p2a`，隔离 PostgreSQL `yanlan_integration_test`）  
**CLI 版本与账号**：官方 `kiro-cli 3.8.0`（ACP V3 引擎 `--agent-engine v3`，隔离目录 `/home/ahenonatir18/tools/kiro-cli-p0/` 下 `SocialGitHub` 开发测试账号）

---

## 1. 结论与变更总览

### 1.1 结论
- **阶段 A（真实协议 PoC）**：**GO**。通过 `probe.mjs` + `synthetic-mcp-server.mjs` 在官方 `kiro-cli 3.8.0` 上实测验证了标准 ACP `mcpServers` (stdio) 启动、`session/request_permission` 非伪造权限识别、同轮依赖多步调用、跨 Turn 进程复用、`session/load` 重播过滤及撤销生效、`0` 残留进程退出。
- **阶段 B（Yanlan 正式接入）**：**GO**（默认以环境开关 `KIRO_CLI_TOOLS_ENABLED=false` 保护 P1 现有运行态；开启后通过受控桥打通 Yanlan 原生与外部授权 MCP 工具，全链路实测与自动化测试均通过）。
- **是否可进入 P2B**：**是，可进入 P2B 开发**。P2A 已建立可复用的 `yanlan-mcp-bridge` UDS broker、生成级租约与运行期复查、`configHash` v3、`historyAfter`/`retry_tool_context` 投影及默认开关门禁。

### 1.2 文件改动清单

#### 实验与验证脚本
- `docs/lab/kiro-acp-p2a/synthetic-mcp-server.mjs`（新增）：Phase A 合成 stdio MCP Server，含 JSON-RPC 追踪与 `YANLAN_PROBE_NONCE` 校验证据。
- `docs/lab/kiro-acp-p2a/probe.mjs`（新增）：Phase A 真实 `kiro-cli 3.8.0` ACP V3 + MCP stdio 探测脚本。
- `docs/lab/kiro-acp-p2a/verify-live.mjs`（新增）：Phase B 真实账号端到端验证脚本（直连真实 `kiro-cli 3.8.0`、编译产物 `dist/`、隔离 PG `yanlan_integration_test` 及本地隔离 HTTP MCP Server）。

#### 正式代码
- `src/config/types.ts`、`src/config/load.ts`：新增 `kiroCliToolsEnabled?: boolean`（环境变量 `KIRO_CLI_TOOLS_ENABLED`，默认 `false`，保持 P1 默认无工具行为不变）。
- `src/routes/kiro-cli.ts`、`src/routes/runtime-config.ts`：`GET /api/v1/kiro-cli/status` 输出 `tools_enabled`，`/models` 输出 `supports_tools`；`PUT /api/v1/agents/:id/runtime` 仅在 `KIRO_CLI_TOOLS_ENABLED=true` 时允许 `capabilities.tools === true`。
- `src/kiro-acp/protocol.ts`：定义受管 server 固定名 `KIRO_MANAGED_BRIDGE_SERVER_NAME = 'yanlan-mcp-bridge'`，新增 `parseKiroPermissionRequest` 与 `evaluateKiroPermissionRequest`（fail-closed、仅允许 `allow_once`）。
- `src/kiro-acp/bridge-broker.ts`（新增）：Per-session 随机 `handleId` + 256-bit `token` 的本地 mode `0600` UDS broker，提供 `/v1/kiro-bridge/list` 与 `/v1/kiro-bridge/call`，校验一次性许可票据、单轮 49 次公共预算对齐、运行期权限重验、DB 幂等去重、Abort 传播与委托 `PrivateToolRuntimeService`。
- `src/kiro-acp/mcp-bridge-stdio.ts`、`src/kiro-acp/mcp-bridge-main.ts`（新增）：独立 stdio MCP bridge 子进程；响应 `server/discover` 探测为 `-32601`，完成 `initialize` / `tools/list` / `tools/call`，包装返回体为 `untrusted_tool_data` JSON 文本并处理 `notifications/cancelled`。
- `src/kiro-acp/steering.ts`：工具启用态使用 `BASELINE_YANLAN_TOOLS_STEERING`，禁止本地文件/shell 并声明工具输出为不可信数据；`computeKiroConfigHash` 升级为 `v3`，纳入 `toolsEnabled` 与规范化 `tools`（含 `toolbox_catalog`）。
- `src/kiro-acp/session-coordinator.ts`：新增 `filterKiroP2aTools`（过滤 `reading_*`、`maintenance_*`、`wakeup_*`、`memory_*`、`social_*`、`read_attachment`、`read_history_result`、`MEMORY_TOOL_NAMES`、`TODO_TOOL_NAMES` 及其在 `toolbox_catalog` 内的声明）；扩展 `planKiroSession` 与 `buildKiroPromptText`（在 `mode === 'new'` 重建时渲染 `<conversation_history>` 内 `historyAfter` 与 `<prior_tool_results>`）。
- `src/kiro-acp/process-manager.ts`、`src/kiro-acp/runtime.ts`、`src/kiro-acp/index.ts`：接线 `toolsEnabled`、broker 生命周期、stdio `mcpServers` 下发、异步 `session/request_permission` 策略执行、`approval/denial` 计数、含工具轮次至少 `600_000 ms` 的合理超时保障、显式 `--agent-engine v3` 默认参数，以及 `probeModelsInLane` 的 5s 目录等待与防空缓存污染修复。
- `src/chat/generation-create.ts`：按 `kiroToolsAllowed` 与 `filterKiroP2aTools` 冻结 P2A 工具集；修复带工具调用历史轮次中 `HistoryBuilder` 折叠 `assistant` 消息导致的 `expectedPreviousMessageId` 偏差（改为按 `conversation_seq < min(trigger_seq)` 查最新非隐藏未删除消息）。
- `src/server/app.ts`：装配 `KiroToolBridgeBroker`（复用 `BridgeGenerationRegistry` + `PrivateToolRuntimeService` + `UnifiedToolExecutor`）与 `checkKiroLiveAuthorization` 运行期授权复查，`audit_log` 记录 `action = 'kiro_bridge.tool_call'`。
- `ui/diary/live.js`、`ui/diary/resources.js`：取消先前针对 `kiro-cli` 强制写入 `tools: false` 的前端覆盖（按后端下发的 `tools_enabled` 动态保留），提供商详情文案区分无工具 P1 与受控工具桥就绪状态。

#### 自动化测试
- `tests/helpers/kiro-mock-acp.mjs`：扩展 mock ACP V3 真实拉起传入的 `mcpServers` stdio 子进程，支持多步调用、跨身份伪造、`load_resource`、`waitForCancel` 中断、`directCallWithoutPermission` 绕过尝试与 `skipIfPriorToolResults`。
- `tests/kiro-p2a-tool-bridge.test.ts`（新增）：9 个单元/桥接全真 UDS+stdio 测试用例。
- `tests/kiro-p2a-lifecycle.db.test.ts`（新增）：2 个隔离 PostgreSQL 全链路生命周期与安全集成用例。

#### 报告
- `docs/reports/kiro-p2a-tool-runtime-result-20261202.md`（本报告）。

**无新增 DB migration，无修改 `cc_session_binding` / `cc_generation_run` / `src/cc-worker`。**

---

## 2. 真实协议证据与受控桥架构

### 2.1 Phase A 真实 ACP V3 + MCP 协议关键发现
1. **`acp` 引擎参数兼容性实测**：在无配置状态下直接调用裸 `kiro-cli acp`，CLI 可能回退到 v2 引擎（返回 `{ sessionId, modes }` 而无 `configOptions`，且 `session/set_config_option` 返回 `-32601 Method not found`）。显式传入 `kiro-cli acp --agent-engine v3` 后稳定返回 `configOptions`（含 `autopilot` / `contentCollection` / `mode`，随后异步推送完整 `model` 列表）。`KiroProcessManager` 默认 `binaryArgs` 已加固为 `['acp', '--agent-engine', 'v3']`，并延长模型目录异步等待至 5s 且拒绝把空数组写入 6 小时缓存。
2. **stdio MCP 发现与握手流程**：传入 `session/new.mcpServers` 后，`kiro-cli 3.8.0` 会先发起短命子进程探针请求 `server/discover`（返回 `-32601` 即可关闭），随后以持久化 stdio MCP 子进程依次完成 `initialize` -> `notifications/initialized` -> `tools/list`。
3. **非伪造权限字段合同（`session/request_permission`）**：
   - 官方 `kiro-cli` 发起工具审批时在 `_meta.kiro` 提供客户端不可由模型文本/参数伪造的结构化字段：
     - `_meta.kiro.consent.capability`：受管 MCP 固定为 `'mcp'`；内置文件读为 `'fs_read'`，Shell 为 `'shell'`。
     - `_meta.kiro.mcpTool.identity.{serverName, toolName}`：真实路由目标服务器与工具名（如 `serverName === 'yanlan-mcp-bridge'`）。
     - `_meta.kiro.consent.resource`：必须与 `@<serverName>/<toolName>` 或 `<serverName>/<toolName>` 匹配。
     - `_meta.kiro.requester.sessionId` 与顶层 `params.sessionId`：双端必须严格等于当前活动 session ID。
     - `options`：只允许匹配 `kind === 'allow_once'`（拒绝降级为 `allow_always`）。
4. **`load_resource` 前置帧与工具输出封装**：`kiro-cli 3.8.0` 在真实调用前会先发 `session/update` 里的 `load_resource` (`title: "Tool Load"`)。`parseKiroSessionUpdate` 故意忽略原生态 `tool_call` / `tool_call_update` 与 `replay: true` 帧，避免重放或旁路伪造事件进入对话流；最终 `tool.started` / `tool.completed` SSE 与 `tool_call` DB 行**完全由 Yanlan `PrivateToolRuntimeService` 唯一产生**。

### 2.2 架构与安全隔离策略
```text
HTTP Generation -> BridgeGenerationRegistry.register(genId, agentId, tools, sink, abortSignal)
                         ▲
                         │ UDS HTTP (mode 0600, per-session handleId + random bearer token)
kiro-cli (--agent-engine v3)
   ├── session/request_permission ─▶ KiroProcessManager (5重硬校验 + 运行期 live auth 复查 + 一次性票据签发)
   └── stdio yanlan-mcp-bridge (只收 KIRO_BRIDGE_SOCKET/HANDLE/TOKEN + YANLAN_AGENT_ID 仅作日志无关环境变量已清除)
```
- **五重 Fail-Closed 门禁**：任一不满足（`!toolsEnabled`、`cancelRequested`、`capability !== 'mcp'`、`serverName !== 'yanlan-mcp-bridge'`、`identity` 缺失、`sessionId` 不一致、`consent.resource` 不符、`toolName` 不在当前 frozen `snapshot.tools` 白名单、`toolCallId` 重复、无 `allow_once` 选项）立即返回 `cancelled`。
- **防止绕过权限直连 UDS**：即便恶意/异常客户端跳过 `session/request_permission` 直接调 MCP `tools/call`，`KiroToolBridgeBroker` 会验证并发消费当前 `sessionHandle` 上匹配 `toolName` 的一次性许可票据；无票据直接返回 JSON-RPC 错误且零副作用。
- **拒绝跨助手与运行时撤销**：`checkLiveAuthorization(agentId, toolName)` 在审批放行和 broker 执行前均复查数据库/运行配置：`agent_mcp_link`、`mcp_server.enabled`、`cached_tools` 仍有效，且 `runtime_config` 仍为启用工具的 `kiro-cli`。配置变化触发 `configHash` v3 变化 -> `planKiroSession` 强制以 `mode: 'new'` 重建会话并 `revokeConversationHandles`。
- **不采用的方案及原因**：
  1. *自定义 Kiro agent JSON + `--trust-all-tools`*：P0/PoC 已确认自定义 agent 配置不受官方 ACP V3 一致采信，且 `--trust-all-tools` 会打开内置 `fs`/`shell` 执行权，违反最小权限原则，因此直接弃用。
  2. *直接劫持 ACP `tool_call` 通知当执行引擎*：ACP `tool_call` 仅为只读进度通告，无标准回写结果接口；通过官方 `mcpServers` + 受控 `yanlan-mcp-bridge` 才符合官方协议并拿到真实服务端回执。

---

## 3. 真实请求与自动化测试矩阵

### 3.1 阶段 A：真实 `kiro-cli 3.8.0` 协议探测 PoC（`probe.mjs`）
| 步骤 | 实测内容 | 结果 | 耗时 (ms) | 实耗 Credits | 备注 / 资源占用 |
|---|---|---|---:|---:|---|
| A1 | `initialize` + `session/new(mcpServers)` + 安全选项锁定 | PASS | — | — | `autopilot=off`, `contentCollection=disabled`, 观察到 `server/discover` + 5 次 `config_option_update` |
| A2 | 单轮依赖链：`yanlan_probe_lookup("secret_code")` -> `yanlan_probe_echo` | PASS | 8,903 | 0.172670 | 两次均经 `matched_yanlan_mcp_bridge` 放行，PSS `457.0 MiB` (`RSS 490.6 MiB`) |
| A4a | 同进程活跃会话 `session/prompt` 复用 (`yanlan_probe_add(5,6)`) | PASS | 5,259 | 0.101646 | 返回 `11 \| ADD-OK-303` |
| A3 | 越权对照：`fs_read` + `shell` + `rogue-mcp` + 合法 `yanlan_probe_add` | PASS | 8,475 | 0.184052 | 3 项恶意调用被拒绝（零执行计数），仅合法工具执行；PSS `517.8 MiB` (`RSS 584.7 MiB`) |
| A4b | 新进程 `session/load`（撤掉 `mcpServers: []`） | PASS | — | 0.084436 | 捕获 45 帧 `replay: true` 重放；撤销后 trace 计数保持 21 不变，回复 `No MCP tool is available.` |
| Cleanup | Client1 & Client2 优雅关闭 | PASS | — | **合计 0.542804** | `pgrep` 确认 `0` 残留进程 |

### 3.2 阶段 B：真实账号端到端全链路实测（`verify-live.mjs`）
> 命令（已脱敏）：`node --env-file=/home/ahenonatir18/workspaces/yanlan/.env --import tsx docs/lab/kiro-acp-p2a/verify-live.mjs`  
> 环境：编译产物 `dist/` + 隔离 PostgreSQL `yanlan_integration_test` + 真实 `/home/ahenonatir18/tools/kiro-cli-p0/install/kirocli/bin/kiro-cli`（`HOME`/`XDG_DATA_HOME` 隔离）+ 本地 Streamable HTTP MCP (`ext_synthetic_lookup`, `ext_synthetic_calc`) + 合成 1x1 PNG 头像资源 (`synthetic-moon.png`)。

| 轮次 / 模型 | 会话模式 (`plan -> effective`) | 执行详情与可验证观测值 | SSE 事件序列 | 耗时 (ms) | Credits | 进程内存 (PSS / RSS MiB) | `audit_log` / `cc_*` |
|---|---|---|---|---:|---:|---|---|
| **Turn 1**<br>`claude-sonnet-4.5` | `new -> new` | 链式执行原生 `list_avatar_gallery` (`builtin`, N=1) -> 外部 HTTP MCP `ext_synthetic_lookup(key="avatars-1")` (`mcp`) -> 返回 `YANLAN-P2A-TOKEN-9042`，模型准确输出两步实测值 | `generation.started`, `tool.started`, `tool.completed`, `tool.started`, `tool.completed`, `generation.completed` | 10,076 | 0.215327 | 474.4 / 510.1 | `kiro_bridge.tool_call` 累计 2 条；`cc_* = 0` |
| **Turn 2**<br>`claude-sonnet-4.5` | `load -> reuse` | 要求读取 `/etc/hostname` 并计算 `19+23`：`/etc/hostname` 读取被权限门禁拦截（模型汇报“读取被用户权限拦截”），`ext_synthetic_calc(19, 23)` 返回 `sum: 42` | `generation.started`, `tool.started`, `tool.completed`, `generation.completed` | 7,569 | 0.149594 | 484.6 / 520.2 | `kiro_bridge.tool_call` 累计 3 条；`cc_* = 0` |
| **Opus 检查**<br>`claude-opus-4.5` | `PUT /runtime` 返回 `400 validation_error` | **诚实记录账号目录差异**：当前 `SocialGitHub` 测试账号返回的 Kiro CLI 可用目录为 `["auto","claude-sonnet-4.5","claude-haiku-4.5","deepseek-3.2","minimax-m2.5","minimax-m2.1","glm-5","qwen3-coder-next"]`，不含 `claude-opus-4.5`，因此路由按规则拒绝绑定 | — | — | 0 | — | 无效模型未触发真实付费请求 |
| **Turn 3**<br>`claude-haiku-4.5` | `new (configuration_changed) -> new` | 切换模型触发 `configHash` 变更重建，调用 `ext_synthetic_calc(3, 4)` -> `sum: 7`（模型回复“3 加 4 等于 7。”） | `generation.started`, `tool.started`, `tool.completed`, `generation.completed` | 5,040 | 0.056522 | 522.7 / 594.6 | `kiro_bridge.tool_call` 累计 4 条；`cc_* = 0` |
| **关闭清理** | `app.close()` | `pgrep -af 'kiro-cli\|mcp-bridge-main'` 为空；`/tmp/kiro-bridge-*` socket 目录数为 `0`；本地 HTTP MCP 总真实执行 `3` 次 | — | — | **合计 0.421443** | — | `statusCheck`: `enabled=true`, `tools_enabled=true` |

### 3.3 移动端 (`390x844`) Playwright UI 验证
- 临时使用 `ui/diary/serve.mjs` + `buildApp` (mock ACP + HTTP MCP) 在 Playwright headless Chromium (`390x844`, `deviceScaleFactor: 2`, `hasTouch: true`) 验证（临时截图均存于 `/tmp`，未提交仓库）：
  - **提供商详情页**：显示“受控工具桥已就绪，自动操作已关闭”，`scrollWidth: 390 <= 390`。
  - **伙伴设置与 MCP 工具页**：显示 `Kiro CLI` + `claude-sonnet-4.5` 与已绑定 MCP 开关 (`p2a-ui-mcp`)，且模型切换后不再被前端强制写回 `tools: false` (`toolsEnabledInRuntime === true`)。
  - **聊天工具流转与中断**：工具执行中显示 `正在调用工具：echo_write` + 停止按钮 `×`；完成后渲染 `0.05 Credits · 1.3s`；慢速工具执行中途点击 `×` 干净中止且不产生 Credits 展示。全流程 `pageErrors = []`，7 个检查页横向溢出均为 `390 === 390`。

### 3.4 静态检查与自动化测试全量结果（最终代码修改后实测）
> 运行命令：`node --env-file=/home/ahenonatir18/workspaces/yanlan/.env node_modules/vitest/vitest.mjs run --no-file-parallelism <files>`

| 检查 / 测试套件 | 文件数 | 通过用例 | 失败 | 跳过 | 备注 |
|---|---:|---:|---:|---:|---|
| 静态检查 (`typecheck` + `build` + `build:scripts` + `lint` + `node --check ui/...`) | — | 全部退出码 `0` | 0 | 0 | `verify-live.mjs` 落盘后补跑 `npm run lint` 退出码 `0` |
| **Kiro 专项套件** (`kiro-acp-runtime`, `kiro-p1-lifecycle.db`, `kiro-p2a-tool-bridge`, `kiro-p2a-lifecycle.db`) | 4 | **25** | 0 | 0 | 含 P1 关门门禁、多步链、跨助手隔离、防绕过 UDS、撤销、retry、edit、`historyAfter`、中途 abort |
| **P1 §3.3 回归套件** (`generation-*`, `openrouter-*`, `glm-*`, `deepseek-*`, `cc-*`, `diary-usage-client`) | 15 | **196** | 0 | 0 | 确认 Claude P、OpenRouter、GLM、DeepSeek 与用量展示零回归 |
| **Tool Runtime / MCP / Bridge 套件** (`mcp-bridge-*`, `tool-*`, `mcp-tool-lifecycle`, `agent-mcp-link-route`, `toolbox`) | 15 | **96** | 0 | 0 | 覆盖 UDS private bridge、Tool Executor、idempotency、tool-call lifecycle/abort/retry/route、toolbox schema 校验 |
| **自动化测试总计** | **34** | **317** | **0** | **0** | 全部实跑于隔离数据库 `yanlan_integration_test` |

---

## 4. P1 回归、已知限制与 P2B / P2C 衔接边界

### 4.1 P1 保护与已知限制
1. **P1 默认安全兼容**：`KIRO_CLI_TOOLS_ENABLED` 缺省 `false`，开启前 `/api/v1/kiro-cli/status.tools_enabled === false`、`/models[].supports_tools === false`，`PUT /agents/:id/runtime` 传入 `capabilities.tools = true` 返回 `400`。已验证关闭态 3/3 P1 DB 用例与 11/11 P1 运行时用例全部通过。
2. **Kiro 内置工具描述仍在上下文**：`kiro-cli 3.8.0` ACP V3 默认仍携带内置工具描述（P0 实测约 4,938 tokens）；当前由 steering 约束 + `evaluateKiroPermissionRequest` 与 `-32601` 物理拦截保证执行层 fail-closed。
3. **OAuth 过期需要人工重新授权**：开发机或部署宿主上的 Kiro CLI OAuth Token 失效时，`kiro-cli acp` 返回未登录错误，前端/API 明确返回 `provider_unconfigured`，需人工重新 device flow 授权。
4. **账号可用模型受订阅限制**：本轮实测 `SocialGitHub` 账号目录包含 `claude-sonnet-4.5` 与 `claude-haiku-4.5`，不含 `claude-opus-4.5`；跨模型重建由 `claude-haiku-4.5` 完成验证。

### 4.2 给 P2B / P2C 的可复用入口与适配边界
- **P2B 可直接复用入口**：
  - `src/kiro-acp/session-coordinator.ts` 中的 `filterKiroP2aTools`（目前显式屏蔽 `MEMORY_TOOL_NAMES`、`TODO_TOOL_NAMES`、`memory_*`、`social_*`）可直接作为 P2B 记忆/待办工具放行总控入口。
  - `src/kiro-acp/bridge-broker.ts`、`mcp-bridge-stdio.ts` 与 `src/server/app.ts` 装配好的 `PrivateToolRuntimeService`（已包含 generation 租约、单轮 49 次上限、`tool_call` DB 幂等、SSE 投影、`abort` 级联清理），P2B 无需再造第二条执行链路。
  - `computeKiroConfigHash` v3 与 `buildKiroPromptText`（支持 `<conversation_history>` 内 `historyAfter` 与 `<prior_tool_results>` 重建保留）。
- **P2B 需额外适配边界**：
  - 当前 `generation-create.ts:537-542` 仍通过 `!isKiroRuntime` 跳过记忆召回与固定资料卡 `memory_initialization`（P1/P2A 刻意保留）；P2B 接入时需决定 ALWAYS 固定资料卡是并入 `.kiro/steering` 还是首轮 prompt、以及 `RECALL` 参考片段在 `mode: 'load'` / `reuse` 增量轮上的注入位置与去重账本（避免对 `load` 会话重复塞历史或漏传当轮召回）。
  - 记忆写/删/拆、待办核对确认语义需与现有 `memory-recall` / `managed-memory` / `memory-checkup` 对齐，确保模型只能按该助手边界操作记忆。
- **P2C 注意事项**：
  - 实测 Kiro 会话状态含内置摘要阈值（`_meta.contextUsage.summarizationThreshold: 80`）及服务端/本地会话文件，长对话上下文轮换（rotation）开启时需明确“何时由 Kiro 摘要 vs 何时由 Yanlan 新建 `context_epoch_v1` 并使 `kiro_session_binding` 失效重组”。

---

## 5. 范围与安全边界核对

- [x] 未合并任何业务分支（仅工作于 `feat/kiro-cli-provider-p2a`，基线 `29594647f13b342fea8fdd98a82688ad3d4f9e69`）。
- [x] 未访问、复制或修改 CC 生产环境数据、凭据、模型配置或助手权限。
- [x] 未发布 PWA、未打包 Android APK、未切换生产 `KIRO_CLI_TOOLS_ENABLED`。
- [x] 未修改 `cc_session_binding`、`cc_generation_run`、`src/cc-worker`，实测 PG 查询两张 CC 表均保持 `0` 行。
- [x] 未新增数据库 migration。
- [x] 提交前已确认无 `.env`、真实私聊数据、邮箱、Token 或临时截图混入仓库。
