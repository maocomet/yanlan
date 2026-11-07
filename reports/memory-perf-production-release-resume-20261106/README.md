# DEPLOYED：智能记忆 v2 + UI 性能优化

2026-11-07 UTC，已完成统一生产发布。**实际前端、后端及本次自有 Claude P Worker 均运行 `3ba46063d7dc36bba1c2a77b0329074acdd40eb1`**，来自进程入口/工作目录、BUILD_ID 与公开资源版本交叉核对，不是工作区 HEAD 推断。迁移由 37 条（0036）增至 41 条（0040），完整 SQL hash/时间戳匹配，pgvector 0.8.7。

新 Embedding 三项外发授权与午夜体检保持 OFF。没有付费模型烟测、真实私人记忆外发、数据还原覆盖、Session 删除、Claude 版本或代理变更、签名 APK 构建；没有合并 dev 或删除分支/tag。

## 验证与证据

| 门禁 | 结果 |
|---|---|
| 官方模块签名/哈希、ABI/JIT/ANN、仅增模块，无 PG 升级/重启 | PASS |
| 安装前及临近切换的真实加密备份、独立无 TCP 实例实际恢复 | PASS；最新 75 表/ACL/FK、2381 文件/链接一致 |
| 原子 0037–0040/权限/writer 激活、失败回滚及独立最小权限角色 | PASS |
| 正常→新 schema 只读→再升级，CAS/append epoch/新数据保留 | PASS |
| 实际发布 SHA 完整 CI | PASS；记忆 125、聊天 310、恢复/UI/Android Debug |
| 四套前端同一真实虚构后端，含旧 Preview 3 | PASS；每套 3 样本，117 断言 |
| 生产运行版本、后端 ready、权限隔离、私有接口未登录拒绝 | PASS；ready 200，未登录 401 |
| 两个现有公开入口首页/健康/诊断资源 | PASS；HTTP 200，资源版本均为实际发布 SHA |
| 切换期间原始记忆、修订、Session、Epoch、聊天/附件保护 | PASS；与实际恢复库比较 12 表一致 |
| 实体手机、真实 API/Claude 对话、新外发模型效果 | NOT_TESTED，待用户验收 |

- [最终安全 CI](https://github.com/maocomet/yanlan/actions/runs/42314902816)
- [最终完整 CI](https://github.com/maocomet/yanlan/actions/runs/42314902829)
- [上线回执](evidence/actual-release-receipt.json)、[备份恢复](evidence/final-backup-restore.json)、[联合浏览器证据](evidence/final-ci-browser-comparison.json)、[公开入口](evidence/postrelease-public-health.json)。
- 实际进程构建不包含后续运维脚本修正/报告提交；后续提交必须与已部署 SHA 区分，不以文档 HEAD 充当运行版本。

## 发布中发生的异常（未隐藏）

第一次切换的 `zz-...` drop-in 被既有更晚排序的历史配置覆盖：新 schema 已提交，但旧入口仍生效，预设只读入口也被覆盖。发现后立即停止本次后端，以保全数据；改用本次专属、实际确认排序生效的 `~...` 文件，启动前核对 systemd 合并后的 ExecStart/WorkingDirectory，成功恢复新版本只读服务。

恢复过程中又命中前端重启后的版本检查竞态，补上“实际 HTTP 资源版本已就绪”条件；维护门禁结束阶段也曾失败，但首次没有保留足够详细的底层原因，**不将其认定为已证实的数据库锁故障**。保留门禁和只读保护，最终在应用暂停状态成功清理临时 DDL，再恢复正常服务。没有强停真实模型任务、恢复旧数据库或丢弃新记录。版本/权限/默认开关检查之后重新通过。

本分支追加运维修正和回归：覆盖文件优先级、启动前真实合并命令核验、前端就绪等待、结束门禁的空闲/暂停步骤、原始失败阶段保留。业务运行产物仍是已通过完整 CI 的 `3ba4606`。

## 手机验收

1. 重新打开/刷新 `miao.maomao.im`，确认诊断资源版本 `3ba4606`；不用清站点数据。
2. 新建虚构对话，分别检查普通 API、Claude P 的发送/流式/思考与回忆/停止/返回恢复；这些真实模型用量由用户自主触发。
3. 打开伙伴记忆，查看四卡、星空/天空/海洋/湖泊、关联与待办设置，确认未主动打开新外发/体检。
4. 长会话向上续读、共读、附件和语音检查；发现异常保留 request_id/generation_id。

本轮没有重签 APK。现有 Preview 3 的旧聊天/离线功能已自动验证兼容，但它的本地静态资源不会自动获得全部新版记忆页面；新版 UI 先用 PWA 验收。未冒充手机安装/真实 Provider/真实 FCM 验收。

详见 [模块](pgvector.md)、[备份](backup-restore.md)、[迁移权限](migration-permissions.md)、[切换](deployment.md)、[回退](rollback.md)、[线上检查](postrelease.md)。早期 NO-GO 原始证据保留在 Git 历史及 evidence，不代表最终未部署。
