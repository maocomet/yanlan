# 檐岚 Yanlan · Backend v0.1

多 AI 聊天前端后端。单用户自用，手机优先。v0.1 目标：可运行、可迁移、可测试、可部署，**尚未接入真实聊天 Provider**。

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

## 目录结构

```
src/
  config/      配置加载与校验（4.1）
  log/         结构化 JSON 日志与脱敏（4.1）
  server/      Fastify 服务、路由、中间件
  errors/      领域异常与统一错误信封（4.1）
  health/      /healthz /readyz /meta（4.1）
  auth/        单用户 Bearer Auth（4.2）
  audit/       AuditLog 基础（4.2）
  secret/      SecretStore 基础（4.3）
  db/          PostgreSQL / Drizzle（4.4+）
  repository/  数据访问层（4.6+）
  idempotency/ 幂等基础设施（4.7+）
  sse/         SSE 基础设施（4.8+）
  runtime/     Chat Runtime 边界（第五关）
  external/    External Runtime 协议层（4.9+）
  types/       共享类型
drizzle/       Drizzle migration SQL（4.5+）
scripts/       运维脚本
tests/         Vitest 测试
reports/       各阶段完成报告
deploy/        systemd / 部署骨架（4.10+）
```

## 状态

第四关施工中：`4.0` 项目骨架与本地工具链 → `4.3` SecretStore 基础接口。
