# Kiro CLI P0 隔离实验与 Credits 契约报告

实验日期：2026-12-01 UTC · 对应任务书：[A+B 联合任务书](../tasks/kiro-p0-and-cc-maintenance-20261201.md) · 前序预研：[Kiro CLI 接入预研与容量审计](kiro-cli-provider-feasibility-20261201.md)  
代码基线：`fea6c86c2f855d4623e145edb8b16a2ca3ecb285`（未修改任何 Yanlan 正式业务代码、schema、UI 或发布产物）  
证据标注：`[实测]` 本轮在 `yanlandev` 隔离目录实测；`[官方]` 2026-12-01 访问官方发布/文档/条款；`[模拟]` 独立 Mock ACP V3 服务验证；`[代码]` 基线源码核对；`[待测]` 需许可与账号持有人授权后执行。

## 执行摘要与结论

- **综合判定：`CONDITIONAL GO`（仅限后续获批后的认证 P0 验证）；当前 `NO-GO` 进入 Yanlan 正式接入开发或生产部署。**
- **B1（隔离安装与许可）**：已在 `yanlandev` 隔离目录完成官方 Linux `kiro-cli 3.8.0` 安装与 SHA-256 校验，零侵入现有工作区与登录态。`[官方]` 条款仍仅列出 IDE、CLI、Web/App、ACP IDE 与软件开发自动化，明确禁止通过第三方 harness 绕开原生接口；且 `[实测]` 日志显示未识别 `clientInfo.name` 时 V3 引擎会回退推断为 `kiro-ide`。**未擅自登录或发送付费模型请求**，已拟定官方支持询问草稿（§1.3）。
- **B2（ACP V3 实测与资源）**：完成真实 `kiro-cli 3.8.0` 离线握手、V3  launch 参数校验、`--auth-method=client` V3 KAS 引擎探针及 1/2 路并发资源实测（`[实测]`），并完成 9 项 Mock V3 状态机/取消/回放/工具/崩溃测试（`[模拟]`）。关键新发现：**V3 首次启动会在 `XDG_DATA_HOME` 解包内嵌 `node` 与 `kas`（+`312.8 MiB`）**，单个空闲 V3 引擎进程组即占 **RSS `393.5 MiB` / PSS `387.1 MiB`（cgroup 峰值 `325.4 MiB`）**，2 路并发达 **RSS `789.9 MiB` / PSS `698.5 MiB`**。
- **B3（Credits 契约）**：已按“Kiro 以真实 Credits + 耗时替代普通 token 展示、其余提供商不变”定稿最小增量数据契约、去重与缺失保留 `null` 规则，并保留缓存只观察边界。**真实 `claude-sonnet-4.5` / `claude-opus-4.5` 流式调用与真实 Credits 帧因缺少许可确认与账号持有人 device flow 登录而标记 `[待测]`**。
- **B4（下轮接入依据）**：已核对 `fea6c86` 真实源码行号，给出独立 adapter、PR #69 长对话保护、功能隔离矩阵、分阶段方案及结合任务 A 维护后 CC 余量的主机选型结论。

---

## 1. B1：官方安装实测、磁盘与许可审查

### 1.1 隔离安装与卸载信息（`[实测]` / `[官方]`）

- **发行版核验**：从官方 `stable/latest/manifest.json` 核定候选版本为 **`3.8.0`**（`kirocli-x86_64-linux.tar.gz`，`142,294,678 B` / `135.7 MiB`），SHA-256 校验值 `cc29d30feb327c05b87f92abdc71396125936e97a00c36f734e26252a3a5178c` 验证通过。
- **隔离路径**：部署于 `yanlandev` 专用非 root 目录 `~/tools/kiro-cli-p0/`（含独立 `home`、`config`、`data`、`state`、`cache`、`workspace`，状态目录权限 `0700`），未运行修改 `~/.local/bin` 或 shell 配置的 `install.sh`。
- **二进制与动态依赖**：`BUILD_DATE=2026-11-28T18:16:55.174889+00:00`、`BUILD_HASH=a80c54e144f863d82bd83d3e6729a47b054344b8`、`kiro-cli --version` 输出 `kiro-cli 3.8.0`；`ldd` 仅依赖系统 `libgcc_s.so.1`、`libm.so.6`、`libc.so.6`、`ld-linux-x86-64.so.2`。`whoami` 返回 `Not logged in`。
- **磁盘占用实测（关键增量发现）**：
  - 安装压缩包（解包后可删）：`142,302,810 B`（`135.7 MiB`）
  - 主二进制 `kiro-cli`：`217,897,529 B`（`207.8 MiB`）
  - **首次启动 V3 引擎后 `XDG_DATA_HOME/kiro-cli/` 自动解包内容**：`327,945,412 B`（`312.8 MiB`，含内嵌 `node` 运行时、`kas/3.8.0-.../node_modules` 及 `data.sqlite3`）
  - 运行态合计（不含压缩包）：**`~520.5 MiB`**；若为多账号隔离多个 `XDG_DATA_HOME`，每个隔离目录额外消耗约 `312.8 MiB`（除非将 `kas`/`node` 只读共享）。
- **默认配置与关闭自更新**：`settings list --format json` 初始为空 `{}`。依据 `[官方]` 设置文档，正式隔离 profile 应显式关闭自更新与遥测：`app.disableAutoupdates = true`、`chat.enableAutoAgentUpgrade = false`、`telemetry.enabled = false`、`chat.enableKnowledge = false`。
- **清理方式**：因全程未写入系统目录或全局用户配置，执行 `rm -rf ~/tools/kiro-cli-p0` 即可完全移除。

### 1.2 现行许可与场景合规审查（`[官方]` + `[实测]`）

1. **官方 FAQ 边界（`[官方]` `https://kiro.dev/cli/`）**：明确列举适用范围包括 `Kiro IDE, Kiro CLI, Kiro Web, Kiro for iOS and Android apps, Kiro Crew, ACP compatible IDEs, and automation in software development (ex: reviews during CI/CD)`，并明确声明：
   > *"Use through third-party automation harnesses (such as OpenClaw) that route requests outside of Kiro's native interfaces is not permitted."*
2. **数据留存与条款（`[官方]` AWS Service Terms §50 / Kiro 文档）**：个人社交登录 / AWS Builder ID 遵循标准个人条款与内容用于服务改进的默认规则（除非适用可验证的 opt-out 或合规企业订阅如受控 IAM Identity Center 企业计划）。
3. **客户端归因实测风险（`[实测]`）**：在 `--auth-method=client` 离线启动真实 V3 KAS 引擎时，若 `initialize` 传入自定义 `clientInfo.name`（如 `"probe"`），`kiro.log` 记录：
   `[KiroAgent] Unrecognized clientInfo.name; behavioral client inferred from environment {"reportedClientName":"probe","inferredClient":"kiro-ide"}`。
   这表明官方 V3 运行时默认按 IDE 场景归因；若将 `kiro-cli acp` 用作 **Yanlan 私人长期聊天、服务端常驻 worker 与后台唤醒**，属于非 IDE 个人聊天代理，**在未取得 AWS/Kiro 书面确认前存在明确条款冲突风险**。

### 1.3 官方支持许可询问草稿（待用户发送）

> **Subject:** Licensing & Acceptable Use Confirmation Request: Using `kiro-cli acp` for a Private Single-User Personal Assistant / Chat Server
>
> Hello AWS / Kiro Support Team,
>
> I am an existing Kiro subscriber evaluating whether Kiro CLI (`kiro-cli acp --agent-engine=v3` via standard stdio JSON-RPC 2.0) is permitted under the AWS Service Terms and Kiro subscription FAQ for a **private, self-hosted personal assistant web/mobile app (single account holder, non-commercial, non-shared credentials)**:
> 1. **Use case:** General long-term personal conversation, memory recall, and user-initiated or scheduled assistant check-ins (not strictly an IDE or CI/CD coding workflow).
> 2. **Architecture:** A dedicated backend service on my own VPS spawns the unmodified official `kiro-cli acp --agent-engine=v3` binary using my own device-flow login (no credential sharing, no token extraction, no external proxy bypassing).
> 3. **Questions:**
>    - Is this non-IDE personal chat / assistant integration via official `kiro-cli acp` permitted under Kiro Pro / Pro+ / Builder ID vs. IAM Identity Center plans, or does it fall under the prohibited "third-party automation harness" clause?
>    - If permitted, which subscription tier and region provide non-training / zero-retention guarantees for personal conversations?
>    - Are background/scheduled turns (e.g., periodic assistant reminders initiated on behalf of the single authenticated user) allowed?
>
> Thank you for confirming whether this use case is approved (`GO`) or not permitted (`NO-GO`).

---

## 2. B2：ACP V3 实验、资源测量与 4.5 模型核查

独立实验工具已交付于 [docs/lab/kiro-acp-p0/README.md](../lab/kiro-acp-p0/README.md)（包含 [harness.mjs](../lab/kiro-acp-p0/harness.mjs) 与 [mock-acp-v3-server.mjs](../lab/kiro-acp-p0/mock-acp-v3-server.mjs)），支持 `--mode real-offline`、`--mode mock-v3` 与受门禁的 `--mode real-live`。

### 2.1 真实离线 ACP V3 握手与参数行为（`[实测]`）

1. **V3 参数约束验证**：执行 `kiro-cli acp --agent-engine=v3 --model claude-sonnet-4.5` 立即失败（退出码 `2`），输出：`error: the following arguments are not supported with --agent-engine=v3: --model`，证实 V3 必须走会话后 `session/set_config_option`。
2. **未登录态 `--auth-method=cli`（默认）**：
   - `initialize` 返回 `protocolVersion: 1`、`agentInfo: { name: "Kiro CLI Agent", version: "3.8.0" }`、`authMethods: [{ id: "kiro-login", ... }]`，但 `agentCapabilities` **全部为占位假值**（`loadSession: false`、`promptCapabilities` 全 `false`、`sessionCapabilities: {}`）。
   - 随后发送 `session/new` 返回 JSON-RPC 错误 `-32000`：`Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run 'kiro-cli login' first. Then reconnect to start the Kiro agent.`
   - **架构含义**：CLI 登录完成后**必须重连进程并重新执行 `initialize`**，不能复用登录前握手缓存的能力表。
3. **真实 V3 KAS 引擎能力探测（`--auth-method=client`，零凭据离线 `[实测]`）**：
   - `initialize` 首次真实拉起内嵌 `node` KAS 子进程，耗时 **`2,252.02 ms`**（第 2 路并发 **`2,769.12 ms`**）。
   - 实测通告的能力矩阵：
     - `loadSession: true`、`strictSessionLoad: true`、`replayMarking: true`（证实 `_meta.kiro.replay` 支持）
     - `promptCapabilities`: `{ "image": true, "embeddedContext": true }`（未通告 `audio`）
     - `mcpCapabilities`: `{ "http": true, "sse": true }`
     - `sessionCapabilities`: `{ "list": {}, "close": {}, "delete": {}, "fork": { "_meta": { "kiro": { "messageId": true } } } }` — **未通告标准 ACP `systemPrompt` capability**
     - `_meta.kiro`: `autoCompactionThreshold: { "min": 0, "max": 80, "default": 80 }`、`modelFallbackReporting: true`（模型被回退时会显式上报）、`extensionMethods` 包含 `_kiro/memory/*`、`_kiro/session/compact`、`_kiro/session/delete`、`_kiro/session/recap` 等。
   - 传递空 `clientCapabilities: {}` 后，日志 `[KiroAgent] Resolved capabilities` 确认 `fsReadTextFile`、`fsWriteTextFile`、`terminal`、`secretStorage` 等**全部为 `false`**。

### 2.2 `yanlandev` 资源占用与释放实测（`[实测]`，cgroup v2）

| 场景（3.8.0 真实二进制） | 进程树 | Initialize 耗时 | RSS 总计 | PSS 总计 | cgroup `memory.peak` | 退出后残留进程 |
|---|---|---:|---:|---:|---:|---:|
| 未登录壳（1 路空闲） | 1 进程 (`kiro-cli`, 23 线程) | 21.08–31.03 ms | 62.5–62.8 MiB | 60.1–60.5 MiB | 50.7 MiB (`53,182,464 B`) | 0 |
| 未登录壳（2 路并发空闲） | 2 进程 | 38.49 ms (第2路) | 125.0 MiB | 98.2 MiB | — | 0 |
| **真实 V3 KAS 引擎（1 路空闲）** | **2 进程 (`kiro-cli` 35t + `node` 11t)** | **2,252.02 ms** | **393.5 MiB (`402,904 KiB`)** | **387.1 MiB (`396,402 KiB`)** | **325.4 MiB (`341,237,760 B`)** | **0**（`67.8 ms` 正常退出 0） |
| **真实 V3 KAS 引擎（2 路并发空闲）** | **4 进程 (2×`kiro-cli` + 2×`node`)** | **2,769.12 ms (第2路)** | **789.9 MiB (`808,852 KiB`)** | **698.5 MiB (`715,301 KiB`)** | **641.1 MiB (`672,247,808 B`)** | **0**（`65.7 ms` 正常退出 0） |

- **磁盘增量**：在 KAS 首次解包后，二次启停 2 路 V3 引擎的磁盘增量仅 `11,507 B`（日志文件与 SQLite 元数据）。
- **未测负载**：受未登录限制，**活跃流式推理、长上下文与工具调用期间的峰值 RSS/PSS 与 TTFT 为 `[待测]`**（已知仅空闲态单个 V3 KAS 进程组即占 ~387 MiB PSS，显着高于单纯 CLI 壳进程）。

### 2.3 Mock V3 全套验证（`[模拟]`）与 4.5 模型待测矩阵（`[官方]` / `[待测]`）

- `node docs/lab/kiro-acp-p0/harness.mjs --mode mock-v3` **9/9 全部通过**：覆盖 V3 初始化、Sonnet 4.5 多轮续聊、非法模型显式报错（不静默 fallback）、Opus 4.5 独立 session 隔离、`session/load` 过滤 `_meta.kiro.replay=true`、`synthetic_echo` `allow_once` 放行与未授权 `bash_exec` 拒绝、`session/cancel`、`refusal` / `max_tokens`、缺省 Credits 保持 `null` 以及中途进程崩溃后不自动重发。
- **4.5 模型验证状态**：`[官方]` `available-models` 文档列有 `Claude Sonnet 4.5`（对应标识 `claude-sonnet-4.5` / `claude-sonnet-45`）与 `Claude Opus 4.5`（`claude-opus-4.5` / `claude-opus-45`）。因账号未登录且许可未确认，**该账号 ACP `configOptions` 实际可选列表、Sonnet 4.5（第一优先）与 Opus 4.5（第二优先）真实流式回合、steering/系统角色优先级与自动压缩边界均为 `[待测]`**。已备妥 `harness.mjs --mode real-live --confirm-authorized-account` 脚本供获批后直接运行。

---

## 3. B3：Credits 为主的最小计量契约与缓存观察

### 3.1 契约设计（不迁移 DB，不改 UI）

按用户已确认需求：**Kiro 消息底部仅以真实本轮 Credits 替换普通 token 三元组并保留耗时（例：`0.42 Credits · 3.2s`，缺失时显示 `Credits 未提供 · 3.2s`）；其他提供商（OpenRouter / GLM / DeepSeek / Claude P 等）完全保持 [reply-usage.js](../../ui/reply-usage.js#L7-L8) 原貌**。

| 字段（后端 DTO / 未来增量表列） | 类型与可空性 | Kiro V3 来源与规则 | 现有 Provider 兼容 |
|---|---|---|---|
| `provider` | `string \| null` | `'kiro-cli'`（仅标识来源） | 现有不变或为各自标识 |
| `credits` | `string \| null`（定点十进制字符串） | 取自经验证的 `turn_completion.promptTurnSummaries` 逐轮求和或单轮快照；**缺值存 `null`，绝不写入 `cost_amount`/`cost_currency`，绝不反推 token 或人民币/美元** | `null` |
| `runtime_elapsed_ms` | `number \| null`（整数 ms） | 优先官方 `turn_completion.elapsedMs`，缺省可用本地可信 wall 耗时并标明来源 | 可选 |
| `context_usage_percent` | `number \| null` | 仅取 `session_info_update` (`kind="context_usage"`) `usagePercentage` 快照，覆盖不累加 | `null` |
| `usage_provenance` | `object \| null` | 记录 `{ cliVersion, source, granularity: "turn" \| "cumulative_diff" \| "unknown", replayIgnored: true }` | `null` |
| `input_tokens` / `output_tokens` / `cache_read_tokens` / `cache_creation_tokens` / `reasoning_tokens` / `total_tokens` | `number \| null` | 官方 ACP V3 若实返回真实分项则记录；**未提供一律 `null`** | 保持现有 [schema](../../src/db/schema/index.ts#L261-L281) 与 [toUsageDto](../../src/routes/generation.ts#L102-L117) 不变 |

### 3.2 归并、去重与缓存边界

1. **重放与多工具去重**：`session/load` 产生的 `_meta.kiro.replay=true` 帧一律只读不入账；同一 `generation + attempt + session + turnId` 内 `promptTurnSummaries` 取终态 `turn_completion` 单次快照，不与工具子事件重复叠加。
2. **取消 / 失败 / 未知**：`cancelled` 或进程断开未收到明确 `turn_completion` 时，`credits` 保持 `null`（UI 展示 `Credits 未提供`）；若仅有账号累计余额变化，禁止在多并发或跨 session 场景反推归因。
3. **异步迟到更新**：late usage 仅能按唯一 `generationId` 做单调 `upsert` 并触发 `syncNotifier.bump()`，不改写消息终态。
4. **缓存只做观察**：`[官方]` 计费说明指出 Kiro 自行利用上游 prompt caching，公开 ACP V3 未承诺 `cache_read`/`cache_write` 或 TTL。实测若未返回缓存 token，直接记 `unknown`，不显示命中率，不为取缓存字段逆向本地会话或私有 API。

### 3.3 脱敏帧样例

**真实离线握手帧（`[实测]`，经 `--auth-method=client` 脱敏记录）：**

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true,"embeddedContext":true},"mcpCapabilities":{"http":true,"sse":true},"sessionCapabilities":{"list":{},"close":{},"delete":{},"fork":{"_meta":{"kiro":{"messageId":true}}}},"_meta":{"kiro":{"strictSessionLoad":true,"replayMarking":true,"autoCompactionThreshold":{"min":0,"max":80,"default":80},"modelFallbackReporting":true}}},"authMethods":[{"id":"aws-builder-id","name":"AWS Builder ID"},{"id":"aws-iam-identity-center","name":"AWS IAM Identity Center"}]}}
```

**Credits 计量与上下文快照帧（`[模拟]`，来自 `mock-acp-v3-server.mjs`，真实字段结构待认证后实抓对齐）：**

```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_synthetic","update":{"sessionUpdate":"session_info_update"},"_meta":{"kiro":{"kind":"context_usage","usagePercentage":7}}}}
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess_synthetic","update":{"sessionUpdate":"session_info_update"},"_meta":{"kiro":{"kind":"turn_completion","elapsedMs":185,"status":"end_turn","promptTurnSummaries":[{"turnId":"turn_2","model":"claude-sonnet-4.5","credits":0.12,"unit":"credit"}]}}}}
```

---

## 4. B4：下一轮正式开发依据与部署选型（不写正式代码）

### 4.1 基线路径核对与最小改动面（`[代码]`）

| 层次 | 已核对基线文件与行号 | 最小改动与复用/隔离策略 |
|---|---|---|
| Provider 与连接 | [provider-connection-secret.ts](../../src/secret/provider-connection-secret.ts#L20)、[generation-create.ts](../../src/chat/generation-create.ts#L824)、[schema/index.ts](../../src/db/schema/index.ts#L284-L303) | 新增受管连接标识 `kiro-cli`（独立于 HTTP API key 加密连接分支），只存配置与认证状态引用，不走 `/models` URL 探测 |
| 运行时与会话协调 | [interface.ts](../../src/runtime/interface.ts#L35)、[registry.ts](../../src/runtime/registry.ts#L26)、[session-coordinator.ts](../../src/cc-worker/session-coordinator.ts#L19-L94) | 实现独立 `KiroAcpRuntime` 符合 `ChatRuntime` 接口。**复用**“配置指纹变更即使旧绑定失效、CAS 租约、收敛日志”设计模式；**严格隔离**独立进程池、账号目录与绑定表，不共享 Claude P 会话或 CLI flags |
| 上下文与 PR #69 保护 | [assembler.ts](../../src/context/assembler.ts#L63)、[history.ts](../../src/context/history.ts#L147)、[generation.ts](../../src/repository/generation.ts#L101) | 延续 PR #69 的冻结消息与轻量投影：稳态续聊仅当游标、epoch 与有效编辑版本完全一致时走有界 delta；编辑/重生成/配置变更时走有界快照新会话（因 V3 未通告 `systemPrompt` capability，系统角色与四张固定资料隔离注入方式必须先经实测验收） |
| 流式、用量与客户端 | [lifecycle.ts](../../src/chat/lifecycle.ts#L179-L201)、[generation-usage.ts](../../src/repository/generation-usage.ts#L13)、[generation.ts](../../src/routes/generation.ts#L102)、[message.ts](../../src/repository/message.ts#L210-L240)、[reply-usage.js](../../ui/reply-usage.js#L14-L47) | `generation_usage` 与 `usageForMessages` / `toUsageDto` 做可空增量扩展；`reply-usage.js` 仅对 `usage?.provider === 'kiro-cli'` 切换为 Credits 展示，其余提供商零变动 |
| 能力与工具门禁 | [capabilities.ts](../../src/chat/capabilities.ts#L29)、[mcp-bridge/service.ts](../../src/mcp-bridge/service.ts#L46) | 首版文本限定（`audio: false`，`image` 需单独验收）；内置 fs/shell 工具通过空 `clientCapabilities` + `session/request_permission` fail-closed 永久禁用 |

### 4.2 功能准入矩阵与分阶段计划

| 功能域 | P1 首版（封闭文本试运行） | P2+ 后续（需额外验收） | 放行硬门禁 |
|---|---|---|---|
| 普通文本流聊、取消、Sonnet 4.5 选择 | **纳入** | 扩展 Opus 4.5 等 | 书面许可 + 真实 Sonnet 4.5 + Credits 实测通过 |
| 系统角色、ALWAYS 与 3 个固定资料卡 | **仅在角色忠实性验证通过后纳入** | 动态 recall 去重 | 若 Steering/首条消息无法稳定压制用户相反指令，**阻断正式私人聊天** |
| 记忆写入 / 每日整理 / 自动轮换 | **禁用**（沿用现有 Provider） | P2 独立工具桥接 | Kiro 自管 compact 与记忆扩展必须关闭/隔离 |
| MCP 工具调用 | **禁用** | 受控 stdio bridge + `allow_once` | 证明 `toolCallId` 精确关联且不触发内置工具 |
| 主动唤醒 / 共读后台 / 通话 / 附件 / 功能模型 | **禁用**（服务端校验拒绝） | 独立后台限流与媒体验收 | 需确认后台代请求许可与独立配额预算 |

- **建议阶段**：`P0-Auth`（取得官方许可 + 账号持有人 device login 后跑 `harness.mjs --mode real-live` 验证 Sonnet 4.5、Credits 真实帧与系统角色优先级）→ `P1`（独立 `KiroAcpRuntime` + 文本流 + 取消 + Credits 增量列）→ `P2`（历史编辑/轮换绑定 + 受控 MCP 桥接）→ `P3`（PWA / APK footer 与连接卡 UI）→ `P4`（灰度放量）。
- **回归与回退**：在隔离 PG 跑 `generation-create`、SSE 终态、`usageForMessages`、`ChatRuntime` mock ACP 与既有 provider 回归；回退时只需关闭 `kiro-cli` provider 开关并停止 Kiro worker 进程，PostgreSQL 增量可空列对旧版本代码完全向后兼容，历史记录保留可读。

### 4.3 主机部署决策（基于任务 A 与任务 B 实测数据）

- **现状量化对比**：
  - **CC 生产机（任务 A 维护后 `[实测]`）**：根盘可用已从 `13.60 GiB` 恢复至 **`30.56 GiB`**（69%），但主机内存仅 `7,941 MiB`，7 日低点可用内存约 **`5.60 GiB`**（当前 `6,173 MiB`，且存在 `886 MiB` swap 使用及 `PostgreSQL + 独立 Claude P Worker + PDF + 预览服务` 共存），同时**尚缺异地备份副本**。
  - **Kiro CLI 3.8.0 实测开销（`[实测]`）**：单个空闲 V3 KAS 进程组即占 **~387 MiB PSS / ~394 MiB RSS**，2 路并发空闲即占 **~699 MiB PSS / ~790 MiB RSS**，运行磁盘含解包 KAS 为 **`~520.5 MiB`**，且活跃生成期的峰值尚未测得。
- **决策建议**：
  1. **下一阶段认证 P0 与 P1 联调**：继续在 **`yanlandev`**（可用内存 ~14 GiB、空闲充分）完成全部真实调用与活跃峰值测试，**严禁在许可与异地备份未就绪前在 CC 安装 Kiro CLI**。
  2. **生产落地选型**：若后续获批且单实例活跃峰值实测 `<= 1.0 GiB`，CC 在完成异地备份后最多仅可评估 **1 路按需启动、空闲即回收的受限 `MemoryMax` 独立 systemd 单元**（单并发）；若需多会话常驻、≥ 2 路并发或峰值超 `1.0 GiB`，**必须部署在独立 worker 主机**，以保护 CC 上主 PostgreSQL 与现有 Claude P Worker 的内存安全余量。

---

## 5. 已知阻塞与下一步清单

1. **许可确认阻塞（最大外部前提）**：待向 AWS/Kiro 提交 §1.3 询问并确认非 IDE 私人长期聊天及后台唤醒是否合规。
2. **认证与真实模型/Credits 待测**：需账号持有人在 `yanlandev` 隔离环境手动执行 device-flow `kiro-cli login`（仅限已授权测试），随后运行 `node docs/lab/kiro-acp-p0/harness.mjs --mode real-live --confirm-authorized-account`，补齐 `claude-sonnet-4.5` / `claude-opus-4.5` 真实流式输出、真实 `turn_completion` / `promptTurnSummaries` Credits 帧、系统提示/steering 优先级及活跃峰值内存数据。
