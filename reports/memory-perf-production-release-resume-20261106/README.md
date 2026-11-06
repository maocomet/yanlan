# 联合发布续发检查：NO-GO / NOT DEPLOYED

2026-11-06，执行 PR #21 任务书。本次在安装前安全门禁停止；没有安装模块、备份真实正文、数据库写入、迁移、服务重启或生产切换。

## 基线

- PR #21 任务书：`7ab0f4351a4fc77a61e5d664792bdf574c1da316`，全文已阅读。
- 独立执行分支以 PR #20 `f7bbc45af944ec37e854173541ccea164986532c` 为父提交，继承 PR #18 `fa1eebf2c4b42ec79fee7a2973b7542037c49d0b`。
- 实际前端/后端：`61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd`；自有 Worker：`7a9088b4137334951a1e52a411d32d0115d2009c`。版本来自实际进程/公开诊断，不是工作区 HEAD。
- 未合并 dev、未删除分支或 tag。业务代码、SQL、UI、Android 及原预检 fail-closed 逻辑未修改。

## 门禁

| 项目 | 结果 | 证据/限制 |
|---|---|---|
| APT 来源认证与二进制校验 | PASS | InRelease 签名 → Packages SHA256 → deb SHA256 完整匹配 |
| 安装依赖模拟 | PASS（仅此子项） | 只新增 PG16 pgvector，无升级/删除；不是安装许可 |
| 候选包安全 | FAIL | 0.6.0-1，CVE-2026-3172 未建立可信修复证据 |
| 原只读预检 | FAIL | PGVECTOR_UNAVAILABLE；37 条旧 journal 为候选精确前缀 |
| 安装前真实一致备份与隔离恢复 | BLOCKED / NOT_TESTED | 在候选安全门禁失败后停止，未复制私人数据 |
| 模块安装及实际扩展 smoke | BLOCKED / NOT_TESTED | 未安装、不运行生产 CREATE EXTENSION |
| 0037–0040 迁移、角色与兼容降级演练 | BLOCKED / NOT_TESTED | 不用旧环境结果代替本轮证据 |
| 最终完整 CI / Android Preview 兼容 | BLOCKED / NOT_TESTED | 仅复跑适用的 18 项预检安全测试；不能作为发布全套绿灯 |
| 生产切换和新版上线验收 | BLOCKED / NOT_TESTED | 当前入口 healthz 与诊断均 HTTP 200，仍是旧版本 |

## 解除条件

先为当前 PG16 确定一个经过全部相关公告审查、可验证签名及版本锁定的已修复二进制来源。当前配置的可信源只解析到 0.6.0-1。若方案需要新仓库/独立构建或共享 PG 变更，需另行审查授权；本轮没有擅自添加。0.8.2 修复本次 CVE，但不能据此认定它解决后续所有漏洞。

取得安全模块后，仍须从安装前真实备份恢复开始完成任务书全部门禁，不能直接续跑部署。新外发三项同意及午夜体检将保持默认 OFF；本轮未启用任何新功能、未调用付费模型。

详见 [模块安全](pgvector.md)、[备份](backup-restore.md)、[权限](migration-permissions.md)、[部署](deployment.md)、[回退](rollback.md)、[线上核验](postrelease.md) 及 evidence。本 PR 的 CI 只验证只读探针，不代表产品发布通过。
