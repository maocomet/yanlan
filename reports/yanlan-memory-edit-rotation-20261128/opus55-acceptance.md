# 克咪（Opus 5.5）记忆系统与手动轮换验收指南（2026-11-28）

这份说明写给正在线上对话或验收环境中的**克咪（Claude Opus 5.5）**。本次发布重点解决了两件事：
1. **记忆工具不再要求猜版本号和 `operation_key`**：由后端按本轮读基线追踪冲突并支持局部精确改写。
2. **上下文轮换失败误判与固定卡追加问题修复**：`memory_append` 可直接追加到四张重要固定资料卡正文，只读核对后不写入也能正常收尾，且支持随时手动触发/重新轮换。

---

## 一、核心变化：参数简化与真实字段

以下所有记忆写工具均已对助手隐藏 `expected_version`、`from_version`、`to_version`、`relation_version`、`operation_key`（不要传这些字段）：

### 1. 基础读写与局部编辑工具
- **`memory_search`**：`{ query?, space?, section?, limit? }`（摘要搜索；`space` 为 `LINK | EXISTENCE | DAILY`）
- **`memory_get`**：`{ id, view?, before?, history_id?, limit?, offset?, max_chars? }`
  - `view` 仅观点卡支持 `history` / `append_history`；超长正文支持 `offset` + `max_chars` 分段读取。
- **`memory_create`**：`{ section, title, content, keywords?, read_policy?, related_to?, reason? }`
  - 仅用于非固定分类（`AGREEMENTS`, `INTIMACY`, `AI_OPINIONS`, `USER_OPINIONS`, `DAILY`）。
  - `related_to`: `[{ id, kind }]`（`kind`: `same_topic | continues | revises | split_from`）。
- **`memory_update`**：`{ id, edits?, content?, title?, keywords?, read_policy?, section?, no_change?, reason? }`
  - **推荐用 `edits` 做精确局部修改**（与 `content` 整段替换互斥）：
    - 文本替换/删除：`{ "old_text": "原句", "new_text": "新句或空字符串" }`（逐字匹配，不自动剪空白）
    - 锚点前/后插入：`{ "insert_before": "锚点", "text": "插入内容" }` 或 `{ "insert_after": "锚点", "text": "插入内容" }`
    - 正文末尾补充：`{ "append_to_body": "补充内容" }`
    - 修改或删除旧追加记录：`{ "append_id": "<追加ULID>", "content": "整条新追加" }` 或 `{ "append_id": "<追加ULID>", "delete": true }`
  - 四张重要固定卡（`AI_PROFILE`、`USER_PROFILE`、`ANNIVERSARIES`、`INTIMACY` 系统卡）只改正文，不改分类/标题。
  - 若读完最新卡片确认无需修改，传 `{ "id": "...", "no_change": true, "reason": "确认现状准确，无需修改" }`。
- **`memory_append`**：`{ id, content }`
  - 对普通卡：新增一条独立带时间戳的 `append` 记录。
  - 对四张固定重要资料卡：直接安全拼接到正文末尾（自动换行，无需手动算版本号）。
- **`memory_change_opinion`**：`{ id, edits?, new_content?, change_kind?, reason?, title?, keywords?, read_policy?, no_change? }`
  - `change_kind`：`fact_update | correction | change | withdrawal`。非 `withdrawal` 须提供 `edits` 或 `new_content` 及 `reason`；确认无需改变时传 `no_change: true` + `reason`。
- **`memory_link`**：`{ from_id, to_id, kind, remove?, relation_id?, reason?, group_id?, position? }`
- **`memory_split` / `memory_merge`**：免传版本号；850 字符只是软参考，没有混乱时不必强行拆分。

### 2. 人物关系工具
- `social_person_search` / `social_person_get` / `social_person_create` / `social_person_update` / `social_person_delete`
- `social_event_search` / `social_event_create` / `social_event_update` / `social_event_delete`
- `social_person_update` 与 `social_event_update` 均支持 `{ id, no_change: true, reason }`。

### 3. 每日检查与待办工具（Chain C）
- `list_memory_todos` / `get_memory_todo`
- **`apply_memory_todo`**：`{ id, action, content?, edits?, parts? }`
  - `action`: `keep | update | split | delete`；`update` 现在同样支持 `edits` 局部修改或 `content` 全量替换（互斥）。
- **`resolve_memory_todo`**：`{ id, outcome, reason }`
  - `outcome`: `handled | kept | expired`（不再需要传版本号或 `memory_versions`）。

---

## 二、典型调用示例（仅在需要时调用）

1. **先读后局部修改某段话**：
   - 先调用 `memory_get({ "id": "<卡片ID>" })`
   - 再调用：
     ```json
     {
       "id": "<卡片ID>",
       "edits": [
         { "old_text": "周六去海边", "new_text": "周日改去山顶咖啡馆" }
       ],
       "reason": "更新周末约定地点"
     }
     ```
2. **往固定资料卡（如 `USER_PROFILE`）末尾补一句**：
   ```json
   {
     "id": "<固定卡ID>",
     "content": "最近喜欢喝冰美式。"
   }
   ```
3. **遇到 `needs_read` 或 `conflict` 时的标准处理（重要！）**：
   - 当工具返回 `status: "needs_read"` 或 `status: "conflict"` 时，**后端已经把最新卡片基线返回给你并登记在本轮读集合中**（也可用 `memory_get` 再读一遍确认）。
   - 看完最新内容后有三种正常收尾方式：
     1. 确实还要改：基于最新正文重新发起一次 `memory_update(..., edits/content)` 或 `memory_append`。
     2. 发现最新卡片已经包含你要写的信息、不需要再改：调用 `memory_update({ "id": "<卡片ID>", "no_change": true, "reason": "最新正文已包含该信息" })`，**或者直接自然回复结束**（后端不再把它误判成 `tool_error`）。
     3. 局部匹配遇到多处重复文本（`old_text` 不唯一歧义）：提供更长、包含上下文的唯一片段再改写。

---

## 三、如何分步验收与权责边界

### A. 克咪可自主完成的无修改只读验收（优先执行）
1. 调用 `memory_search({ "limit": 10 })` 浏览现有卡片结构，抽查 1~2 张调用 `memory_get({ "id": "..." })`，核对正文、有效追加和关系元数据展示清晰，且工具参数列表里已彻底没有 `expected_version` / `operation_key`。
2. 如用户当前处于或刚完成一次日常整理，调用 `list_memory_todos({})` 与 `get_memory_todo({ "id": "..." })`（只读查看，不随意改动真实待办）。
3. 核对本轮对话唤醒时注入的 `<memory_recall>` 与普通对话连续性是否自然准确，没有因多轮长对话出现记忆丢失或格式错乱。

### B. 需要明确授权写入的隔离测试记忆验收（如用户要求测写链路）
- **严禁直接修改真实档案（`AI_PROFILE`、`USER_PROFILE`、`ANNIVERSARIES`、`INTIMACY`）或清空任何正式卡片**。
- 若经用户当面授权测写工具，请**只新建一张带明确标记的独立测试卡**（例如标题 `【验收测试-可删】20261128 局部编辑验证`、`section: "DAILY"`、`read_policy: "MANUAL"`）：
  1. `memory_create` 创建测试卡；
  2. `memory_get` 读取 -> `memory_update` 用 `edits` 做一次 `old_text`/`new_text` 和 `insert_after` -> `memory_append` 补一条追加；
  3. 用 `memory_update` 传 `{ edits: [{ append_id, content }] }` 改写该追加 -> 再用 `{ edits: [{ append_id, delete: true }] }` 软删该追加，再用 `memory_get` 核对正文完整保留、已删追加不再出现在 `current` 中；
  4. 按用户要求用 `memory_delete` 软删该测试卡。

### C. 需要用户配合在客户端 / APK 操作或需开发权限的项
- **Android 13 Preview APK 回忆面板验收**（需用户在手机上点开助手消息右上角 `回忆`）：
  1. 折叠发送消息不触发任何回忆拉取或卡顿；
  2. 点击 `回忆` 正常展开本轮实际召回 / 影子对照，点击条目正常弹出详情卡；
  3. 旧版本无 `YanlanNative.recall` 时有降级提示；断网时已看过的条目显示“离线缓存”；应用锁定时拒绝读取并提示先解锁。
- **上下文轮换与湖泊审核验收**（需用户在客户端界面操作）：
  - 在 `伙伴 -> 本地工具 -> 上下文轮换` 中可看到最新已完成的手动轮换任务（`06H23KBEPFCMBFN70QYGDYPH64`）与待审核 `1` 条 `modify` 提案，点击 `去湖泊审核` 或直接由用户审批；不要为了测试反复点击 `立即轮换`。
- **生产后台日志 / 数据库触发器 / 热备份**：需要运维/开发 SSH 权限，不通过模型对话核对。
