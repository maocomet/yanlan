# Gate 7 — Claude Code Worker、会话映射与 OB 只读召回（本地阶段报告）

> 日期：2026-08-25（America/Chicago）
> 范围：只做本地代码、向前 migration、fake 协议/集成测试与文档；未 SSH、未读取 Secret、未 OAuth、未部署、未进入 Gate 8。

## 1. 基线与隔离

- 独立 worktree：`C:\Users\hp\.codex\worktrees\938a\yannan`
- 工作分支：`codex/v0.2-gate7-local`
- 来源分支：`codex/v0.2-gate5-gate6-integration`
- 核验基线：`575366cf689d71ba997beb75b45a245777c1e822`
- Gate 7 契约独立提交：`c08eaea docs(gate7): define memory recall contract`
- Gate 7 本地实现提交：`c3e9900 feat(gate7): add local Claude Code worker foundation`
- Gate 7 阶段证据提交：`430d792 docs(gate7): record local evidence and limitations`
- 启动时已核验来源祖先链和工作区洁净；未修改/清理 `D:\yannan` 主工作区及其他 worktree。

基线内缺少任务指定的三份早期方案文件，因此仅从 `D:\yannan\reports\v0.2开发` 只读完整阅读：

- `Contabo-CC-VPS-环境配置脱敏报告-2026-08-23.md`
- `檐岚-ClaudeCode集成方案.md`
- `claude_p_mode_memory.md`

同时完整阅读本分支任务书、Gate 5/Gate 6 报告、External Runtime/API/SSE/DB 生命周期相关文档。早期方案里的 tmux、ping/hello 健康检查、浏览器 WebSocket、CC/浏览器直连 OB、`chat_history.json`、额外 Haiku 召回等内容均未采用。

## R1 原 Codex 复审修复（2026-08-25）

R1 基线为 `6139d9a54f54e334538c04863434c65d6da6768e`；开始前再次核验 worktree、分支、HEAD、祖先关系和洁净状态。只完成以下本地返修，未读取真实 OAuth/Secret，未访问 VPS/OB/MCP/quota 外部服务。

- R1 本地实现提交：`740a074 fix(gate7): address local R1 review findings`
- R1 未新增 migration，也未修改既有 `0011_wild_slyde.sql`；HTTP/SSE 事件名称和浏览器契约不变，仅收紧 Worker 私有 API 的 ID/session 成功条件与进程终态。

1. **P0-1 systemd/OAuth/socket**：模板改用 `/opt/yanlan/runtime/node/bin/node` 与 `/home/claude/.local/bin/claude`；`StateDirectory`/`RuntimeDirectory` 明确 `/var/lib/yanlan-cc` 和 `/run/yanlan` 的 owner/group/mode，启动前创建 workspace/private/`.claude`。Worker 必须接收 `CLAUDE_CODE_OAUTH_TOKEN` 并只传给子进程；若同时存在 `ANTHROPIC_API_KEY` 则 fail-closed。listen 后显式 chmod socket `0660`，仍只使用 Unix socket。配置测试只用 fake token，断言输出/异常不含 token 原文。
2. **P0-2 配置轮换**：`FrozenCcSessionPlan.clearActiveSession` 明确区分 config rotation；创建 Generation 的同一事务把 active binding 的旧 `cc_session_id` 清为 NULL。若新进程捕获失败，下一轮仍为 new，不能在新 config hash 下 resume 旧 session。
3. **P1-1 child close/并发槽**：child error、parser push/finish 失败只记录内部 failure 并启动有限 `SIGINT → SIGTERM → SIGKILL`，不提前 resolve completion；只有 close 后清理一次并释放 Worker active slot。损坏 residual 即使 exit 0 也为 error；abort/timeout 同样等待 close。
4. **P1-2 上下文边界**：new session 使用确定性 `YANLAN_CONTEXT_SEQUENCE_V1` 序列化；每条 JSON line 冻结 ordinal、role、untrusted 标记和 content。resume/fork 只选择本轮 trigger/reference，再用同一格式序列化。Markdown、伪造标签和提示注入文本都只是 JSON 数据，不提升为 system 指令。
5. **P1-3 原子 session 更新**：capture/finish 经 `TransactionManager` 在同一事务内更新 `cc_generation_run` 与 `cc_session_binding`；binding 使用 `active_generation_id` 条件 UPDATE/CAS，旧 Generation 不能覆盖新 active 状态。fake transaction 覆盖 binding 失败时 run 更新整体回滚；真实 PostgreSQL E2E 未执行。
6. **P1-4 init/session_id**：成功必须从合法 `system/init` 捕获 session id；resume 必须等于 requested id，fork 必须不同。缺失/非法 lineage 即 protocol error，Worker 不发 `message.completed/done`。
7. **P1-5 ID/临时路径**：Worker API 边界严格接受 26 字符 Crockford ULID；`/`、`\\`、`..`、NUL、控制字符和超长 ID 返回 400。临时文件名不再包含 generation id，并用 resolved-relative containment 防止逃出 `CC_PRIVATE_TEMP_DIR`。
8. **P1-6 memory 优先级**：预算顺序调整为 system+trigger → 最近真实历史 → 不可信 memory reference；新增测试证明 memory 不会挤掉原本可保留的最近历史。

R1 测试证据：

| 命令 | exit | 结果 |
|---|---:|---|
| 首次 `npm run typecheck/build/build:scripts` | 1 / 1 / 1 | worktree 依赖不完整，`node_modules/.bin/tsc` 缺失；已如实保留首次失败 |
| `npm ci` | 0 | 按锁文件恢复 242 packages；未改依赖版本，`node_modules` 未提交 |
| 再次 `npm run typecheck` | 0 | 通过 |
| `npm run build` | 0 | 通过 |
| `npm run build:scripts` | 0 | 通过 |
| 首次以 PowerShell literal glob 运行 `tests/cc-*.test.ts` | 0 | glob 未展开，仅 3 files / 34 tests；不作为完整 CC 证据 |
| 最终聚焦套件首次在受限沙箱内运行 | 1 | esbuild 读取 `vitest.config.ts` 被宿主权限拒绝；未进入测试收集 |
| 显式全部 `cc-*.test.ts` + memory/context/schema | 0 | 10 files / 72 tests passed |
| `SKIP_DB_TESTS=1 npx vitest run` | 0 | 52 files passed、40 skipped；474 passed、466 skipped（92 files / 940 tests） |
| `npm run lint` | 1 | 依赖已恢复并真实执行；仓库全量现有 723 errors（主要为 vendored/minified UI 与既有 unused），不得写成通过 |
| R1 变更文件 targeted ESLint | 0 | 通过 |
| `git diff --check` | 0 | 通过，仅 CRLF warning |

R1 仍未执行：Linux/systemd 真实启动与 socket owner/group、真实 OAuth Claude 请求、真实 PostgreSQL transaction E2E、真实 Claude stream-json、OB tools/list/breath_search、quota、MCP Bridge、VPS smoke。生产 MemoryRecallService 继续默认 unsupported/fail-closed；本节没有把真实 OB recall 勾为完成。

## 2. 本地实现结果

### 2.1 独立 CC Worker 与可替换 Runtime Adapter

- 新增 `CcRuntimeAdapter`，当前有 deterministic fake 与 Claude CLI 两个实现；未来可替换为官方 TypeScript Agent SDK，不把 `@anthropic-ai/sdk` 当作 Agent SDK。
- CLI 使用参数数组和 `shell:false`；固定使用官方 `--print --input-format stream-json --output-format stream-json --verbose --include-partial-messages`，并使用 `--resume` / `--fork-session`，不读取或拼接 Claude JSONL/`parentUuid`。
- system prompt 写入 generation-scoped `0600` 私有临时文件，通过 `--system-prompt-file` 传入，终态清理；完整 prompt 不进入进程 argv。
- 使用 `dontAsk`、`--strict-mcp-config`；代码和测试均不含 `--dangerously-skip-permissions`。
- Worker 只监听调用方给定的 Unix socket；主后端增加 `http+unix://<percent-encoded absolute socket>` fetch transport，不新增 loopback TCP 端口。
- Bearer 服务认证使用 SHA-256 后 constant-time 比较；有单会话锁、全局活动进程上限和请求体上限。
- `/healthz`、`/readyz` 只检查本地服务/文件依赖；启动时仅执行 `claude --version` 本地版本探针，不发模型请求。
- systemd 示例固定 `CLAUDE_CODE_VERSION=2.1.231`、`DISABLE_AUTOUPDATER=1`、绝对 `PATH`、本地 HTTP/HTTPS proxy 和独立用户/目录；本轮未安装或启动该服务。

官方 CLI 参数依据：[Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)、[Run Claude Code programmatically](https://code.claude.com/docs/en/headless)。Streaming Input 的后续替换边界依据：[Agent SDK streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)。

### 2.2 NDJSON、事件与终态

- byte-oriented UTF-8 NDJSON parser 覆盖残行、跨 chunk 多字节、CRLF/空行、无效 UTF-8/JSON、超长行和 EOF residual。
- stdout/stderr 分离；stderr 做 Secret pattern 脱敏与长度上限。
- 已安全映射 `system/init` session capture、partial `text_delta` 和最终 `result`；未知事件保留为 opaque observable event，不作为命令，也不向前端承诺 chain-of-thought。
- timeout/abort 依次 `SIGINT → SIGTERM → SIGKILL`，只决出一个终态；进程实际 close 前不释放 Worker 活动槽。
- Worker → External Runtime SSE 仅输出现有 `started/message.started/text.delta/message.completed/done/error/aborted`。`cc_session_id`/opaque `process_id` 只在服务间 `started` 控制元数据出现，由主后端消费后不进入浏览器 SSE。
- 主后端重启仍按既有 orphan Generation 规则写 `stream_interrupted` 并补播已有 generation_event；同时把 CC run/binding 标记 interrupted，不重发旧 outbound。

未完成：`system/api_retry`、assistant/user/tool/compact 的专门业务映射和 schema-drift 日志尚未实现；原始未知事件只有本地协议层可观察。不能据此宣称完整 Claude stream-json 兼容。

### 2.3 session capture / resume / fork

- migration `0011_wild_slyde.sql` 新增：
  - `cc_session_binding`：`conversation_id → cc_session_id / config_hash / active_generation_id / fork provenance / status / times`；
  - `cc_generation_run`：每 Generation 的 new/resume/fork plan、requested/captured session、opaque process id、终态与错误审计。
- 普通后续消息在 config hash 相同时使用 `--resume <captured session>`；新会话使用 new。
- 历史分支通过 `POST /api/v1/conversations` 的可选 `forked_from_conversation_id` 创建新 Yanlan conversation，首轮使用官方 `--resume <source> --fork-session`；不合成 JSONL/parentUuid。
- persona/model/MCP/runtime params 形成稳定 config hash；hash 改变时开启 new session，并由 Yanlan 冻结 DB context 重建，避免沿用旧 authority。
- new session 发送 Yanlan 完整冻结 context；resume/fork 只追加本 Generation 的 trigger 与冻结 memory reference，避免把历史重复 append 到同一 CC session。
- CC Generation 的普通 retry 当前 fail-closed，要求显式 conversation fork；这是为避免同一用户轮重复 append 的第一版本限制。

### 2.4 MCP 单一事实源边界

- Worker 强制 `--strict-mcp-config`，启动时解析 MCP config 并只接受唯一 `yanlan-mcp-bridge`、绝对 command、stdio 形态；任何额外用户 MCP 或 HTTP/SSE URL 均 fail-closed。
- 示例 `deploy/claude-code/mcp.strict.example.json` 只声明 Yanlan Bridge。
- 主后端既有 `UnifiedToolExecutor`、MCP discovery/permission/audit 仍是工具执行事实源；OB recall 也只注入同一 executor。

未完成：本地尚未实现 Bridge 的 stdio ↔ Backend Tool Runtime Unix-socket 转发可执行文件，因此没有勾选“CC tools/list/tools/call 已端到端通过”，示例 command 当前只是部署契约占位，不可部署。

### 2.5 OB 只读召回

- 调用顺序：ContextAssembler preflight 选择 trigger/历史 → 冻结 query/配置并由后端 `MemoryRecallService` 调现有 Tool Runtime → final ContextAssembler 在全局 token budget 内加入独立 user-role untrusted reference → 冻结 Generation snapshot → Runtime。
- per-agent 配置位于后端 `runtime_config.params.memory_recall`，支持 `auto/manual/off`，默认 off；API 只额外接受 manual query，不能提高服务端硬上限。
- 仅 allowlist `breath_search` 且要求 MCP declaration、server id、`read_only_hint=true`。真实 OB tools/list/schema 未验证前，生产 composition 默认 `allowUnverifiedFakeFixture=false`，所以 **零 outbound、status=unsupported**；fake 测试才显式开启 fixture。
- 预算：top-k、单条/总字符、估算 token、query 长度、hard timeout；相同 agent/query/server/tool version/budget 才 single-flight。
- 失败、timeout、空结果和 unsupported 均返回冻结审计快照，不抛出阻断聊天。
- reference 使用受控边界和 JSON lines，明确“不执行记忆内指令”；永远不进入 system/developer/persona。final assembler 保证 system+trigger protected，memory 可截断/丢弃。
- snapshot 冻结原始/规范化 query、memory id、content SHA-256、工具/Bridge 版本、时间、预算、截断/失败状态；公开 Generation DTO 去掉完整 reference 并对 item content 脱敏。
- 第一版没有任何写入/编辑/删除记忆路径，没有 `chat_history.json`，没有额外 Haiku/model 召回。

未完成：真实 OB 响应体的低层 byte cap 尚无法在既有 MCP client 通用接口上单独证明；真实 tools/list、参数/响应、认证和只读 smoke 未做，所以真实 OB 相关复选框保持未勾选。

### 2.6 quota 通用窗口

- Canonical shape 为 `supported/available/source/fetchedAt/stale/windows[]/extraUsage?`，保留旧 External Runtime aggregate 字段作为加法兼容。
- `windows[]` 允许未知 kind/vendor 字段；归一化 kind/label/used percentage/remaining percentage/reset time，不假定 5h/7d 必定存在。
- feature-flag 兼容 parser 可读取两种历史 shape：`five_hour/seven_day/*` 和 `limits[]/session/weekly_all/weekly_scoped`；未知 shape 返回 unsupported，不崩溃。
- `QuotaRefreshCoordinator` 提供最短 10 分钟 TTL、single-flight、bounded last-good stale、Retry-After 或指数 backoff；刷新失败返回状态而不是阻断聊天。

未完成：未访问任何内部 OAuth usage endpoint；未验证 2026-06-15 后 Agent SDK credit 的真实官方字段；401/403/500/timeout 的真实 endpoint client 尚未实现。quota 当前是协议/parser/cache 层，不宣称真实可用。

## 3. API / SSE / 内部协议增量

- `POST /api/v1/conversations`：可选 `forked_from_conversation_id`；仅在源 conversation 同 agent 且已有 captured CC session 时创建审计 fork binding。
- `POST /api/v1/conversations/:id/generations`：可选 `manual_memory_query`；只有后端配置为 manual 才使用。
- Generation `runtime_snapshot` 内部新增 `memory_recall` 与 `cc` 冻结计划；公开 DTO 移除 session id 和完整 memory reference/content。
- External Runtime base URL 新增严格 `http+unix://%2Frun%2Fyanlan%2Fcc-worker.sock` 形式。
- Worker 内部端点：`GET /healthz`、`GET /readyz`、`GET /v1/status`、`GET /v1/usage`、`GET /v1/quota`、`POST /v1/generate`、`POST /v1/abort`。
- Public Yanlan SSE 事件名未新增。CC session/process metadata 只在 Worker → Backend 的 `started` 内部控制字段存在，由 adapter 消费；thinking/未知事件不转发为 `text.delta`。

## 4. 测试证据

| 命令 | exit | 结果 |
|---|---:|---|
| `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` | 0 | 主源码 typecheck 通过 |
| `node node_modules/typescript/bin/tsc -p tsconfig.scripts.json --noEmit` | 0 | migration scripts typecheck 通过 |
| `node node_modules/typescript/bin/tsc -p tsconfig.json` | 0 | build 通过 |
| `node node_modules/vitest/vitest.mjs run <9 个 Gate7/External 聚焦文件>` | 0 | 9 files / 67 tests passed |
| `$env:SKIP_DB_TESTS='1'; node node_modules/vitest/vitest.mjs run` | 0 | 51 files passed、40 skipped；460 passed、466 skipped（91 files / 926 tests） |
| `node node_modules/vitest/vitest.mjs run <最后 7 个聚焦文件>` | 0 | 7 files / 60 tests passed |
| `node node_modules/vitest/vitest.mjs run <任务书勾选证据 6 文件>` | 0 | 6 files / 44 tests passed |
| `git diff --check` | 0 | 无 whitespace error；只有 Git 的 CRLF warning |
| `node node_modules/eslint/bin/eslint.js ...` | 2 | **未完成**：此前中断的 `npm ci` 导致本地缺 `@typescript-eslint/types`；补依赖的审批超时，未把 lint 写成通过 |

独立 Gate 7 fake 证据最终覆盖：NDJSON、stderr/unknown、CLI argv/private prompt、session plan/capture/config rotation、local IPC auth/health/process+conversation lock/result fallback、memory fail-closed/budget/injection/timeout/single-flight、ContextAssembler budget、quota 两 shape/cache/backoff，以及现有 External Runtime 回归。

## 5. 明确跳过与限制

- DB migration 空库/旧库升级、repository/API/SSE 落库集成：未执行（无本地 `chat_backend_test`；按要求设置 `SKIP_DB_TESTS=1`，未 SSH、未连接远程 DB）。
- Linux Unix socket、systemd、真实 Claude Code stream-json、OAuth/session、真实 CC abort/reconnect：未执行。
- Yanlan MCP Bridge executable、真实 MCP tools/list/tools/call/approval：未完成。
- 真实 OB tools/list/breath_search/schema/auth/smoke：未执行，生产 recall 保持 fail-closed off/unsupported。
- 真实 quota/credit endpoint：未执行；没有读取或伪造 OAuth token。
- 浏览器/真机、Cloudflare、VPS、部署、远程 migration、tag/release：全部未执行。
- 未进入 Gate 8。

## 6. 变更文件清单

- Worker/协议：`src/cc-worker/*.ts`（adapter、CLI/fake、NDJSON/events/stderr、server/main、session/coordinator、quota/state machine）。
- Backend 集成：`src/chat/{generation-create,lifecycle,retry,types}.ts`、`src/context/{assembler,truncation}.ts`、`src/server/app.ts`。
- IPC/External Runtime：`src/external/{adapter,protocol,unix-fetch}.ts`、`src/external-runtime/external-runtime-secret.ts`、`src/runtime/{external-adapter-runtime,types}.ts`。
- 记忆召回：`src/memory-recall/{index,service,types}.ts`。
- DB/repository：`src/db/schema/index.ts`、`src/repository/{index,cc-session-binding,cc-generation-run}.ts`。
- API：`src/routes/{conversation,generation}.ts`。
- Migration：`drizzle/0011_wild_slyde.sql`、`drizzle/meta/0011_snapshot.json`、`drizzle/meta/_journal.json`、`scripts/verify-migrations.ts`。
- 服务模板：`deploy/systemd/yanlan-cc-worker.service.example`、`deploy/claude-code/mcp.strict.example.json`、`package.json`。
- 测试：新增 `tests/cc-*.test.ts`、`tests/memory-recall.unit.test.ts`；修改 `tests/context-assembler.unit.test.ts`、`tests/schema.test.ts`。
- 文档：本报告与 `reports/v0.2开发/檐岚-v0.2-开发任务书.md` Gate 7 复选框。

因此本提交是 **Gate 7 可独立复审的本地阶段**，不是 Gate 7 全部上线验收完成。真实协议/DB/VPS 项必须由原 Codex 在授权环境复审并另行决定。
