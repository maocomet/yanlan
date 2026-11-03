# 整合验证与证据

## 第一轮整合提交 e0ea6a0

- [综合 CI 40471987866](https://github.com/maocomet/yanlan/actions/runs/40471987866)：**success**。
- [Android CI 40471987977](https://github.com/maocomet/yanlan/actions/runs/40471987977)：编译/JVM/Lint/官方 APK 校验成功；**产物上传失败**（GitHub Artifact storage quota），未创建备用 Release。
- 原始脱敏 job/step 元数据见 `ci-regression-e0ea6a0.json` 与 `ci-android-e0ea6a0.json`。注意 GitHub API 对 continue-on-error 步骤的 conclusion 可能显示 success；下载该次日志可看到上传的真实 outcome=failure。不能仅根据 job 绿灯宣称产物可下载。
- PR 打开前产生的重复 push runs `40471918228` / `40471918230` 被主动取消以节省重复资源，不是测试成功证据。后续入口只保留 dev push 与 dev PR，避免同一整合提交双跑。

| 检查 | 实际结果与范围 |
| --- | --- |
| TypeScript / ESLint / 后端与维护脚本构建 | CI 与本机通过 |
| npm audit 门禁 | 生产依赖 0 已知告警；全依赖 6 项 moderate，仅开发工具链；high/critical=0，不代表零风险 |
| 全量 Vitest | CI **168 文件、1666 用例全部通过，无 skipped**；真实隔离 PostgreSQL 与模拟 Provider |
| 迁移连续性 | 33 项 0000—0032；空库、重入、0010/v0.1/0012 升级通过；60 表、31 关键索引、28 CHECK |
| 升级/恢复/降级 | 虚构 0030→0032、实际 pg_dump/pg_restore、数据保留、禁用功能代码回退、再次升级均通过 |
| 应用角色权限 | 独立测试应用角色 SELECT / INSERT / UPDATE 验证通过，不用管理员权限冒充应用权限 |
| Claude P 额度续期 | 12 项 Python 隔离安全测试通过；无真实 Token 输出或收费模型调用 |
| Node 诊断与缓存 | 诊断记录、隐私脱敏、事件 hooks 与缓存测试通过 |
| 浏览器 | rotation-local / rotation / Skill / wakeup / 唤醒权限 / Preview3 状态 / 额度 / 原聊天 / 诊断 / 开屏全部 CI 通过 |
| Android JavaScript/资源 | 本地完整 UI 打包、桥接、离线与通知浏览器 mocks 均通过；不冒充真机推送 |
| Android 原生构建 | 本机与 CI 均完成 DevelopmentDebug JVM / assemble / Lint；本机 16 项 JVM 用例全部通过 |
| Android Lint | 本机 0 Error、0 Fatal、21 Warning；完整类别/消息见 android-lint-summary.json，不隐藏既有警告 |
| APK 身份 | 官方 apksigner + aapt 通过；独立 `.debug` 包，不使用 Preview JKS；本机元数据见 android-debug-report.json |
| 保留核对 | 原 54 个远程分支 SHA 未变且全是整合祖先；dev 未变；业务/迁移/锁文件与最新功能基线相同 |

本机 Debug 在 merge `1f852b8` 时打包，之后仅文档/CI/注释变更，原生/UI/runtime 源码相同；不能把该 Debug 当作签名 Preview 3 更新包。当前已安装 Preview 3 不受影响。

## 证据整理后复验

本报告与工作流补充提交后，同一 PR 会再次触发综合与 Debug CI。最终状态以 [PR #1 的 Checks](https://github.com/maocomet/yanlan/pull/1/checks) 和 PR 描述中补录的运行 ID 为准，不将这段文字当成尚未结束任务的成功证明。

第二轮只补充证据与验证工作流：共享按分支的并发组、避免 PR/push 双跑、产物失败显式 warning、在 Summary 保留公开 APK 签名/哈希元数据。没有改变测试范围、略过失败或修改业务行为。

## 未由本轮证明

- 没有生产迁移、部署、真实模型收费调用或真机测试；因此本轮不能重新证明手机 FCM 每次及时投递、额度手机界面或 Preview 覆盖升级。
- Preview 3 的手机安装/资料保留/截图与通知是用户此前反馈通过，明确区别于本轮自动化。
- Android 的 21 项现有警告及根开发依赖 moderate 告警保留后续维护，不以批量升级/删功能掩盖。
- GitHub 产物配额尚未解决。本次目标是基线/验证，不擅自清理旧产物、购买存储或发布替代 APK。
