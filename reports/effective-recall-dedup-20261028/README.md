# 当前有效上下文中的 RECALL 去重

## 范围与基线

独立分支 `codex/yanlan-effective-recall-dedup`，基于 `db3f3f3`，包含实际生产 `6ed3291` 的取消发送及维护指令修复。未从旧 dev 覆盖业务代码。本轮只调整后端新 Generation 的自动 RECALL 注入，普通 API 与 Claude P 共用；不改 ALWAYS、记忆数据库、Skill、写工具、唤醒调度、轮换阈值、前端设计或 APK。

## 规则

- 用记忆 ID、版本和冻结内容哈希匹配，同一内容必须在本次最终有效历史中完整存在，才跳过新一次注入。仅凭“这个 Conversation 曾经召回过”不够。
- HistoryBuilder 从已有、完成 Generation 的真实 `renderedReference` 建立私有来源元数据；不从用户文本里的标记推断。旧快照可直接参与，无需回填或数据库迁移。
- Epoch 保留的基础历史中仍含这条完整参考：继续去重。Epoch 已将其移出：可重新召回。不同 Conversation 隔离。
- 版本或内容变化、旧参考不完整、只有失败/未确认的执行：不认定已经完整提供，允许重新召回。
- 在加入其他新召回后再次核对最终预算裁剪；如果去重所依据的历史轮被移出，恢复该候选，避免“去重之后反而丢失”。不拆坏因果轮。
- 私有 `recallReferences` 只有来源 ID、时间、版本和哈希，不复制记忆正文。Provider/Worker wire 不发送它，公开 Generation DTO 仍移除 context_messages。

## Claude P

Session 规划先于最终 RECALL 拟合，配置哈希仍只取原来的系统/模型/工具配置：

- new/rebuild：依据本次实际重放的有效历史去重。
- resume/fork：只使用同一原生 Session 的已完成送达证据，不能把服务端请求里未实际重放的历史当成原生可见内容。检查最近 compact 标记，之前的证据失效；随后实际补入的参考才可再次去重。已完成 new Session 的真实历史重放也建立该 Session 的送达证据。
- native resume 中，即使服务端预算省略了旧历史，只要同 Session 的公开执行记录仍能证实该参考在最近 compact 之后已送达，就不重复注入。新 Epoch/new Session 不借用旧 Session 的证据。对旧数据、复杂 fork 继承等无法确认的情况保守补回，不能假定隐藏历史仍完整。
- 不读取或修改 Claude Code 私有 JSONL，不增加永久 seen-ID 表，不触发真实模型来测试，不改变现有取消、重试和 Session 身份规则。
- 这是以可验证证据为限的保守判断；未公开的 CLI 内部压缩无法由数据库反推，不声称能够完全知道模型隐藏上下文。

当前轮 memory_recall.items / renderedReference 只包含实际新增部分；去重计数保存为 `deduplicatedCount`。已有「回忆」入口自然只显示本轮新增名称，旧轮快照原样保留。没有新增 RECALL 时不再追加一份相同的来源包装。

## 测试与边界

所有自动化用虚构资料、独立 PostgreSQL 与模拟 Provider/Worker。单元测试覆盖同版本、不同 ID/版本/哈希、伪造用户标记、部分参考、裁剪后恢复、ALWAYS 不受影响、已知 compact 边界。数据库测试验证普通 API 连续聊天、真实唤醒 Generation、Claude P new/resume/rebuild、Epoch 保留/移除及真实 MCP Bridge 的连续唤醒。

开发中曾发现并修正测试夹具问题：新 Epoch 必须关联合法的虚构 rotation_task；连续唤醒应先模拟既有冷却到期；模拟 Provider 的 send/silent 判断必须只看当前触发之后的工具结果，不能用上一次唤醒的旧决定冒充本次决定。未放宽生产冷却、审核或来源检查。首次安装依赖未完成时的一次 tsc 未找到也保留在本地记录，随后重新执行完整检查。

完整 CI 与最终计数完成后另行记录。当前报告不代表生产已上线。

## 发布与回退

无迁移，不回填，不修改真实记忆/聊天/Session。上线只需受控后端发布，网页与现有 APK 均使用该后端；无需 Android 重签或构建，Worker 协议不变。正式切换仍须单独确认，且需先检查活跃请求、备份并实际隔离恢复；自有 Worker 的 systemd Requires 依赖要按现有发布流程处理。

回退可保留全部新数据切回兼容的 `6ed3291`：旧代码会忽略新增私有元数据，恢复原来的重复召回行为，不恢复旧数据库、不删除列或历史。禁止在活跃 Generation 中强行切换。

这次不会追溯压缩旧的重复参考，也不会精简 memory_append 返回的正文/修订；因此不能承诺现有 100K 上下文会立刻大幅下降。固定30条基础与实际 Claude 用量间的连环触发问题仍是独立待处理项，未在本轮擅自改策略。
