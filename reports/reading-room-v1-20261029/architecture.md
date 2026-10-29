# 书房 v1 · 正确基线与施工边界

基线为完整整合 `0f5e0c2`，在 `codex/yanlan-reading-room-v1` 通过保留祖先的 merge 纳入 dev@9c077f9 的任务书和设计 Skill（仅 7 个文档），不从旧 dev 回退业务。正式前后端只读核对 8c9021c，自有 Worker 7a9088b；当前不改变其运行态。

## 复用与设计

- 书籍原件、规范化章节/稳定段落哈希、逐角色进度、批注、房间、固定绑定及任务事件使用最小增量 PostgreSQL 结构。原文私有，分页读取，正文只渲染文本；ZIP 不落地解包、不执行 HTML/脚本，保留不可变原件及版本。
- 复用已有内部 conversation、Generation、工具事件/结果仓储、Runtime/原生 Fork 协调器及单会话 active 约束。每个参与助手拥有独立 child conversation；主会话绑定只作为身份来源和摘要目标。轮换、唤醒及通知回调必须明确排除共读内部 Generation。
- ReadingTask 持久化队列、触发幂等键、边界、子上下文检查点与结束状态；按 agent 安全排队，主聊天及轮换优先。无法确认的已启动付费请求不自动重发。不会通过杀死主任务获得容量。
- 结束先冻结、生成并持久化摘要，再事务投递唯一摘要；主会话后续有效历史只接收摘要，旧快照不回写。删除/归档或重绑定不改变任务冻结归属。
- 普通 API 使用独立有效历史；Claude P 从经归属/配置/Epoch/空闲校验的父绑定 Fork，首次捕获必须与父 Session 不同，继续仅 resume 子 Session，绝不覆盖父绑定。无法证明隔离时拒绝执行并阻止发布 Claude P 共读。

## UI 决策（yanlan-ui-design）

小屋原导航末尾追加书房，不调整现有顺序。书架 → 阅读页，书房设置统一管理逐助手绑定；正文沿用纸色/墨色/字体与原返回、小屋按钮。章节、参与助手及设置渐进披露。阅读页左下角入口打开轻量聊天面板，外部点击/Escape/Android 返回只收起，保留草稿、位置和生成。独读不唤醒；显式发送、用户批注聚合和受控随机事件分别调度。仅新消息加未读提示，不抢焦点。

## 参考核对

实际阅读 Coread 的 lib/epub.mjs 与 Co-Reading MCP 的 scripts/import_epub.py，参考其 spine 顺序、段落锚点、增量阅读/批注思路；两仓库 MIT。Tasogare LICENSE 的软件部分为 MIT，示例文学文本另有版权，不拷贝示例。仅适配可移植思想和成熟解析库，不引入三个独立服务。

- https://github.com/meowmana/coread
- https://github.com/idleprocesscc/co-reading-mcp
- https://github.com/EnhydrInk/tasogare

## 阶段、验证与阻断

1. 私有书库、导入安全、锚点与绑定；2. 阅读器/批注/浮层及权限工具；3. 隔离 Runtime/API/Fork 与持久调度；4. 检查点、结束摘要投递/恢复；5. 专项隔离数据库、模拟 Runtime 与手机尺寸浏览器验证；6. 必要备份实际隔离恢复、权限/保护项检查后才发布。

只跑新增域及与 Generation/工具桥/唤醒/轮换相关必要回归，不触发全量或 Android APK 构建。未满足 API/Fork 隔离、摘要幂等、权限/防剧透、迁移数据保留与回滚条件时不发布。不得改变 Claude 版本/可执行文件、代理环境、Xray/REALITY、出口、网络或无关服务。

本文件是施工计划，不是已实现或已上线声明。
