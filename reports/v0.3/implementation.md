# Yanlan v0.3 开发与验收记录

## 授权与基线

- 独立分支：`codex/yanlan-v0.3`，基线 `5a2210962f590d15a030d3db49e4678196e7fbea`。
- CC 既有 staging：`636d312`；基线包含该提交并领先 20 个提交。
- 既有 US2 正式环境、CC staging、数据库、附件、备份保持不变。
- RikkaHub Claude P 的进程、源码、配置、数据库、网络路由不可修改。
- 记忆按业务规则独立实现，不复制 AGPL 实现，不导入真实记忆，不编写 Skill。
- 不执行收费模型调用；Sonnet 4.5/4.6 未经真实验证时显示未验证。
- 最终生产入口切换和旧 US2 退役须提交一次集中确认。

## 实施与隔离

保留 Fastify / PostgreSQL / Drizzle / ChatRuntime / SSE 架构。新功能使用加法迁移，开发与测试只连接明确命名的独立 `_test` 数据库。验收实例与既有 staging 分开使用端口、数据目录和服务名称。正式目标为 CC 单机部署，后端与 Worker 分用户，复用 PostgreSQL 集群但隔离数据库与角色；不调整 GOST、Xray 或 Claude P。

## 功能与证据

各功能提交、测试命令、失败与限制在实施时追加。自动化通过不等于生产或真实模型验收通过。
