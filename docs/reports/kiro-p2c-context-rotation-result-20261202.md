# Yanlan Kiro CLI P2C 开发与整合验收报告（2026-12-02）

- **仓库 / 分支**：`maocomet/yanlan` · `feat/kiro-cli-provider-p2c`
- **基准提交（P2C 任务书基线）**：`242e3bf7b35365afda1cf8d6c2c698ea84737041`（任务书：[docs/tasks/kiro-p2c-context-rotation-20261202.md](../tasks/kiro-p2c-context-rotation-20261202.md)）
- **阶段二整合对比基线（§4.2 Parity Reference）**：`29594647f13b342fea8fdd98a82688ad3d4f9e69`（`yanlan-phase2-merge`）
- **验证环境**：`yanlandev` 本地隔离开发机（临时 PostgreSQL 16 `127.0.0.1:55432`、`kiro-cli 3.8.0`、Playwright Chromium Mobile）；**全程未连接 CC 生产服务器（未执行 `ssh cc` / 未触碰生产数据），未修改 `src/cc-worker/`、`cc_*` 表结构及任何数据库迁移。**

---

## 1. 总体交付结论（Verdict）

| 发布形态 | 结论 | 说明 |
|---|---|---|
| **默认关闭轮换门控发布（`KIRO_CLI_ROTATION_ENABLED=false`）** | **GO** | Kiro 主对话、受控 MCP 工具桥、原生/受管记忆、ACP compaction 感知与 `session/load` 空回放容错重连全部经真实 `kiro-cli 3.8.0` 与 Vitest/Playwright 验证；轮换入口默认 fail-closed，P2C 修改未引入任何跨提供商或 `cc_*` 回归。 |
| **开启 Kiro 自动/手动上下文轮换（`KIRO_CLI_ROTATION_ENABLED=true`）** | **CONDITIONAL GO** | 代码闭环、Mock 全场景与真实 `kiro-cli 3.8.0`（手动轮换、自动阈值触发、午夜占位、Checkup Worker 受限角色与跨 Epoch 召回边界/去重重置）均实测通过；**条件限制**：(1) 开发机未配置生产付费模型凭据，外置付费 Reviewer / Embedding 与真实 OpenRouter/GLM/DeepSeek 仅完成 Fake/PG 测试、未做付费外网真调；(2) 开发机 `kiro-cli` 目录 `claude-opus-4.5` 不可用，真实实测覆盖 `claude-sonnet-4.5` 与 `claude-haiku-4.5`；(3) 建议开启前确认单实例 `MemoryMax=1536M` 与灰度开关观察窗口。 |

---

## 2. 本次 P2C 核心改动总览（C1 / C2 / C3）

### 2.1 C1：ACP Compaction 感知、空回放容错与召回边界
- **真实 CLI 协议探针实证（`kiro-cli 3.8.0`）**：
  - `session/load` 传入不存在的会话 ID 时，`kiro-cli 3.8.0` **不会返回 JSON-RPC `-32001/-32002` 错误**，而是静默新建并返回 `_meta.kiro.loadTiming.counts.events = 0`、`replayCount = 0` 的空白会话。
  - 上下文超过 `summarizationThreshold = 80%` 时，ACP 流式 `session/update` 触发 `_meta.kiro.kind = "summarization_started"` 与 `"summarization_completed"`（附带结构化 `conversationSummary`），随后 `context_usage.usagePercentage` 由 `80.97%` 骤降至 `20% -> 5.0155% -> 5.0325%`。
  - 重载已压缩会话时，`session/load` 正常回放 `58` 条历史事件并保留核心指令与记忆验证码。
- **工程实现**：
  - [src/kiro-acp/protocol.ts](../../src/kiro-acp/protocol.ts)、[src/kiro-acp/process-manager.ts](../../src/kiro-acp/process-manager.ts)、[src/kiro-acp/runtime.ts](../../src/kiro-acp/runtime.ts)、[src/kiro-acp/session-coordinator.ts](../../src/kiro-acp/session-coordinator.ts)：
    - 识别 `summarization_started` / `summarization_completed` 并记录精确压缩时间与 `compactedAt`、`nativeContextVisibility` 状态；
    - 为 `session/load` 增加 `replayCount === 0`（无真实事件回放）防呆失效与强制 `mode: 'new'` 历史重建回退；
    - 修复中断/异常场景下 `invalidateSession` 联动，避免已失效会话继续上报过期 `context_usage_percent`。
  - [src/context/native-recall.ts](../../src/context/native-recall.ts)、[src/context/recall-epoch-ledger.ts](../../src/context/recall-epoch-ledger.ts)、[src/context/budget.ts](../../src/context/budget.ts)：
    - 实现 `kiroNativeRecallEntries` 与跨轮次/跨压缩/跨 Epoch 的 `RECALL` 召回边界计算；
    - 修复 PostgreSQL 微秒精度截断问题（改用 `to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` 与 `${compact}::timestamptz`），确保压缩发生的当轮 `generation` 不会被自身误判在压缩边界之后。
  - [src/memory-retrieval/reviewer/source.ts](../../src/memory-retrieval/reviewer/source.ts)、[src/chat/generation-create.ts](../../src/chat/generation-create.ts)：
    - 适配 `kiro-cli` 原生上下文可见性与独立维护快照字段，保持外置 Reviewer 诚实披露与 `runtime_snapshot` 冻结语义一致。

### 2.2 C2：上下文轮换、每日清理、去重隔离与 UI 集成
- **默认门控（Safe Default）**：
  - [src/config/types.ts](../../src/config/types.ts)、[src/config/load.ts](../../src/config/load.ts)：新增 `KIRO_CLI_ROTATION_ENABLED`，默认值严格为 **`false`**；仅当显式配置 `'true'` 时解锁。
  - [src/server/app.ts](../../src/server/app.ts)：将 `rotationEnabled` 透传给 `KiroProcessManager` 与 `RotationService`，并绑定 `onEpochRotated -> kiroProcessManager.invalidateConversationSession(conversationId)` 与实时工具鉴权四元组检查（task active + `auto_rotation_v1` + 记忆开启 + 快照工具授权）。
- **轮换核心与并发防呆**：
  - [src/rotation/service.ts](../../src/rotation/service.ts)、[src/rotation/auto-trigger.ts](../../src/rotation/auto-trigger.ts)、[src/rotation/auto-run.ts](../../src/rotation/auto-run.ts)、[src/rotation/runner.ts](../../src/rotation/runner.ts)：
    - 支持 `kiro-context-usage-percent`（阈值 `70%`）与新增消息计数双轨观测（压缩未重新确认前降级为服务端估算，避免盲区误触发/漏触发）；
    - Kiro 维护上下文强制采用 `execution_mode = 'kiro-rebuild'`（独立维护目录 `mode: 'new'` 重建，严禁污染主会话）；
    - `social_*` 图谱写入在自动维护上下文中保持隔离，草稿统一进入记忆湖泊审核；支持跨 Epoch 召回重置、取消/编辑隔离与前台会话抢占排队（`waiting_provider_capacity`）；
    - `MemoryCheckWorker` 使用受限数据库角色在隔离历史下正常运行。
- **前端展示**：
  - [ui/diary/resources.js](../../ui/diary/resources.js)：Kiro CLI 详情页根据 `rotation_enabled` 准确切换“轮换与自动操作已关闭” / “上下文轮换已就绪”文案，并实时展示认证与进程 PSS / 上限状态。
  - [ui/diary/rotation.js](../../ui/diary/rotation.js)：适配 `kiro-context-usage-percent`（显示当前 Kiro 占用与 70% 安全线）及 `execution_mode === 'kiro-rebuild'`（显示“Kiro 独立重建维护上下文”）。

### 2.3 C3：阶段二 Parity 对齐与测试基线补齐
- [tests/schema.test.ts](../../tests/schema.test.ts)：更新 `TABLE_COUNT = 85` 与当前 0000~0052 迁移一致（实测 `7/7` 通过；空库 `0000~0047` 共 110 张完整表含辅助表验证见 `verify:migrations`）。
- [tests/helpers/kiro-mock-acp.mjs](../../tests/helpers/kiro-mock-acp.mjs)：在不破坏 `KiroProcessManager.buildChildEnv()` 环境隔离边界的前提下，扩展了 `missing-*`/`empty-*` 空回放、`[scenario:compact]`、`[scenario:usage:NN]`、`[scenario:slow_maintenance:MS]` 与基于 `$HOME/mock-maintenance-specs.json` 的自动维护提案模拟。
- 新增 P2C 专项测试：[tests/kiro-p2c-context-compaction.test.ts](../../tests/kiro-p2c-context-compaction.test.ts)（6 项）与 [tests/kiro-p2c-rotation-lifecycle.db.test.ts](../../tests/kiro-p2c-rotation-lifecycle.db.test.ts)（4 项），全量 `44/44` Kiro 用例均在 **0 skipped / 0 failed** 下通过。

---

## 3. 真机 vs Mock vs 未测矩阵（Honest Disclosure）

| 能力维度 | 验证方式 | 真实/Mock | 覆盖范围与结果 |
|---|---|---|---|
| ACP Compaction 协议事件、用量骤降与保留摘要 | `docs/lab/kiro-acp-p2c/probe-compaction.mjs` | **真实 `kiro-cli 3.8.0`** | Turn 6 (`filler_60k`) 触发 `summarization_started` -> `summarization_completed`，占用 `80.97% -> 20% -> 5.0155% -> 5.0325%`；摘要保留全部核心验证码 (`STARLIGHT-CARD-101` / `ALWAYS_NONCE-7731` / `RECALL_NONCE-5508` / `EARLY_FACT_NONCE-3194` / `TOOL_RESULT_NONCE-4821`)。注：同超长会话第 7 轮探测超时 `RPC timeout: session/prompt (240000ms)`。 |
| ACP 空回放 & 压缩后 `session/load` 重载 | `probe-reload-and-strict.mjs`（已清理临时脚本） | **真实 `kiro-cli 3.8.0`** | 不存在会话 load 返回 `ok: true, counts.events: 0, replayCount: 0`；压缩会话 reload 回放 `58` 条事件并在后续提问准确复述核心验证码、诚实声明被压缩的 Note 22.100 已丢失（`0.071477` credits，`5.3015003%`）。 |
| Kiro 主对话、工具桥、Epoch 边界、手动/自动轮换、Checkup Worker、Haiku 对比 | [docs/lab/kiro-acp-p2c/verify-live.mjs](../../docs/lab/kiro-acp-p2c/verify-live.mjs) | **真实 `kiro-cli 3.8.0` + 本地 Temp PG** | 通过 `P2C_LIVE_VERIFY_PASSED`；具体 ID 与用量见第 4 节。 |
| 门控默认关闭、边界异常注入、慢速抢占、草稿编辑取消、`openrouter <-> kiro-cli` 切换 | [tests/kiro-p2c-context-compaction.test.ts](../../tests/kiro-p2c-context-compaction.test.ts) / [tests/kiro-p2c-rotation-lifecycle.db.test.ts](../../tests/kiro-p2c-rotation-lifecycle.db.test.ts) | **Mock ACP + Temp PG 16** | `6/6` + `4/4` 通过（与其余 6 个 Kiro 套件合计 `8/8` 文件、`44/44` 通过）。 |
| 移动端 UI 全流程（Provider 详情、对话中止、Usage/Recall 面板、70% 占用、立即轮换、历史 retry、记忆湖泊审核、待办星图） | Playwright Chromium (`390x844` & `360x780`) | **Mock ACP + 真实前端静态包 + Temp PG** | 9/9 验收项通过，`pageErrors: []`、`server5xx: []`、`overflowFailures: []`。 |
| 外置付费 Reviewer / Embedding / 真实 OpenRouter / GLM / DeepSeek 在线账号 / `claude-opus-4.5` | — | **未在开发机真调（仅 Fake/PG 测试）** | 开发机无付费外部模型 Key，且 `kiro-cli` 模型目录返回 `claude-opus-4.5` 不可用（目录含 `auto`、`claude-sonnet-4.5`、`claude-haiku-4.5`、`deepseek-3.2`、`minimax-m2.5`、`minimax-m2.1`、`glm-5`、`qwen3-coder-next`）。 |
| Android APK `www/` 静态资产打包校验 (`assets.test.mjs`) | — | **待 §7 打包阶段执行** | `policy.test.mjs` 与 `migrations.test.mjs` 源码契约测试 `7/7` 通过；`assets.test.mjs` 因开发机未预先生成 gitignored `apps/android-client/www/` 而报 `ENOENT`。 |

---

## 4. 真实 `kiro-cli 3.8.0` 联调实证摘要（脱敏合成 ID）

来自 `docs/lab/kiro-acp-p2c/verify-live.mjs` 在临时 PG `55432`（含通过 `ops/memory-checkup/grant-roles.sql` 授权的受限角色 `p2c_live_reader_*` / `p2c_live_writer_*`）上的实测记录：

1. **Sonnet 4.5 主对话 + 召回 + 工具写入（Turn 1）**
   - `generationId`: `06H3DHPN271QMPZ8AFC1XCQ8QR` · `mode: new` · `session`: `sess_17fa6690-97fa-4717-862e-eccb66a3175b`
   - 用量：`credits = 0.156609` · `contextUsagePercent = 5.6995%` · 首字延迟 `3219ms` · 总耗时 `8701ms`
   - 工具调用：`memory_create:completed`；注入记忆 `AI_PROFILE(ALWAYS)`、`USER_PROFILE(ALWAYS)`、`ANNIVERSARIES(ALWAYS)`、`亲密偏好(ALWAYS)`、`P2C固定约定(ALWAYS)`、`金桂灯塔回忆(RECALL)`。
2. **手动上下文轮换 + Epoch 失效 + 跨 Epoch 召回防重（Manual Rotation & Turn 2）**
   - 手动任务：`taskId = 06H3DHQP9GZP629G460RQSHYR4` -> `status = completed`，生成维护 generation `06H3DHQQRASDWP531N15TNYB8M`（`credits = 0.075704`），建立 `epochId = 06H3DHRA19R68ADWJR3P2RB68G`（`ordinal = 1`, `boundaryUserSeq = 1`），旧绑定状态置为 `invalidated`。
   - Epoch 1 后对话 Turn 2：`generationId = 06H3DHRAC80Q5YZVX16FDCET58`（`credits = 0.155715` · `5.7165003%` · 首字 `2431ms` · 总耗时 `8094ms`），`toolCalls = ["memory_search:completed"]`，保留窗口内 `RECALL` 命中去重 `deduplicatedRecallCount = 1`。
3. **自动阈值轮换（Turn 3 & Auto Rotation）**
   - Turn 3：`generationId = 06H3DHSBH0QHST31KNYACXAYY0`（`credits = 0.045019` · `5.376%` · `contextMessageCount = 31`）。
   - 自动任务：`taskId = 06H3DHS9GZGWNZHE2YEZT2ZYXC` -> `status = completed`，推进至 `epochId = 06H3DHT779EXD9RS5Q9ZMHB0R0`（`ordinal = 2`, `boundaryUserSeq = 3`）。
4. **受限 Checkup Worker 与午夜占位**
   - `CheckupWorker`：`runId = 06H3DHT876HWHMNX44WA90RB9C`（`targetDay = 2026-11-03`, `runStatus = partial`, 生成待办 `06H3DHT8B6YWXW6D5HG3T1T694`）。
   - 午夜调度：`taskId = 06H3DHT8EZZQJQRJW7QE752P2M`（`targetDay = 2026-10-21`, `status = no_new_chat`）。
5. **Haiku 4.5 对比**
   - `generationId = 06H3DHVRW4AJB2BWB4XXXX8FCR`（`credits = 0.012027` · `4.4475%` · 首字 `1462ms` · 总耗时 `1887ms`）。
6. **`cc_*` 表与目录隔离**
   - 测试结束后：`cc_session_binding = 0 行`、`cc_generation_run = 0 行`、`kiro_session_binding = 5 行`、`kiro_generation_run = 7 行`；空闲回收后残留进程 `[]`、残留 `/tmp/kiro-bridge-*` socket `[]`、磁盘字节变化 `0`（`327945412 -> 327945412`）。

---

## 5. 资源水位评估（PSS / RSS / 磁盘）与回滚预案

### 5.1 实测内存 vs 配额对照
| 测量场景 | 实测峰值 PSS | 实测峰值 RSS | 对照结论（`1024 MiB` 单体目标 / `MemoryMax=1536M` 宿主机约束） |
|---|---|---|---|
| 真实 `kiro-cli` 长上下文 compaction（6 轮、`180k` 级填充触发压缩） | `494.3 MiB`（Turn 6 结束后降至 `454.5 MiB`） | `527.2 MiB`（Turn 6 结束后 `487.4 MiB`） | 单 `kiro-cli` 进程族远低于 `1024 MiB` 上限。 |
| 真实 `verify-live.mjs` 全链路（Node + `kiro-cli` + MCP Bridge，124 次采样） | `kiro = 567.74 MiB`、`bridge = 111.71 MiB` | `kiro = 574.71 MiB`、`bridge = 341.78 MiB`、`node = 185.42 MiB`、**组合峰值 `861.78 MiB`** | `kiro` 单组 PSS/RSS 低于 `1024 MiB`，全组合 RSS 峰值 `861.78 MiB` 处于 `1536 MiB`（`statusCheck.memory_max_mb: 1536`）安全水位内；空闲回收后恢复 0 进程 / `diskDeltaBytes = 0`。 |

### 5.2 生产回滚方案（Zero-Migration Safe Rollback）
1. **即时紧急关闭轮换（不重启/或仅重载环境）**：保持或将生产环境变量置为 `KIRO_CLI_ROTATION_ENABLED=false` 并重启服务，`RotationService` 与 `KiroProcessManager` 立即拒绝对 `kiro-cli` 伙伴创建新轮换/自动整理任务，正常聊天与已有记忆完全不受影响。
2. **整包代码回滚**：P2C 未新增任何数据库迁移或修改 `cc_*` 表结构；如需完全回退版本，可直接切回基线提交 Artifact 重启服务，PostgreSQL 无需降级迁移，运行期间产生的 `kiro_*` 轮换记录对旧版本保持无害只读隔离。

---

## 6. 整合验收测试与静态检查汇总（无重复计数）

### 6.1 静态检查与迁移验证
| 检查项 | 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `npm run typecheck` | 通过（exit 0） |
| 后端主构建 | `npm run build` | 通过（exit 0） |
| 脚本与发布布局校验 | `npm run build:scripts` | 通过（exit 0，校验 `migrate.js`/`verify-migrations.js`/v0.1 provenance/release layout） |
| ESLint 全量检查 | `npm run lint` | 通过（exit 0，0 警告 0 错误） |
| UI 脚本语法检查 | `node --check ui/*.js ui/diary/*.js` | 通过（exit 0） |
| 数据库迁移与幂等校验 | `verify:migrations`（Temp PG `55432`） | 通过（exit 0，journal `0000~0052` + 空库 `0000~0047` 共 110 表） |
| Android 源码契约测试 | `node --test apps/android-client/test/policy.test.mjs apps/android-client/test/migrations.test.mjs` | **7/7 通过**（注：`assets.test.mjs` 3 项因未生成 `apps/android-client/www/` 失败 `ENOENT`，待第 7 节打包前生成） |

### 6.2 Kiro 专项与分批去重回归总计（全部在 Temp PG `55432` `--no-file-parallelism` 串行执行）
| 测试批次 | 包含范围（已相互去重） | 文件数 | 通过用例 | 失败 | 跳过 | 耗时 |
|---|---|---:|---:|---:|---:|---|
| **Kiro 8 套件全集** | `kiro-acp-runtime` / `kiro-p1-lifecycle.db` / `kiro-p2a-tool-bridge` / `kiro-p2a-lifecycle.db` / `kiro-p2b-security` / `kiro-p2b-memory-lifecycle.db` / `kiro-p2c-context-compaction` (6) / `kiro-p2c-rotation-lifecycle.db` (4)（含清理无用 import 后单独复跑通过） | **8** | **44** | **0** | **0** | `70.78s`（复跑 P2C rotation `21.87s`） |
| **回归批次 1** | 上下文组装/预算/测量/边界、Generation 生命周期/中止/重试、Tool 调用与循环、MCP 工具/路由/加密/授权、WebSearch、Avatar（24 文件） | **24** | **192** | **0** | **0** | `228.00s` |
| **回归批次 2** | v0.3 记忆、自动/手动轮换、CC 轮换、预算、Epoch 召回修复、记忆编辑与待办、召回/CC 去重、唤醒全套（21 文件） | **21** | **180** | **0** | **0** | `282.32s` |
| **回归批次 3** | OpenRouter / GLM / DeepSeek 生命周期与工具调用、提供商连接/路由/模型发现、前端与后台 Usage（15 文件） | **15** | **199** | **0** | **0** | `140.76s` |
| **回归批次 4** | MCP OAuth / 无状态 Elicitation、External Runtime 全链路与密钥、CC 附件/Coordinator/升级重建、附件路由与 Gate4a/Gate7（13 文件） | **13** | **108** | **0** | **0** | `117.90s` |
| **去重总计（Kiro + Batches 1–4）** | **共计 81 个非重叠测试文件** | **81** | **723** | **0** | **0** | — |

> 注：P2B 遗留报告中记录的 `27 skipped` 原因为部分测试在未设置 `TEST_DATABASE_URL` 时触发 `describe.skip`（如 `v03-memory.test.ts`、`v03-integration.test.ts`）；本次配置独立 Temp PG `55432` 后上述套件已在回归批次 2 中完整执行并全部通过。

### 6.3 §4.2 12 项基准比对套件 Parity（对照 `29594647f13b342fea8fdd98a82688ad3d4f9e69`）
12 份基准套件在相同环境（PG 16 `postgres` 超级用户）下完成对照：

| 套件 | 基线 `2959464` 结果 | P2C 当前分支结果 | 归因判定 |
|---|---|---|---|
| `tests/schema.test.ts` | 旧表数基线 | **7/7 通过**（同步更新 `TABLE_COUNT = 85`） | P2C 对齐当前迁移计数 |
| `tests/recall-reviewer.db.test.ts` | **70/70 通过** | **70/70 通过**（独立复跑 `101.61s`） | 无退化（修复环境非超管 `CREATEROLE` 假阳性后全过） |
| `tests/memory-relations.db.test.ts` | **18/18 通过** | **18/18 通过** | 无退化 |
| `tests/recall-human-first.db.test.ts` | 通过（与当前一致） | 通过（与 `2959464` 结果一致） | 无退化 |
| `tests/memory-checkup.db.test.ts` | `25 passed \| 1 failed (26)`（L214） | `25 passed \| 1 failed (26)`（L214） | 基线已有失败，未恶化 |
| `tests/memory-vector.db.test.ts` (`--retry=0 --testTimeout=5000`) | `4 passed \| 12 failed (16)` | `4 passed \| 12 failed (16)` | 基线已有失败（`098c59d`/`ee579e8` 下线 `mode: 'off'` / `embedding_not_authorized` 及 L48 阻塞） |
| `tests/memory-prompts.test.ts` | L13 失败（旧 `RikkaHub App` 文案） | L13 失败（同左） | 基线已有失败 |
| `tests/memory-vector.unit.test.ts` | L11 失败（`embedding_transport_error`） | L11 失败（同左） | 基线已有失败 |
| `tests/rotation.db.test.ts` | L388 失败（49 vs 11 tool calls） | L388 失败（同左） | 基线已有失败（`MAX_TOOL_ROUNDS=50` 历史断言） |
| `tests/context-continuity.db.test.ts` | 3 失败（L56 / L166 / L201） | 3 失败（L56 / L166 / L201） | 基线已有失败 |
| `tests/memory-hybrid.db.test.ts` | 2 失败（L27 / L30 废弃 `active` 模式） | 2 失败（L27 / L30 同左） | 基线已有失败 |
| `tests/memory-v2-integration.db.test.ts` | L69 失败（`memory_embedding_index_v2`） | L69 失败（L69 同左） | 基线已有失败 |

---

## 7. 待办发布门禁（等待生产发布授权）

按任务书第 7 节要求：**当前已停止在提交与推送测试验证分支阶段**，未向 `codex/yanlan-android-preview-phase2` 合并、未连接 CC 生产服务器、未更新 PWA 静态资源，也未打包固定签名 Release APK。请确认生产发布授权及维护窗口后继续执行第 7 节发布流水线。
