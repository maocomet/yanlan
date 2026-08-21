# 檐岚 Yanlan · Backend v0.1

多 AI 聊天前端后端。单用户自用，手机优先。v0.1 目标：**Chat Core 主链路可跑通、真实 Provider（OpenRouter + GLM）端到端、服务重启后记录完整**。

## 快速开始

```bash
npm install
npm run build
npm run lint
npm run test
npm run start        # 启动于 http://127.0.0.1:4000
```

`npm test` 包含 PostgreSQL 集成测试，默认要求 `TEST_DATABASE_URL` 指向
`chat_backend_test`；也可显式设置 `TEST_DB_SSH_HOST=<ssh-host-alias>` 使用远端测试库。
缺少测试库会直接失败，避免把集成测试跳过后误报“全绿”。若本次明确只验证非数据库单元测试，
可显式设置 `SKIP_DB_TESTS=1`，测试输出会标出 skipped，不能作为发布验收结果。

**启动前数据库前置（首次 / 升级后）**：

```bash
npm run db:migrate  # 应用 drizzle/ 版本化 migration（幂等；需 DATABASE_URL）
```

- migration 为空库可全量执行（0000~0003），重复执行自动跳过（不报重复对象错误）；
- 发布前 Migration 验证（空库全量 + 旧库升级 + 数据保留断言）：`npm run verify:migrations`（需 DATABASE_URL，自动建/删临时库）。

## 冒烟验证

```bash
curl http://127.0.0.1:4000/healthz   # -> 200 { "status": "ok", version, build, uptime_s }
curl http://127.0.0.1:4000/meta      # -> { service, version, build, node, started_at }
curl http://127.0.0.1:4000/readyz    # -> 200 { status:"ok", checks:{config,db} } | 503 not_ready
```

`/readyz` 检查关键配置（`database_url` / `auth_token` / `secret_master_key`）+ DB `SELECT 1`；配置缺失或 DB 不可达 → 503（详见 [docs/troubleshooting.md](docs/troubleshooting.md)）。

## 环境变量

环境变量清单见 [.env.example](.env.example)（复制为 `.env` 用于本地开发）。**真实密钥只写服务器端 `/etc/yanlan.env`（0600），绝不进入 Git / 日志 / 报告 / 错误响应。**

清单包含：`HOST` / `PORT` / `NODE_ENV` / `LOG_LEVEL` / `LOG_REDACT` / `MAX_REQUEST_BODY_BYTES` / `AUTH_TOKEN` / `AUTH_TOKEN_PREVIOUS` / `SECRET_MASTER_KEY` / `DATABASE_URL` / `AVATAR_DATA_DIR` / `RATE_LIMIT_ENABLED` / `RATE_LIMIT_GLOBAL_PER_MIN` / `RATE_LIMIT_MESSAGES_PER_MIN` / `RATE_LIMIT_GENERATIONS_PER_MIN` / `RATE_LIMIT_UPLOAD_PER_HOUR`。

真实 Provider 凭证经 **SecretStore persistence adapter**（`provider_connection` 表 `api_key_ciphertext` BYTEA 加密落库）管理：`POST /api/v1/provider-connections`（`api_key` 仅写不返）→ 绑定 `PUT /api/v1/agents/:id/runtime`（`runtime_type` ∈ `openrouter` / `glm` / `deepseek` / `external` + `provider_connection_id` / `external_runtime_config_id`）。MCP / Search / External 的 token 同样加密落库（`auth_token_ciphertext` / `api_key_ciphertext`），DTO / 日志 / 事件只含 `*_ref`。

## 目录结构

```
src/
  config/      配置加载与校验（4.1）
  log/         结构化 JSON 日志与脱敏（4.1）
  server/      Fastify 服务、路由、中间件、装配（app.ts / start.ts）
  errors/      领域异常与统一错误信封（4.1）
  health/      /healthz /readyz /meta（4.1）
  auth/        单用户 Bearer Auth（4.2）
  audit/       AuditLog（4.2）
  secret/      SecretStore（4.3）+ ProviderConnection Secret persistence adapter（5.7）+ 连接测试（5.7/5.9）
  db/          PostgreSQL / Drizzle（4.4+）
  repository/  数据访问层（4.6+）
  idempotency/ 幂等基础设施（4.7+）
  sse/         SSE 基础设施与实时总线（4.8 / 5.4）
  runtime/     Chat Runtime 核心层：接口 / canonical types / Registry / error 映射（5.0）、
               OpenRouter Runtime（5.8）、GLM Runtime（5.9）、共享 SSE 解析与重试策略（5.9）
  external/    External Runtime 协议层（4.9）
  chat/        Generation 创建 / 生命周期编排 / abort / retry / 快照（5.3–5.6）
  context/     ContextAssembler / Trigger selector / 因果历史 / 确定性截断（5.2）
  routes/      API 路由：conversation / message / message-edit / generation / agent / runtime-config /
               provider-connection / search-provider-config / mcp-server / agent-mcp-link /
               external-runtime-config / avatar / tool-call
  avatar/      Avatar 图库服务 / 磁盘存储 / set_my_avatar 工具（7.1 / 7.2）
  mcp/         MCP 工具发现 / 执行 / Secret 服务（6.4–6.6）
  search/      Search Provider（Tavily）Secret 服务（6.3）
  external-runtime/ External Runtime Secret 服务（7.3）
  tools/       Tool Runtime：registry / executor / 摘要（6.0–6.2）
  types/       共享类型
drizzle/       Drizzle migration SQL（4.5+，0000~0003）
scripts/       运维脚本（migrate / verify-migrations / seed / cleanup 等）
ops/           systemd / 部署 / 备份恢复（4.10 / 4.11）
docs/          长期文档：API（api.md）/ Event Schema（events.md）/ 故障排查（troubleshooting.md）
tests/         Vitest 测试
reports/       各阶段完成报告
```

## Chat Core 主链路

```
用户连续发消息 → POST /conversations/:id/messages（可限时编辑 + revision）
  → POST /conversations/:id/generations（自动/显式 Trigger，创建即快照，single-active，Idempotency 重放先于并发）
  → ContextAssembler 组装因果正确 Model Context（System Prompt + 历史 + Trigger，确定性截断）
  → RuntimeRegistry 解析 runtime_type（openrouter / glm / deepseek / external）→ 真实 Provider 流式生成
  → SSE 实时输出（generation.started → message.started → text.delta* → message.completed → generation.completed）
  → assistant 消息 + output link + usage 落库（同一 DB 事务）
  → abort（DB terminal CAS 裁决，幂等） / retry（复用原快照，不重读新 Context）
```

## 文档

- **API 文档**：[docs/api.md](docs/api.md) —— 各端点方法 / 路径 / 请求体 / 响应 DTO / 错误码；认证（Bearer）与幂等（`Idempotency-Key`）约定。
- **Event Schema**：[docs/events.md](docs/events.md) —— 9 业务事件 + ping 的 payload 字段、三终态语义、`seq` / `Last-Event-ID` / `after_seq` 重放。
- **故障排查**：[docs/troubleshooting.md](docs/troubleshooting.md) —— 启动失败 / DB 不可达 / readyz 503 / Provider 401·429·5xx / MCP 不可达 / External 下线 / SSE 断连 / 头像上传失败 / 磁盘·DB 水位告警。
- **部署运维 / 备份恢复 / 磁盘 DB 检查**：[ops/README.md](ops/README.md) —— systemd 部署 / 回滚（4.10）、数据库备份与恢复（4.11，`yanlan-backup` timer）、磁盘 / DB 大小只读检查（8.2，`yanlan-diskcheck` timer）。

## 状态与能力清单

**第九关完成**（2026-08-20）：端到端集成测试（四路线组装 + 真实 Provider 短链 PASS）+ 发布前检查（Migration 空库 / 旧库升级 + Key 扫描 0 命中 + 文档齐备）。`v0.1-backend` tag / release 与连续运行 2~3 天为人工门禁项（9.2）。

- **第五关 · Chat Core 主链路**（2026-08-18）：真实 OpenRouter / GLM 端到端；真实 Provider 最小成本门禁 PASS；全量测试 VPS 31 文件 / 363 条全绿。含会话 / 消息 / 限时编辑 + revision / Generation 创建（快照 + single-active）/ SSE 流式 / usage 落库 / 服务重启完整读取 / 单代 multi-bubble。
- **第六关 · 工具路线**：Tavily web_search（6.3，Secret 加密落库）→ 结果写 tool_call → 同代回灌继续；MCP Server 读 / 写（6.4–6.6，fake / 测试 MCP）；工具失败工具级错误（6-5，search_error / mcp_error 不终结 Generation + Message 零丢失）。
- **第七关 · 头像与 External**：头像图库上传 / 列表 / 软删 / 当前头像 / content 读取（7.1）；`list_avatar_gallery` / `set_my_avatar` 工具（7.2，身份边界）；用户普通设置 API 不可替 AI 直接换头像（7-3）；External Runtime Mock 全链路 + 下线 fail-closed 明确错误（7.3 / 7.4）。
- **第八关 · 稳定性与运维**：正式 MIME / 尺寸校验（8-1）、内存滑动窗口 rate limit（8-2，`RATE_LIMIT_*`）、Agent 工具集权限边界 + `ctx.agentId`（8-3）、`database_error` 实际映射 + 信封完整性（8-4）、磁盘 / DB 只读检查（8-5，`[diskcheck]`）、客户端断开硬编码 continue（8-6）、故障注入全模拟（8-7）、零 Redis / 分布式（8-8）。
- **第九关 · 端到端 + 发布前检查**（9.0 / 9.1）：四路线组装 E2E（聊天 2+ assistant / 工具 web_search + MCP 读 + 写 / 头像 / External）+ 真实 Provider 短链（OpenRouter + GLM，成本如实）+ Migration 空库 / 旧库升级验证 + 仓库 Key 扫描 0 命中 + 文档齐备。
