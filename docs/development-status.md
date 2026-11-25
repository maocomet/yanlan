# 檐岚开发与发布进度

核对日期为 2026-11-25。当前完整产品代码基线为 `20a007f`，后续开发从 GitHub 的 `codex/yanlan-android-preview-phase2` 核对并接续。仓库默认分支仍为 `dev`。更新此页时分别记录产品代码、运行版本、验收方式和仍在仓库外的工作。

## 实际发布状态

| 组件 | 版本 | 本次核对 |
| --- | --- | --- |
| 正式 PWA | `20a007f` | CC 前端进程运行目录与公网首页脚本版本一致。发布范围内 507 个 Git 文件与运行目录逐个核对 SHA-256，全部一致。 |
| Android Preview 6 | `20a007f`，版本 0.4.0-preview.6 | 固定签名 CI 成功，APK 和验收报告在私有草稿 Release。发布时已回下载核对原签名、包名、升级版本、既有迁移和 243 项资源。实体手机覆盖安装与操作手感待验收。 |
| 正式后端 | `e44193b` | CC 服务运行中。与完整产品基线比较，src、drizzle、根 package.json 和依赖锁均一致。 |
| Yanlan Worker | `fe28e6d` | CC 服务运行中。该版本与完整产品基线的 src/cc-worker 目录一致。 |

[Preview 6 发布及验收报告](https://github.com/maocomet/yanlan/releases/tag/untagged-cf565318651b8a32c163) · [固定签名构建](https://github.com/maocomet/yanlan/actions/runs/45563314357)

## 已整合的产品进度

| 进度 | 已交付内容 |
| --- | --- |
| 记忆待办与聊天显示 | 今日待办星图、移除暂缓选项、语音与表情混排、移动端整页滚动修复。见 [11 月 24 日正式发布记录](../reports/ui-memory-release-20261124/release.md)。 |
| 输入框与小宠物 | PWA 键盘视口、两只输入框宠物及后续微调；Android 已集成。 |
| 发送与接收 | PWA 缩小发送时更新范围；Android 分开保存草稿与提交记录，按完整 SSE 事件交付流式回复。 |
| 聊天导航 | 双端会话列表按需刷新，返回保留位置，连续点击去重；附件读取与正文显示解耦。Android 后台同步保留输入框与草稿。 |

## 开发机与远端盘点

- 核对 9 个注册工作区、所有本地分支及 stash。盘点时共有 8 个未跟踪文件，集中在旧的 yanlan 工作区：better-layout 五个文件、frontend-design 两个文件（均在 .agents/skills 下），以及根目录 skills-lock.json。它们属于本地开发工具。其余 8 个工作区干净，所有工作区均无已跟踪文件改动；本地分支独有且未推送的提交数为零，stash 为空。
- 仓库外的 pixel-pals 目录含 Clawd 和 Codex 各两份喝水、跳跃 SVG，以及预览 HTML 和 ZIP。四份 SVG 的精确内容在本次核对的 Git 历史中均未找到。
- 对照完整产品基线，远端尚有 9 条独立任务书分支（各自独有改动均在 docs 下），以及已推送的 pets/codex-clawd-demo 独立演示分支。正式聊天内宠物已随 PWA 和 APK 发布。历史 PR 的打开状态不能直接代表实际部署状态。
