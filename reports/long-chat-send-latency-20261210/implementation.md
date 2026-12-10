# 长对话发送性能修复

2026-12-10 UTC。任务以生产后端 `cf6ec64` 为对照，修复分支以完整业务线 `dfbbc3d` 为基线。两者在此次变更之前的后端和迁移源码一致。分支保留了后续 Android 修复，本轮业务变更只涉及后端。审计基准和任务约束见 [生产只读审计](https://github.com/maocomet/yanlan/blob/3d87f89d9e1772ad21e321f317bc2fbdc65c8831/reports/long-chat-send-latency-20261210/audit.md) · [修复任务书](https://github.com/maocomet/yanlan/blob/cde17e1/docs/tasks/long-chat-send-latency-fix-20261210.md)。

## P1 共读前置检查

`9e9b076` 将 active Generation 与同会话 planned/running Claude run 分别查出，去重后才读取 sharedReading 标记。没有候选时不执行快照分支。保留了 Generation 已结束、Claude run 仍活跃时的阻挡，以及没有 Claude run 的 Kiro 活跃分支。迁移 `0053_reading_active_run_lookup` 新增 Claude 活跃部分索引。生产预检核对过现有 run 与 Generation 会话归属，无不一致。 [reading/runner.ts](../../src/reading/runner.ts) · [0053](../../drizzle/0053_reading_active_run_lookup.sql)

唤醒和轮换的前置分支仍按原规则处理活跃任务及租约。轮换完成观察与聊天共用新的 HistoryBuilder 候选查询，并传入同一份周期描述。隔离性能测试还发现 Preview 12 的公开资源隔离 SQL 在大单会话下会被重排为 Generation 扫描。修复固定按请求中的资源 ID、工具和 output link 找候选，再校验共读。用于消息时间冻结的整段读取也改为通过序号索引定位真实用户、可见助手和实际唤醒的因果前驱，保留按毫秒判定软删除、场景过滤和首次冻结。 [rotation/routes.ts](../../src/rotation/routes.ts) · [rotation/auto-trigger.ts](../../src/rotation/auto-trigger.ts) · [message-time-store.ts](../../src/context/message-time-store.ts)

## P2 历史和召回

- `epochTriggerIds` 将周期边界后的真实消息和保留基底的 trigger link 分开查询。历史候选由真实 trigger、显式基底、当前周期的唤醒或共读及少量尚无元数据的记录组成。合并去重后通过主键检查现有采纳、编辑、隐藏和外部运行时规则。只对合格行投影冻结快照。共读摘要单独按序号范围和基底 ID 读取。初始周期仍可使用应有的完整历史。冻结源文、因果顺序、工具结果、附件、时间、预算与重试不变。 [rotation/epoch.ts](../../src/rotation/epoch.ts) · [repository/generation.ts](../../src/repository/generation.ts) · [context/history.ts](../../src/context/history.ts)
- 周期账本保留正向索引。legacy 先按权威 epoch 和 cutoff 定位带有 renderedReference 的候选，再检查是否需要加载旧投递证据。已索引且无可投递引用、已有账本、尚未回填和账本引用被原生 compaction 或后续重放替换，分别保留原有语义。原生 Claude 和 Kiro 的 compact / recall 由实际 Session 的 run ID 驱动，保留 resume/fork、new/reuse/load/fallback、引用版本和依赖规则。active Reviewer 使用同一账本读取函数。 [recall-epoch-ledger.ts](../../src/context/recall-epoch-ledger.ts) · [native-context-index.ts](../../src/context/native-context-index.ts) · [native-recall.ts](../../src/context/native-recall.ts)
- `0054_generation_context_index` 用窄字段保存 epoch 和类别、维护、引用及 compaction 标志。布尔 `context_indexed` 区分未回填与已确认属于初始周期。数据库触发器覆盖 INSERT、runtime_snapshot 更新和显式回填，旧构建写原有列也会维护索引。新索引覆盖 epoch、后台类型、legacy 候选、compaction、trigger link、原生 run 及时间前驱。没有修改或替换权威 JSON。应用回退时保留新增列、触发器与索引。 [0054](../../drizzle/0054_generation_context_index.sql)

增量发布先并发建立历史 link 的两个部分索引，确认有效后走标准 Drizzle journal。回填每批提交，带锁等待和执行上限，跳过正在被写入的行。中止后从元数据仍缺失的 ID 继续。回填只更新派生列，切换前核对覆盖。隔离 PostgreSQL 16 从 `0052` 真实旧 schema 构造 50 条虚构快照，演练备份和恢复，再执行迁移、二次幂等执行、应用角色旧列读写、中止与重跑。旧快照按原序列计算的哈希一致。 [索引预建](../../scripts/prepare-generation-context-indexes.sql) · [回填入口](../../scripts/backfill-generation-context.ts)

## P3 阶段观测

现有 Fastify 日志增加 `chat_send_latency`。每 16 次普通请求约采样一次，同一请求用本地 request ID 关联，Generation 和 SSE 用每进程密钥派生的短标识关联。采样有每请求条数及最多 512 个 Generation 关联值的上限。日志记阶段时钟和可用行数，不记提示词、正文、凭据或原生 Session 标识。 [send-latency.ts](../../src/diagnostics/send-latency.ts)

分段涵盖消息提交、三个后台前置、事务开始、行锁查询与持有、epoch 触发、历史和附件、经典/native/epoch/legacy 召回、快照准备与写入、关联 link、commit、HTTP 202、SSE flush 与首帧、运行与首条持久化正文。连接池阶段包含 BEGIN，锁查询阶段包含读行，快照插入阶段包含驱动编码，新观测保留这些合计口径。Kiro 的初始化和 ACP load/new 单独计时。Claude 由后端记录派发到 Worker started 的代理时钟。SSE 首帧为服务端写出时钟，模型 wire 首 Token、设备实际收到渲染和 Android Vault 耗时未独立观测。

## 验证入口

- `tests/long-chat-context-index.db.test.ts` 验证物理候选、无活动共读时快照分支零执行、有活动项和原生未释放时阻挡、历史原有范围、归档和未回填兼容。
- `tests/rotation-guard.db.test.ts` 直接读取生产使用的 SQL 来断言执行计划，验证全套既有鉴权和混合资源条件。
- `tests/message-time-v1.db.test.ts` 比较用户、唤醒、跨日、软删除和各运行时的冻结输出。
- `tests/send-latency.test.ts` 验证采样、去标识和首帧/首正文仅计一次。
- 大规模真实 PostgreSQL 对照见 [性能验证](performance.md)，正式运行及自然流量见 [发布报告](release.md)。基线确认、类型、静态规则、功能回归及构建独立于线上测量。

## 和历次修复的关系

- 11 月 6 日性能专项移除了客户端发送路径上的串行历史分页，并批量更新流式渲染。11 月 23 日修复分别恢复不确定的生成回执，以及 SSE 握手和断线续接。这些客户端行为在本轮保持原样，浏览器回归继续覆盖。 [历次修复审计](https://github.com/maocomet/yanlan/blob/3d87f89d9e1772ad21e321f317bc2fbdc65c8831/reports/long-chat-send-latency-20261210/audit.md)
- Preview 12 已改用按资源 ID 的公共共读隔离守卫。本轮用执行计划发现大单会话下仍可能被规划器重排，进一步固定小范围候选；普通发送的共读前置是另一条路径，也单独修复。 [Preview 12](https://github.com/maocomet/yanlan/commit/bd72239)
- 12 月 1 日的批量 link、附件、工具、冻结重试和 Claude resume/fork 限量输入继续使用。本轮将归档排除进一步推到数据库候选和索引，补上旧 epoch 召回兜底的候选路径。 [12 月 1 日修复](https://github.com/maocomet/yanlan/commit/d89cb30)
