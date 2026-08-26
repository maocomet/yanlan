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

## 7. R2 剩余本地实现（2026-08-25）

### 7.1 范围、基线与提交

- 独立 worktree：`C:\Users\hp\.codex\worktrees\938a\yannan`；分支：`codex/v0.2-gate7-local`。
- R2 开始前 HEAD：`24d25e807a385543bd2d09c5044f9e447e87b650`，祖先链与工作区洁净已核验。
- 代码提交：`677e1fe`（`feat(gate7): complete R2 local worker bridge`）。文档在独立后续提交中交付。
- 未新增或修改 migration；未连接 PostgreSQL、VPS、Cloudflare、OAuth、真实 Claude/MCP/OB 服务；未进入 Gate 8。

### 7.2 R2-1：stream-json 安全映射

- 解析器覆盖分片 NDJSON、残行、多字节、stderr、非零退出与损坏尾行。语义 mapper 识别 `system/init`、`system/api_retry`、`system/compact`、assistant `tool_use`、user `tool_result`、stream message/content block/delta/stop、`result` 成功/失败和 `rate_limit_event`。
- 只把普通文本 delta 映射为既有公开 `text.delta`；thinking、`input_json`、工具原始参数、未知 payload 和内部 quota 事件不进入公开 SSE。未知 schema 只记录 type/name/字段名摘要，stderr 也经过脱敏。
- 相同 message/content UUID 去重；已有 delta 时不重复发送 final result，只有无 delta 的成功 result 才作文本 fallback；error result 不会先发 completed。
- fixture 分级：stream/message/result/rate-limit 的字段骨架依官方文档；compact、schema drift、破损 NDJSON、重复事件、stderr/exit/timeout 等是 synthetic/fake 故障注入。锁定 CLI 2.1.231 的真实输出尚未 smoke，不能据此宣称所有供应商字段已验证。

### 7.3 R2-2/3：MCP Bridge 与 Generation/工具生命周期

数据路径固定为：

`Claude Code → stdio yanlan-mcp-bridge → authenticated Unix socket → active Generation registry → UnifiedToolExecutor → GenerationLifecycleSink/Audit`

- `src/mcp-bridge/stdio.ts` 实现 MCP JSON-RPC `initialize`、`notifications/initialized`、`notifications/cancelled`、`tools/list`、`tools/call`；并发 dispatch 允许取消正在执行的 call。stdout 仅承载协议，诊断只写脱敏 stderr。
- `src/mcp-bridge/private-client.ts` 与 `private-server.ts` 只使用 Unix socket，bearer token 仅在 header，设请求/响应 cap、timeout、严格 ID/tool 名校验、constant-time token hash 比较和 `0660` chmod；未添加 Fastify 公共路由或 TCP listener。
- `GenerationBridgeRegistry` 只在 Generation active 期间注册冻结 agent/tool context。`tools/list` 返回 snapshot 中无冲突的只读工具；unbound/deleted/disabled/conflict/越权均 fail-closed。第一版没有审批 UI，写工具或未声明 `read_only_hint` 的工具返回 `approval_required`，绝不自动执行。
- `tools/call` 复用当前 Generation 已有 executor、sink 和 AbortSignal；相同 external call id 使用 Promise single-flight，因而只有一次副作用和一组既有 `tool.started/tool.completed`。请求取消、客户端断连或 Generation abort 会向下传播。
- `src/server/start.ts` 仅在 socket 与 token 成对配置时启动私有 Tool Runtime；审计复用 `AuditLogRepository`。Worker 通过子进程 env 只获得 agent/generation/conversation 与私有 socket 配置，浏览器和 CC 均不能直连 OB 或任意用户 MCP。

私有协议（不属于公共 API）：

- `POST /v1/tools/list`：`{generationId, agentId}` → `{tools:[{name,description,inputSchema,annotations}]}`。
- `POST /v1/tools/call`：`{generationId,agentId,toolName,arguments,externalToolCallId}` → `{content,isError}`；失败统一为 `{error:{code,message,retryable}}`，不返回 token、Secret 或底层 stack。
- 认证：`Authorization: Bearer <local token>`；只存在于 Worker/后端服务环境，报告、fixture 和 stdout 均不包含真实值。

### 7.4 R2-4：quota

- `StreamQuotaTracker` 被动吸收 `rate_limit_event`，归一化为通用 `windows[]`；没有写死 5h/7d，也不会因为未知 kind/字段使聊天失败。
- `QuotaEndpointClient` 是默认关闭的兼容层：401/403 视为 unsupported；429 使用 Retry-After；timeout、5xx 和 schema drift 保留 last-good/stale 并进入既有 TTL/single-flight/backoff。Generation 完成后只触发低频刷新，不轮询、不发送 Claude ping/hello。
- 当前没有真实 OAuth token、内部 endpoint 或 2026-06-15 后 Agent SDK credit smoke。`resetsAt` 单位与供应商扩展字段仍须用锁定版本真实事件复核。

### 7.5 R2-5：恢复与资源边界

- CLI adapter 对 first-byte、idle 与 round timeout 分别计时；abort/timeout 使用 SIGTERM 后有界升级 SIGKILL，并等待 child close 后才释放全局进程槽。
- prompt 只写受控私有目录且有字符/字节上限；Worker HTTP body、Bridge request/response、NDJSON line 都有硬上限；关闭 Worker/Bridge 时等待子进程与 socket server 收口。
- readyz 只核验本地二进制、目录、配置与 Tool Runtime socket，不发模型请求。systemd 模板固定 Claude 版本、禁用自动更新、使用绝对 PATH/本地 proxy/Unix socket，并声明 `LimitNOFILE=256`、`MemoryMax=1G`、`CPUQuota=200%`、`TasksMax=64`。
- Linux owner/mode、systemd restart 与 cgroup 行为未执行，不能用 Windows fake 测试替代。

### 7.6 R2 测试证据

| 命令 | exit | 结果 |
|---|---:|---|
| `npm run typecheck` | 0 | 主源码类型检查通过 |
| `npm run build` | 0 | 主源码构建通过 |
| `npm run build:scripts` | 0 | scripts 构建通过 |
| `npx eslint <R2 修改/新增源码与测试>` | 0 | R2 定向 lint 通过；全仓 lint 本轮未重跑 |
| `npx vitest run tests/cc-worker-protocol.test.ts tests/cc-worker-quota.test.ts tests/cc-cli-adapter.test.ts tests/cc-worker-server.test.ts tests/mcp-bridge-service.test.ts tests/mcp-bridge-stdio.test.ts tests/mcp-bridge-private.test.ts tests/cc-bridge-fullchain.test.ts` | 0 | 8 files / 54 tests passed |
| `npx vitest run tests/cc-cli-adapter.test.ts tests/cc-session-coordinator.test.ts tests/cc-worker-config.test.ts tests/cc-worker-protocol.test.ts tests/cc-worker-quota.test.ts tests/cc-worker-runtime.test.ts tests/cc-worker-server.test.ts tests/memory-recall.unit.test.ts tests/context-assembler.unit.test.ts tests/schema.test.ts` | 0 | 10 files / 83 tests passed |
| `npx vitest run tests/external-runtime.test.ts tests/external-sse-parser.test.ts tests/external-adapter-runtime-config.test.ts tests/cc-worker-server.test.ts` | 0 | 4 files / 32 tests passed |
| `SKIP_DB_TESTS=1 npx vitest run tests/tool-loop.test.ts tests/tool-executor.test.ts tests/tool-call-idempotency.test.ts tests/cc-bridge-fullchain.test.ts tests/generation-lifecycle.test.ts tests/generation-abort.test.ts tests/generation-abort-race.test.ts` | 0 | 4 files passed / 3 DB files skipped；35 passed / 28 skipped |
| `SKIP_DB_TESTS=1 npx vitest run` | 0 | 最终代码：56 files passed / 40 skipped；503 passed / 466 skipped（96 files / 969 tests） |
| `git diff --check` | 0 | 代码提交前无 whitespace error；仅 CRLF warning |

最终全量命令首次在 Codex filesystem sandbox 内因 esbuild 无权读取 worktree 上层目录而启动失败（exit 1，未进入测试）；随后同一命令在获准环境运行并得到上表 exit 0。两次结果未混写。

### 7.7 改动文件与明确未完成项

- Bridge：新增 `src/mcp-bridge/{generation-registry,index,main,private-client,private-server,service,stdio}.ts`。
- Worker：修改 `src/cc-worker/{adapter,cli-adapter,events,main,quota,server}.ts` 与相关 fixture 处理。
- Backend：修改 `src/chat/lifecycle.ts`、`src/server/{app,start}.ts`、`src/config/{load,types}.ts`。
- 配置/模板：修改 `package.json`、`deploy/claude-code/mcp.strict.example.json`、`deploy/systemd/yanlan-cc-worker.service.example`。
- 测试：新增 `tests/{mcp-bridge-private,mcp-bridge-service,mcp-bridge-stdio,cc-bridge-fullchain}.test.ts`，扩展 CC protocol/quota/CLI/server/config/runtime 测试与 fixture。
- migration：无。
- 公共 API/SSE：无新增事件名、无浏览器直连路径；Bridge 两个 HTTP path 是 Unix socket 私有协议。

明确未执行：真实 Claude Code 2.1.231 stream-json、OAuth/Agent SDK credit、PostgreSQL lifecycle/audit/补播、真实 MCP/OB、Linux Unix socket/systemd/cgroup、VPS、Cloudflare、浏览器真机、部署、push、tag/release。OB 第一版仍只读且生产默认 off/unsupported；没有 `chat_history.json`、没有额外 Haiku、没有记忆写改删，也没有 `--dangerously-skip-permissions`。

R2 本地实现到此停止，等待原 Codex 复审；本报告不构成 Gate 7 线上验收或 Gate 8 授权。

## 8. R2.1 原 Codex 复审返修（2026-08-25）

### 8.1 范围与提交

- Worktree：`C:\Users\hp\.codex\worktrees\938a\yannan`；分支：`codex/v0.2-gate7-local`。
- 返修基线：`d10da10a09b15d13c9eb2c7520ab0c262b2223c3`。开始前分支、HEAD、洁净状态和祖先关系均核验通过。
- 代码提交：`dc2e6ad`（`fix(gate7): harden R2.1 worker boundaries`）；单一 quota owner 收口提交：`2d304fa`（`refactor(gate7): keep one quota state owner`）。本节文档另作后续提交。
- 无 migration、公共 API/SSE 或 UI 改动；未部署、推送、创建 tag/Release，未进入 Gate 8。

### 8.2 P0：Claude Code 内置工具与配置隔离

修复位置：`src/cc-worker/session.ts`、`tests/cc-worker-runtime.test.ts`、`tests/cc-cli-adapter.test.ts`。

- 官方 CLI 将 `--tools` 定义为只限制 built-in set，空字符串禁用全部；`--strict-mcp-config` 则只采用显式 `--mcp-config`，两者职责独立：<https://code.claude.com/docs/en/cli-usage>。
- 最终 argv 固定包含 `--permission-mode dontAsk --tools "" --setting-sources "" --disable-slash-commands --strict-mcp-config --mcp-config <absolute path>`。因此内置 Read/Bash/Edit 等不向模型提供，user/project/local settings、hooks、plugins、skills 与自动发现 MCP 不进入此 headless 进程；唯一 MCP config 仍由 `validateStrictMcpConfig` 强制为绝对命令的 `yanlan-mcp-bridge` stdio 服务。
- argv 不含 `--dangerously-skip-permissions` 或 `--allow-dangerously-skip-permissions`。OAuth 与 Tool Runtime token 仍仅在子进程 env；测试只使用明显 fake token，未打印或读取真实 Secret。
- 本机只读 `claude --version/--help` 返回 2.1.226，和部署模板锁定的 2.1.231 不同；没有运行真实 Claude 请求。因此本地证据是官方契约 + argv/fake config 测试，不是 2.1.231 真机或 OAuth 验收。

### 8.3 P1：quota 单一状态链

修复位置：`src/cc-worker/quota.ts`、`src/cc-worker/main.ts`、`src/cc-worker/server.ts` 既有注入点、`deploy/systemd/yanlan-cc-worker.service.example`、`tests/cc-worker-{quota,server,config}.test.ts`。

- Worker 只创建一个 `QuotaRefreshCoordinator`。stream-json `observe()`、`GET /v1/quota` 的 `refresh()`、Generation 完成后的事件驱动 `refresh()` 和可选 `QuotaEndpointClient` 全部读写该实例；旧 `StreamQuotaTracker` 已删除，不再有两份状态。
- coordinator 统一持有 visible snapshot、last-good cache、10 分钟最低 TTL、single-flight、bounded stale、失败次数和 next-allowed 时间。成功 stream/endpoint 更新同一 last-good；429 使用 Retry-After，其他失败指数退避；失败时返回合规 stale last-good，过期或从未成功则 unsupported。
- endpoint 由 `CC_QUOTA_ENDPOINT_ENABLED=1` 才启用，systemd 示例默认 `0`。disabled/unconfigured 安全返回 unsupported；401/403 返回 `usage_unauthorized`，不改变聊天健康。没有 30–60 秒轮询，也没有 Claude ping/hello。
- 集成级测试先让 coordinator 得到成功窗口，再注入 429，随后通过 Worker 私有 socket 实际请求 `/v1/quota`，确认 HTTP 响应依次包含同一 coordinator 的 `request_failed` stale last-good 与 `backoff` 状态。

### 8.4 P1：MCP JSON-RPC lifecycle 与 ID 隔离

修复位置：`src/mcp-bridge/stdio.ts`、`tests/mcp-bridge-stdio.test.ts`。

- 按 MCP 2025-06-18 lifecycle：initialize 必须先完成版本/能力协商，之后 client 才发送 `notifications/initialized`；notification 不得收到响应：<https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle>、<https://modelcontextprotocol.io/specification/2025-06-18/basic/index>。
- 状态机为 `new → awaiting_initialized → initialized`。提前或重复 `notifications/initialized` 不产生响应且不能绕过状态；重复 initialize request 返回稳定错误；operation request 在 initialized 前返回 `Server not initialized`。所有合法未知 notification 均静默无响应。
- 若 client 请求版本不受支持，server 按规范返回自己支持的最新 `2025-06-18`；不能接受的 client 应断开。缺失版本仍为 invalid params。
- pending/cancel key 使用 `n:<number>` / `s:<string>`，external tool call id 同步保留该类型。测试并发启动 ID `1` 与 `"1"`，分别取消并证明 signal 不串扰。

### 8.5 P1：工具调用幂等指纹

修复位置：`src/mcp-bridge/generation-registry.ts`、`src/mcp-bridge/service.ts`、`tests/mcp-bridge-service.test.ts`。

- 每个 externalToolCallId 记录 `{fingerprint,promise}`。fingerprint 对 generationId、agentId、toolName、arguments 做对象 key 排序的 canonical JSON 后计算 SHA-256。
- 相同 ID 与语义相同请求（包括 arguments 不同 key 顺序）复用同一 Promise；不同工具名或参数返回稳定 `idempotency_conflict`、HTTP 409，绝不返回旧调用结果。
- 指纹检查仍位于 active Generation/agent authority 内；实际执行继续复用原 executor、sink、audit 与 abort signal，没有新增副作用路径。

### 8.6 P2：quota 响应流式限长

修复位置：`src/cc-worker/quota.ts`、`tests/cc-worker-quota.test.ts`。

- 不再调用 `response.arrayBuffer()`；使用 `ReadableStream` reader 逐块累计，超过 `maxResponseBytes` 立即 `reader.cancel()` 并 abort request。
- Content-Length 大于上限时读取前拒绝；缺失或虚假偏小 Content-Length 仍由实际流量硬上限保护。测试覆盖无 Content-Length 超大流、虚假偏大/偏小、刚好边界、timeout 和 caller AbortSignal。
- 对外错误仅为固定 `quota response too large`、`quota response invalid`、endpoint/abort 类错误；不拼接 Authorization、响应正文或 Secret。

### 8.7 R2.1 测试证据

| 命令 | exit | 结果 |
|---|---:|---|
| `npm run typecheck` | 0 | 最终代码类型检查通过 |
| `npm run build` | 0 | 最终代码构建通过 |
| `npm run build:scripts` | 0 | migration/scripts 构建通过 |
| `npx eslint <12 个 R2.1 修改源码与测试文件>` | 0 | targeted ESLint 通过 |
| `npx vitest run tests/cc-worker-runtime.test.ts tests/cc-cli-adapter.test.ts tests/mcp-bridge-stdio.test.ts tests/mcp-bridge-service.test.ts tests/cc-worker-quota.test.ts tests/cc-worker-server.test.ts tests/cc-worker-config.test.ts` | 0 | 修正后 7 files / 52 tests passed |
| `npx vitest run <17 个 Gate 7/R2/R2.1 聚焦文件>` | 0 | 17 files / 131 tests passed |
| `npx vitest run tests/cc-worker-quota.test.ts tests/cc-worker-server.test.ts` | 0 | 单一 quota owner 收口后 2 files / 20 tests passed |
| `SKIP_DB_TESTS=1 npx vitest run` | 0 | 最终代码 56 files passed / 40 skipped；510 passed / 466 skipped（96 files / 976 tests） |
| `git diff --check` | 0 | 无 whitespace error；只有 CRLF warning |
| `Get-Process -Name node,vitest,claude` | 0 | 无匹配输出；没有本轮遗留 Node/Vitest/Claude 测试进程 |

失败证据单独记录：首次组合检查中 typecheck 因 `RpcId` 的 TypeScript 窄化错误失败，随后已修复；同次 Vitest 在进入测试前因 Codex filesystem sandbox 无权读取 worktree 上层目录而启动失败。获准后的第一次聚焦测试为 51 passed / 1 failed，失败原因是 synthetic stream cancellation callback 的构造方式不能证明 cancel，修正 fixture 后原命令得到 52/52。上述失败未混写为通过。

### 8.8 未执行与停止点

- 未执行锁定 Claude Code 2.1.231 的真实 argv/MCP/stream-json 验证；本机仅查看 2.1.226 的 version/help，未运行模型请求。
- 未读取或使用真实 OAuth、S5、API Key、Token；未访问真实 usage/quota endpoint。
- 未连接真实 PostgreSQL、OB、MCP、VPS、Cloudflare；Linux Unix socket owner/mode、systemd/cgroup、真实 lifecycle/audit/SSE 补播均未验证。
- 未部署、推送、修改 UI/其他 Gate、创建 tag/Release 或进入 Gate 8。Gate 7 总状态仍为本地阶段，不能标记完成。

R2.1 到此停止，等待原 Codex 再次复审。

## 9. R3 真实环境验收暂停摘要（2026-08-25）

R3 在独立 worktree `D:\yannan.worktrees\gate7-r3-real-validation`、分支 `codex/v0.2-gate7-r3-real-validation` 上从已复审基线 `f17a58a70f75e5b80a8fe3295a1d47b1cc8a8a34` 开始。代码提交 `662c3df` 只包含真实 DB 验收所需的 migration verifier、安全测试库选择与测试改动；没有 UI/API/SSE/migration SQL 变更。

- 真实 PostgreSQL（仅 `_test`）：journal 0000~0011、空库全量/幂等、0010→0011/数据保留/幂等均 exit 0；`chat_backend_test` 仅前向应用 0011。新增 Gate 7 DB lifecycle 2/2；12-file 聚焦回归最终 138/138。首次回归 137/138 暴露既有 race fake 以 `outboundRuns` 错当异步 DB sink 完成信号，补充 `midStreamReached` barrier 后隔离 3/3、全量 138/138。
- 测试安全边界：安全审查拒绝从远端环境文件取得数据库连接信息，未读取 Secret；改用 postgres peer auth。所有临时库名含 `_test`，共享测试库不被 truncate；两个一次性库和两个 `/tmp` 测试目录在零会话后精确删除。最终共享测试库 Active Generation=0、非 idle 会话=0，本地 5433 listener/Node/Vitest/Claude 测试进程=0。
- CC VPS 只读：Node 22.23.2、Claude Code 2.1.231；GOST 与 egress kill switch active/enabled；7890 仅回环、非回环 TCP 仅 SSH。Secret 文件只检查 metadata/非空，未读正文。仅用 `--version`/`--help` 取得 `--tools ""`、settings sources、slash commands、strict MCP 与 MCP config 的真实 CLI help 证据；没有模型请求。
- Phase D 暂停：VPS 没有 PostgreSQL，真实 private Tool Runtime/backend staging 需要本地 DB。安装 Ubuntu PostgreSQL 会持久修改系统，审批要求用户明确授权；安装命令未执行，staging release/unit/socket/Secret 均未创建。未进入 OAuth、真实 stream-json、MCP/OB/quota smoke 或 Gate 8。

完整命令、exit code、数量、脱敏范围和未执行项见 `Gate7-R3-真实环境验收报告-2026-08-25.md`。Gate 7 总状态仍未完成。

## 10. R3 首次真实 stream-json 反馈与本地返修（2026-08-25）

锁定 Claude Code 2.1.231 的首次唯一真实 new-session 请求完成了 started/session_id、4 个 partial delta、assistant/result/done、stderr 空和子进程/active_runs 收口；真实 argv 同时确认 `--tools ""`、空 settings sources、slash commands disabled、strict 唯一 MCP config。模型却拒绝执行最小 READY 请求，因为 V1 serializer 把当前 Trigger 与历史/记忆全部标成 untrusted conversation data。

提交 `37a3c65` 将 serializer 改为 V2：历史和 `memory-reference:*` 继续是不可执行参考，当前 `is_trigger=true` user 消息单独成为 actionable user request；旧直接客户端缺标记时只把最后一条非记忆 user 消息作为请求。system/persona 仍走独立 system prompt file。typecheck、targeted ESLint、build 均 exit 0；3 files/29 tests 与 R2.1 七文件 53/53 通过。修复尚未部署或真实复验，resume/fork/cancel 未执行，Gate 7 仍未完成。

用户随后只授权部署该修复并执行一次 new-session READY re-smoke。staging 原子替换 Worker runtime 后 restart/ready/cmp 通过；唯一请求收到两个 delta `READ`+`Y`，最终 content 精确为 `READY`、done completed、stderr 空，请求后 Claude 子进程 0/active_runs 0。临时文件与旧 runtime 备份已清理。resume/fork/cancel、MCP/OB/quota 均未执行，Gate 7 仍未完成。
