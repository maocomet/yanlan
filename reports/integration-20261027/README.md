# Yanlan 默认开发基线整合 · 2026-10-27

## 目标与边界

建立 `codex/yanlan-dev-baseline-integration`，以 PR 指向 `dev`。本轮不合并 dev、不删除远程分支、不改 Tag/Release、不部署、不访问真实聊天或记忆、不运行签名 Preview 工作流。

## 已完成的整合

- 只读审计 54 个远程分支：53 个已包含于 `codex/yanlan-quota-fcm-integration@dc9dd4b63db780fd1b740a5010dd48f1ddaabf12`，仅 dev 存在两项独有提交。
- 从 `dev@848b2b2efb30b0786555d022e932aa986b668285` 创建独立分支，以 merge `1f852b8318b8db7b221d99da1bb12fa6f4187d4d` 保留双亲历史。没有 reset、force push、cherry-pick 重排旧历史或机械合并所有分支。
- 唯一 add/add 冲突是 Preview 工作流登记壳；采用最新完整实现，原登记提交仍是祖先。开屏 handoff 内容相同。
- 业务、迁移、Android 原生代码、依赖锁、测试及脚本保持最新功能基线原样；仅更新 README、维护说明、环境示例注释与验证 CI。
- 综合回归增加 dev push 与 dev PR 入口（整合分支由 PR 触发，避免重复跑相同提交）；新增无 Secrets、无 Environment、无 Release 权限的 Android Debug CI。固定 Preview 工作流内容与签名分支权限不变。

详见 [完整分支表与候选归档范围](branches.md)、[机器可读快照](branches-before.json)、[保留检查](preservation-check.json)、[迁移哈希](migration-inventory.json)、[工作流清单](workflow-inventory.json)、[原 Release 清单](releases-before.json)、[CI/Tag 说明](ci-and-releases.md)、[明确归档候选名单](archive-candidates.md)。

## 功能保留与状态

| 范围 | 本次处理与状态 |
| --- | --- |
| 聊天、工具历史、附件、MCP、OAuth、自定义头 | 保留最新源码，不改协议或权限 |
| 记忆完整性、CAS/append_epoch、固定资料、观点确认、回忆 UI | 保留全部实现与迁移，不读取真实内容 |
| Skill、湖泊审核、Context Epoch、100K 自动轮换 | 保留当前实现，不复活旧午夜/分段流程 |
| 固定/空闲唤醒、FCM、已读和通知 outbox | 保留；用户已反馈手机通知测试通过，非本轮模拟测试推断 |
| Claude P 额度及授权续期 | 保留 Unix 路由修复、独立账号绑定与受限续期；后端真实查询通过，最终手机额度 UI 仍待确认 |
| Android Preview 3 | `52fc6f7`、versionCode 3、既有固定证书；用户已确认覆盖安装/资料保留/截图。本轮只构建不同身份 Debug，不更新已安装 Preview |
| 历史实验、未来功能 | 未发现独有未整合提交；历史被替代设计不重启。没有宣称向量记忆、做梦、原生完整多设备同步或 APK 在线更新已完成 |

## 实际生产与 Android 记录

只读核实：生产后端 `60a4b0bfff0b8ba8ada1d51d2a2444545f4df1a2`；纸页前端、自有 Worker 均为 `101ca5d16d54ddeed537d4a85dd42e14b7d501e5`。服务名称含 preview/review 不代表可以停用。本轮没有切换任何组件。

此前完整 CI `40449219566` 对后端 `60a4b0b` 成功；本轮仍重新执行全部检查，不能拿旧绿灯代替整合验证。Preview 3 固定签名与 APK 哈希证据见 [原交付报告](../android/preview3-20261026/delivery.md)，本轮不会将临时 Debug 签名冒充长期 Preview。

## 本轮验证

第一轮综合 CI **40471987866 success**：TypeScript、Lint、后端/脚本构建、安全扫描、168 文件 / 1666 用例、迁移升级/重入、虚构 pg_dump/pg_restore、应用角色、额度续期、浏览器和桥接全部通过。

Android CI **40471987977** 编译/JVM/Lint/官方签名验证通过，但产物上传因存储配额失败，没有可下载的 CI Debug 产物；本机亦构建成功（16 JVM 用例、0 Lint Error、21 现有 Warning）。证据补充后将再次跑相同 CI，以最终 PR Checks 为准。详见 [逐项验证与限制](validation.md)。

测试仅使用隔离 PostgreSQL、虚构数据和模拟 Provider。没有付费模型调用、真实记忆或生产迁移。Android 真机/FCM 投递不由本轮构建重新证明。

## 风险与审批事项

- PR 规模相对旧 dev 较大，因为它包含此前长期未归并的功能线；运行时代码相对最新功能基线没有变化。请按 `branches.md` 和保留哈希核对，不将大 diff 误认为本轮重写聊天。
- GitHub Android 产物配额可能影响 Debug 上传，必须单独标注；编译成功不保证可下载产物或真机验收。
- 签名 Environment 仍只允许 `codex/yanlan-android-preview-phase2`。即使合并 dev，也不能从新分支直接使用长期证书；未来调整需另行批准。
- 开发依赖已知告警按现有审计保留，不承诺零风险。没有在本轮改变依赖或掩盖测试失败。
- 等待用户确认后才能合并 dev；批量归档候选还须逐一确认部署/签名/回退引用。所有现存远端引用保留。

## 回退

未合并时关闭 PR 即可，现有 dev 和生产不变。若未来批准合并后需要撤销，新增 revert 提交保留历史，不 force push；本轮没有数据库或运行状态变化，代码回退不应触发数据库还原。后续生产发布仍必须单独执行数据备份、恢复演练和兼容代码回退流程，禁止用旧备份覆盖新用户数据。
