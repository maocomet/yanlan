# 真实生产只读准入

结论：**NO-GO，PGVECTOR_UNAVAILABLE**。以实际运行后端的进程环境识别连接，不凭数据库或服务名称含preview/test推断用途。没有调用付费模型或查询聊天/记忆正文。

## 运行构建

| 单元 | 实际进程路径SHA / BUILD_ID | 状态 |
| --- | --- | --- |
| yanlan-paper-ui-review | `61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd` | active/running |
| yanlan-diary-connected | `3e7bb54a32c2d617c94c9205cf7a6974734a24cb` | active/running，备用，不能冒充主前端 |
| yanlan-v03-preview | 路径与进程BUILD_ID均`61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd` | active/running |
| yanlan-v03-worker-preview | `7a9088b4137334951a1e52a411d32d0115d2009c` | active/running；只读，未升级/重启 |
| cloudflared-yanlan-cc-staging | 未声称其应用SHA | active/running，未修改 |

本轮使用现有获授权sudo运维入口读取/proc，补齐#18当时受限的实际进程证据。初次普通工具沙箱的no-new-privileges不是主机无权限；经已批准运维上下文后读取成功。没有新增sudo授权、修改文件权限、猜SSH地址或读取无关项目配置。

## 数据库与能力

- PostgreSQL `16.15`、`UTF8`；连接来自实际后端进程的Unix socket，使用原服务OS身份和原应用角色 `yanlan-v03`。URL仅在内存/子进程环境，不在argv、终端或Git中。
- 数据库约469MiB，采样连接11/100；不是容量/性能承诺。初步文件系统剩余约22GiB，尚未完成数据库/附件/Skill/备份独立容量规划。
- journal共37条，hash与时间戳逐项等于候选前37条；待执行 `0037_memory_vector_shadow`、`0038_memory_hybrid_recall`、`0039_memory_relations`、`0040_memory_checkup_todos`。不是旧性能staging的18条迁移。
- 应用角色非superuser、无CREATEROLE，可在本数据库CREATE。当前记忆/消息写入能力清点包含应用、postgres管理员及预定义pg_write_all_data（NOLOGIN角色，不是额外应用账号）；不能把数据库owner的CREATE权限当作已具备安装系统模块能力。
- reader/worker两个受限连接尚未配置；新增v2表尚不存在。最终新表授权、列级正负权限、所有writer的原子触发器激活仍未在生产执行/验证。
- 采样时Generation只有终态，没有pending/running/streaming；这不是维护窗口预留。唤醒/轮换/上传与临近触发任务尚未完成最终空闲门禁，不声称可以现在切换。

## pgvector硬阻断的独立交叉证据

| 读项 | 结果 |
| --- | --- |
| 实际生产实例pg_available_extensions中的vector | 无记录 |
| pg_extension中的vector | 未安装 |
| 对应PG16 vector.control | 不存在 |
| 对应PG16 vector.so | 不存在 |
| postgresql-16-pgvector发行版包 | 未安装 |

见[evidence/production-preflight.json](evidence/production-preflight.json)及[vector-prerequisite.json](evidence/vector-prerequisite.json)。这是当前实例的能力缺失，不能用先前隔离实例可用的pgvector替代，也不能只用CREATE EXTENSION解决。

## 可复现只读探针

`ops/v03/memory-v2-release-preflight.py --candidate <受审工作树>` 只能收集固定allowlist目录/聚合与对照迁移文件，不提供SQL输入、迁移/授权/重启/备份子命令。需通过现有授权运维身份运行，不要求开放配置给普通用户。

PSQL使用`-X`、默认只读、4秒语句/1秒锁超时、8秒子进程上限；保持原连接TLS策略。凭据不在argv；原始错误不打印。系统客户端用绝对路径，修复初次探针在最小PATH下找不到runuser的问题，并新增回归。真实重跑返回**退出2/NO-GO/PGVECTOR_UNAVAILABLE**，37条前缀核对成功。

18项测试覆盖扩展缺失、迁移hash/时间戳/未知迁移、活跃状态未知/运行中、版本/编码、服务移动、应用过高权限、连接位置、参数转义/TLS、凭据与错误脱敏。即使只读条件满足，探针最多返回`NOT_READY`，**不能证明备份/回退/Android/整套发布已通过**。

本轮没有重跑全量业务/浏览器/Android构建：首个生产门禁已失败，业务源码未改。#18 CI是历史通过依据，不冒充当前发布HEAD新一轮全量验收。需要恢复发布时必须重新完成任务书规定的全套检查。
