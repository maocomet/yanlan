# Kiro P1 合并与生产部署任务书

日期：2026-12-01
执行：AGY / Codex（按用户指派）
前序：
- P1 交付：分支 `feat/kiro-cli-provider-p1`（`d9b112d`），报告 `docs/reports/kiro-p1-provider-result-20261201.md`（该分支内）
- 业务线：`codex/yanlan-android-preview-phase2`（基线 `d6e67c7`，开工前 fetch 以最新为准；禁止从旧 `dev` 开发）
- 异地备份：Codex 已完成 R2 异地备份整批上传与回读/解密校验（用户转述：48/48 组、两轮合计 57 组 25.85 GiB、CC 根盘可用 44.27 GiB、服务零重启）；执行方开工前须在 CC 上复核备份索引与最近恢复点状态，并在报告中引用复核结果，不凭转述直接部署。

## 0. 启动门禁

1. 用户明确说「合并部署」后才开始；没有确认不合并、不部署。
2. 合并前在隔离环境重跑 P1 报告 §3 的专项与回归套件（Kiro 13 项 + 既有 196 项），全绿才合并。
3. 生产部署窗口由用户指定；部署全程不重启 PostgreSQL，不中断 Claude P Worker 现有会话（后端重启如不可避免，须在窗口内且提前报告）。

## 1. 合并

- 将 `feat/kiro-cli-provider-p1` 合并进 `codex/yanlan-android-preview-phase2`（先 fetch，冲突只解 Kiro 相关文件，不顺手重构）；迁移 `0052` 随合并进入业务线。
- 合并后在业务线重跑 typecheck / build / lint / verify:migrations 与 Kiro 专项测试，结果写入报告。

## 2. CC 生产部署（单路按需，硬约束）

1. 在 CC 生产机隔离目录安装官方 `kiro-cli 3.8.0`（同 P0 隔离方式：独立 home/config/data/state/cache，权限 0700，关闭自更新/遥测/知识库），记录版本与磁盘占用；不写系统目录、不改 shell 配置。
2. 登录：由账号持有人本人在 CC 隔离目录完成 device flow（使用已切换的学生账号）；执行方不索取、不保存、不输出凭据。登录后核对 `whoami`（脱敏）与模型目录含 `claude-sonnet-4.5`。
3. 后端配置：`KIRO_CLI_ENABLED=true`，`KIRO_CLI_MEMORY_MAX_MB=1024`，空闲回收 300s，单路串行；二进制/隔离目录/工作区路径与 P1 配置项一致。部署方式沿用现有发布流程（备份优先：部署前确认最新本地恢复点 + 异地副本可用）。
4. 每个助手的人设 steering 按 P1 实现写入各自受控 `cwd`；首次启用只绑用户指定的一个助手做冒烟，其余助手保持原 provider。
5. PWA：随后端发布更新 PWA 静态资源（`reply-usage.js` credits 显示）；APK 本轮不重打包。

## 3. 生产冒烟（真实账号，最少量 credits）

- 用 Sonnet 4.5 完成 2 轮真实对话：流式、credits 显示、耗时、人设无 Kiro/AWS 自称泄漏；取消 1 次验证终态与 credits=null。
- 验证工具请求被拒绝（fail-closed）、`autopilot/contentCollection` 已强制关闭。
- 记录进程树 PSS 峰值与空闲回收行为；关闭开关演练一次（`KIRO_CLI_ENABLED=false` 重启后 provider 不可用、历史消息可读、子进程 0）。

## 4. 交付与回退

- 报告 `docs/reports/kiro-p1-deploy-result-20261201.md`：合并 commit、测试结果、CC 安装/登录状态（脱敏）、冒烟结果、资源占用、回退演练、未完成项。提交到业务线或文档分支（按仓库惯例，先 fetch，不 force push）。
- 回退：`KIRO_CLI_ENABLED=false` 重启后端即停用 Kiro（迁移 0052 向后兼容，不回滚 DB）；如需完全回退代码，走现有发布回滚版本。
- 不得提交凭据、真实聊天内容、个人信息。完成后停住等用户验收，不自行扩大启用范围（不批量绑助手、不开唤醒/通话/记忆整理）。
