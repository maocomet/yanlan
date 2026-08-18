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

## 冒烟验证

```bash
curl http://127.0.0.1:4000/healthz   # -> 200 { "status": "ok" }
curl http://127.0.0.1:4000/meta      # -> { service, version, build }
```

## 环境变量

见 [.env.example](.env.example)。复制为 `.env` 用于本地开发；**真实密钥只写服务器端 `/etc/yanlan.env`（0600），绝不进入 Git / 日志 / 报告 / 错误响应。**

真实 Provider 凭证经 **SecretStore persistence adapter**（`provider_connection` 表 `api_key_ciphertext` BYTEA 加密落库）管理：`POST /api/v1/provider-connections`（`api_key` 仅写不返）→ 绑定 `PUT /api/v1/agents/:id/runtime`（`runtime_type` ∈ `openrouter` / `glm` / `external` + `provider_connection_id` / `external_runtime_config_id`）。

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
  routes/      API 路由：conversation / message / message-edit / generation / agent / runtime-config / provider-connection（5.1–5.7）
  types/       共享类型
drizzle/       Drizzle migration SQL（4.5+）
scripts/       运维脚本（migrate / seed 等）
ops/           systemd / 部署 / 备份恢复（4.10 / 4.11）
tests/         Vitest 测试
reports/       各阶段完成报告
```

## Chat Core 主链路

```
用户连续发消息 → POST /conversations/:id/messages（可限时编辑 + revision）
  → POST /conversations/:id/generations（自动/显式 Trigger，创建即快照，single-active，Idempotency 重放先于并发）
  → ContextAssembler 组装因果正确 Model Context（System Prompt + 历史 + Trigger，确定性截断）
  → RuntimeRegistry 解析 runtime_type（openrouter / glm / external）→ 真实 Provider 流式生成
  → SSE 实时输出（generation.started → message.started → text.delta* → message.completed → generation.completed）
  → assistant 消息 + output link + usage 落库（同一 DB 事务）
  → abort（DB terminal CAS 裁决，幂等） / retry（复用原快照，不重读新 Context）
```

## 状态

**第五关完成**（2026-08-18）：Chat Core 主链路 + 真实 OpenRouter / GLM 端到端跑通；真实 Provider 最小成本门禁 PASS；全量测试 VPS 31 文件 / 363 条全绿。Tool Runtime / MCP / 馥夏 / Tavily 属第六关，Avatar / UI 属后续关卡，未提前实现。
