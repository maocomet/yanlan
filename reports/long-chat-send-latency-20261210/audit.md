# Yanlan 生产长对话发送延迟审计

2026-12-10 UTC · 只读生产审计

## 结论

最近三天的生产记录中，长会话 C1 的 **320 次正常发送从生成 POST 到 202 确认为 p50 19.69 秒、p95 29.60 秒**。从请求进入后端至 Generation 插入已用了 **p50 19.53 秒、p95 29.38 秒**。刚轮换到 E40、当前周期只有 2 轮的一次发送仍用了 20.96 秒。相同窗口内，当前周期已有 38–44 轮的较短会话 C6，7 次发送确认的 p50 为 1.12 秒。

**已确认的结构性根因是旧周期的大 JSON 快照仍会进入数据库热路径。** 轮换边界能限制最终进入模型的历史，批量加载也限制了应用接收的历史行，但三个关键 SQL 仍只能按会话定位 Generation 再通过快照过滤。共读前置检查在零匹配时扫描了 C1 的 2,216 条 Generation，耗时 4.27 秒。历史重建和旧记忆召回兜底在相同会话上分别超过 6.5 秒诊断上限。真实生产活动采样也捕获了召回兜底在运行。三个 SQL 分别采样，观测值不相加为单条请求的精确归因。

**优先修复候选集，再读取快照。** 共读检查按活跃状态查候选。历史和召回用带索引的 epoch、保留基底和真实触发 link 查候选。继续保持原来的快照、上下文预算、原生 Session 与记忆召回行为。短期可先修复共读前置检查，它有可独立验证的毫秒级只读对照。

## 线上版本和取证范围

| 组件 | 实际运行提交 | 核验 |
| --- | --- | --- |
| 后端 | `cf6ec6453e6bdb8397e0c0595c69a91e05807682` | 运行进程工作目录及 `dist/server/index.js`，健康响应的 build 一致 |
| Web / PWA | `cf6ec6453e6bdb8397e0c0595c69a91e05807682` | 运行进程工作目录及 `prototypes/paper-ui-review/serve.mjs`，公网首页与 PWA Service Worker 版本一致，公网 `live.js` 与该 SHA 源码字节一致 |
| Yanlan 自有 Claude P Worker | `fe28e6d682874964936badb8be12955f5fdd7c4e` | 核对运行进程及 `dist/cc-worker/main.js`，与 12-04 发布记录的 Worker 相符 |
| Kiro | 同后端 `cf6ec64` | ACP 管理器在后端内运行。日志和数据库存在真实 Kiro 生成记录，当前计划模式有 load/reuse |
| Android | 12-04 发布回执为 Preview 17，构建 `cf6ec64` | 未接触用户设备，设备当前安装构建未知 |

已刷新 GitHub 远端。已知完整基线 `aa1fe18` 是线上 SHA 的祖先。文档分支基于当前功能线 `dfbbc3d`，包含三次后续 Android 恢复修复。本报告的代码定位固定到实际运行版本，后续 Android 提交不计入生产路径。历史版本依据见 [12-02 P2 发布记录](../../docs/reports/kiro-p2-integrated-deploy-result-20261202.md) 和 [12-04 P3 发布记录](../../docs/reports/kiro-p3-integrated-deploy-result-20261204.md)。

- 生产测量使用已有后端日志、Generation / Event 等元数据、只读目录统计和只读执行计划。公网只读取无鉴权静态资源。没有新发消息、模型请求、业务代码修改、生产数据库写入、迁移、重启、部署或 APK 构建。
- PostgreSQL 16，执行计划使用应用角色及显式只读事务。查询设置 150 ms 锁等待上限，禁用查询并行，普通测量 2.2–2.5 秒上限。两条大查询的基线诊断最多 6.5 秒，超时后取消。保留行数、耗时和 buffer 计数等汇总。无清缓存和并发压测。buffer read 指 PostgreSQL shared buffer miss 后读取，可能由 OS 缓存提供。
- 会话编号按审计时可见人类消息累计量排序，同一编号贯穿各表。历史发送统计仅保留正常成功创建的样本，不含回调、重试、编辑重生成、唤醒、共读、通话或整理。日志请求 ID 按进程启动实例配对。关联时要求同会话、Generation 插入时戳落在该 POST 区间（毫秒取整容差 ±2 ms），请求与 Generation 一对一。消息 POST 用同会话前 30 秒内最后一次成功写入近似配对。SSE 用 Generation ID 关联 202 后 60 秒内最早一条已完成的 200 流请求。
- 主窗口从 12-07 00:00 UTC 至 12-10 审计时，334 次 202 中 327 次唯一关联，333 次消息 201，323 次有完成日志的 SSE 200。分位数使用最近秩 p95，p50 取中位数。跨表、跨分位数或跨运行时的区间不能直接相加。报告只含匿名统计，没有真实标识、访问凭据或聊天、记忆、附件、Session 正文。

## 生产时序与会话规模

### 正常发送分段

单位秒。下表只使用匹配样本，各列每个单元为 p50 / p95。

| 区间 | C1 长会话 · Claude P | C6 较短会话 · Kiro | 含义 |
| --- | ---: | ---: | --- |
| 客户端点击 → 发消息请求到达后端 | 未记录 | 未记录 | 用户设备和浏览器持久化没有生产阶段遥测 |
| 消息 POST → 201 | 0.075 / 0.173 | 0.042 / 0.078 | 包含消息校验、短事务和 HTTP 响应。C1 一条极值 8.75 秒 |
| 消息 201 → 生成 POST 到达 | 0.356 / 0.709 | 0.355 / 0.392 | 含回程、客户端 pending 持久化 / 更新界面、上行。只能测得合计 |
| 生成 POST → Generation 插入时戳 | **19.534 / 29.381** | 0.999 / 1.113 | 含前置协调、取锁、上下文、召回/去重、快照构造直至数据库 INSERT 时戳 |
| 插入时戳 → 202 | 0.141 / 0.259 | 0.098 / 0.119 | 含快照数据库写入的剩余部分、关联行、提交、回执及幂等记录，无法只拆出写入耗时 |
| 生成 POST → 202 | **19.691 / 29.602** | **1.117 / 1.201** | 独立于客户端连接 SSE 和浏览器显示正文 |
| 202 → 最早有完成日志的 SSE 请求到达 | 0.922 / 1.923（310 次） | 0.698 / 0.760（7 次） | 客户端收到响应并订阅的往返代理量。握手响应头、首帧及 DOM 首字时间未记录 |
| Generation 插入时戳 → 持久化 `generation.started` | 1.746 / 2.462 | 0.136 / 0.157 | 含提交后调度；Claude 边界含 CLI 初始化和 Session 捕获，Kiro 的事件在 ACP runTurn 前 |
| 持久化 `generation.started` → 第一条 `text.delta` | 5.327 / 19.842 | 1.885 / 9.888 | 服务端首条正文事件的代理量，含推理、可能的工具及事件落库。Kiro 区间还可能含 ACP load |
| 生成 POST → 首条 `text.delta` | **26.766 / 45.959** | **3.059 / 11.044** | 给出首字服务端下界，浏览器实际显示仍需网络和渲染 |

所有 334 条生成请求的 202 p50 19.46 秒，p95 29.60 秒，最大 41.31 秒。SSE 200 的 Fastify 总耗时 p50 9.16 秒（323 条，包含持续接流），不能作为握手耗时。C1 配对窗口有少量重连长尾，202 到 SSE 到达最大 20.97 秒。它发生在生成确认之后，和 19.69 秒的 202 等待是不同环节。

Claude 另以 `cc_generation_run.started_at` 作代理。从插入至此为 p50 1.70 秒、p95 2.38 秒，从此至首条正文事件为 p50 5.39 秒、p95 19.88 秒。C1 中 Claude resume 305 次，确认 p50 19.70 秒，首正文事件相对 `generation.started` 为 5.25 秒。Claude new 15 次，对应 18.51 秒和 7.88 秒。C6 的 6 次 Kiro reuse 首正文阶段 p50 1.87 秒，1 次 load 为 9.89 秒。计划模式与响应内容分布不同。现有日志没有单次 native restore、ACP `session/load` wall time 或模型 wire 首 token 的独立时钟，不能把这些差值直接归给恢复。即便不用模型侧计时，确认前瓶颈也成立。

### 轮换与历史增长

轮数按可见、未删除的人类 user 消息统计（包含当前触发消息，批量触发或失败重试时与 Generation 数不同）。当前轮数依据 `boundary_user_seq`，基底独列。静态表为审计时点，按历史日志关联的轮数则以当次 Generation 插入时计算。末列是主窗口真实发送样本数。

| 会话 | 当前周期序号 | 当前轮 / 累计轮 | 保留基底 ID 数 | Generation 总计 / completed | Generation 快照 MiB | 消息 link / 附件 link | Event / Tool call | 召回账本总数 / 本周期 | 已匹配发送 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| C1 | 40 | 2 / 1,938 | 16 | 2,216 / 2,207 | 619.6 | 172,819 / 3,621 | 118,850 / 905 | 4,113 / 4 | 320 |
| C2 | 38 | 5 / 1,898 | 15 | 2,126 / 2,122 | 377.5 | 160,143 / 4,038 | 117,953 / 1,058 | 244 / 10 | 0 |
| C3 | 18 | 1 / 828 | 15 | 1,072 / 1,063 | 177.4 | 75,503 / 2,242 | 47,348 / 569 | 0 / 0 | 0 |
| C4 | 12 | 12 / 284 | 16 | 336 / 330 | 18.0 | 23,230 / 0 | 13,421 / 152 | 0 / 0 | 0 |
| C5 | 3 | 31 / 143 | 17 | 292 / 290 | 14.8 | 19,189 / 0 | 42,086 / 147 | 0 / 0 | 0 |
| C6 | 1 | 44 / 129 | 15 | 129 / 129 | 11.5 | 10,610 / 0 | 1,630 / 0 | 24 / 12 | 7 |
| C7 | 1 | 33 / 82 | 16 | 87 / 83 | 7.4 | 4,949 / 0 | 15,396 / 529 | 21 / 9 | 0 |
| C8 | 初始 | 53 / 53 | 0 | 50 / 50 | 1.5 | 2,542 / 0 | 6,617 / 11 | 0 / 0 | 0 |

C1 当前边界为 seq 4,150，C6 为 169。库级统计约有 6.6k Generation、473k message link、10.3k attachment link、445k event、4.5k tool call，Generation 总存储约 1.53 GiB（含索引、TOAST）。C1 快照物理 datum 中位值约 280 KiB，C6 为 92 KiB。C1 关联约 2.2k 个 Claude run 和 2.2k 个 Reviewer run，C6 关联 129 个 Kiro run。生产有 145 个 Claude binding、4 个 Kiro binding，按会话主键查找。表规模和大小取自数次短查询，在线业务可造成轻微时间差。物理 datum 和整表空间的统计口径不同。

| C1 周期 | 样本 | 当时累计轮 | 当时当前轮 | POST → 202 p50 / p95（秒） |
| --- | ---: | ---: | ---: | ---: |
| E33 | 44 | 1,613–1,656 | 4–47 | 18.61 / 26.02 |
| E34 | 48 | 1,657–1,704 | 1–48 | 18.51 / 23.72 |
| E35 | 49 | 1,705–1,753 | 1–49 | 18.96 / 20.78 |
| E36 | 49 | 1,754–1,802 | 1–49 | 20.01 / 29.57 |
| E37 | 48 | 1,803–1,850 | 1–48 | 19.66 / 25.17 |
| E38 | 39 | 1,851–1,892 | 1–42 | 21.52 / 27.38 |
| E39 | 42 | 1,896–1,937 | 2–43 | 23.29 / 33.29 |
| E40 | 1 | 1,938 | 2 | 20.96 / 20.96 |

按 epoch 创建时点到下一周期创建前统计落库规模。该统计含同会话的后台代，与上表用于发送配对的 cohort 口径不同。周期成本比较使用这两项口径各自的数据。

| 会话/周期 | 新增 Generation | 快照 MiB | 消息 link / 附件 link | Event / Tool call |
| --- | ---: | ---: | ---: | ---: |
| C1 / E33 | 64 | 23.8 | 4,831 / 90 | 3,262 / 41 |
| C1 / E34 | 53 | 16.4 | 4,044 / 265 | 3,778 / 17 |
| C1 / E35 | 53 | 14.9 | 4,324 / 0 | 3,682 / 16 |
| C1 / E36 | 52 | 16.7 | 4,035 / 42 | 2,527 / 12 |
| C1 / E37 | 53 | 17.3 | 3,957 / 158 | 2,867 / 16 |
| C1 / E38 | 57 | 20.5 | 4,215 / 157 | 2,651 / 22 |
| C1 / E39 | 59 | 23.7 | 4,071 / 69 | 3,252 / 37 |
| C1 / E40 | 2 | 0.4 | 66 / 4 | 136 / 0 |
| C6 / E1 | 44 | 4.0 | 3,300 / 0 | 506 / 0 |

C1 合并各周期后，当前 1–9、10–24、25–49 轮分别为 60、103、157 次，确认 p50 为 18.69、19.41、20.13 秒。当期越长，快照输入 link 中位数从 37 增至 62 和 100，快照物理 datum 中位数从约 246 KiB 增至 309 和 401 KiB。当前周期工作量带来额外成本；清零当前轮数后仍有很大的延迟底座。

12-02 16:30 至 12-04 12:35 UTC 的 P2 线上窗口，C1 有 212 条配对，累计 933–1,154 轮，确认 p50/p95 为 12.12/15.30 秒，插入前为 11.98/15.15 秒。C1 当前 1–9 轮时 p50 10.63 秒，当前版本同档 18.69 秒。C6 在 P2 初始周期 85 次确认 p50/p95 为 0.47/0.84 秒。两个窗口的构建、数据库缓存、负载和数据同时变化，不能用差值单独归因某个提交。执行计划直接证明了累计增长的机制，历史样本支持其已在 P3 之前存在。

## 数据库隔离与代码位置

下表的执行计划是生产现有数据上的单次、有限读取。除指定候选诊断外，复刻部署版的查询结构，常量化参数。C1 测量时处于 E40。未为了实验搬运生产数据。

| 路径 | 实测 | 结论 |
| --- | --- | --- |
| C1 共读 `beforeNormal`，无活跃项 | 4,269 ms。按 conversation_id 扫 2,216 条 Generation，零返回；shared hit 14,726，read 79,531（约 621 MiB 的 8 KiB 块访问），45 次探测 Claude run 状态。另一次 2.5 秒上限的测试超时 | 查询先探测旧快照中的 sharedReading 标记。即使没有任务也会做重读，6 秒等待门限不能截断单条 SQL |
| C1 共读候选先查活跃 Generation / Claude run，再验快照 | 6.64 ms，零候选，合计 256 shared blocks；没有快照查找 | 候选方向在该无活跃项样本中规避了大 JSON。当前计划仍扫描约 6.4k 条窄 Claude run，需补活跃 run 部分索引 |
| C1 `epochTriggerIds` | 7.70 ms，索引条件只有 conversation_id，检查 4,157 条消息，返回 16 条用户 ID。sequence range 与 basis trigger ID 分支独立时 1.44 ms | SQL 已限制返回内容，但旧消息仍从 heap 过滤。分支拆开后 range 由 `(conversation_id, conversation_seq)` 索引执行 |
| C1 `historyScope` + JSON 投影 | 6.5 秒上限超时。计划的 Generation 索引条件只有 conversation_id，epoch/基底/触发条件在 Filter | Archived Generation 仍候选。即使最终不投影归档正文，测试 JSON epoch 条件也会读取和解压基表快照。没有按 epoch 的索引范围 |
| C1 先取候选再用相同历史判定和投影 | 242.46 ms，19 条候选和结果。候选来自当前 epoch 创建时点后的 2 条、16 个 basis ID、17 条有效 trigger link 后合并。每条投影平均另枚举并去掉约 106 个历史 JSON 元素 | 此用时间作诊断代理，展示候选限制的收益。生产实现须用明确 epoch 和经过验证的成员关系 |
| C6 同形历史查询 | 250.85 ms，129 条中 59 条通过，70 条过滤。59 次 JSON 投影各检查约 95 个 context 元素，只带出少量字段。触发 ID 搜索过滤掉 1,711 条普通 link | 仍有当前周期内的 JSON 展开和索引探测放大。触发 link 应补部分索引 |
| C1 周期账本正向读取 | 9.53 ms，命中 `memory_recall_epoch_delivery_lookup_v1`，4 条 | 账本本体按 agent、conversation 和 epoch 隔离 |
| C1 旧账本兜底 | 6.5 秒上限超时。按 conversation 查 Generation，epoch、维护任务和 renderedReference 均从 JSON 过滤。额外限制为 epoch 创建时点之后时为 8.06 ms，2 行候选、零兜底结果 | 热路径仍回看归档快照，适用时会放大锁持有时间。C6 同形兜底为 168.63 ms，129 进、6 条账本反连接 |
| C1 Claude 原生召回查询（当前 Session） | compact 边界 5.39 ms，6.4k 窄 run 扫描到 2 个 Generation 候选；captured Session 证据 6.03 ms，命中索引返回 2 条 | 当前 E40 Session 查询本身较小。run 边界查询的 OR 可拆分。当前 Session 的 replay/recall JSON 成本随该 Session 的周期长度增长 |
| C6 Kiro compact 判定及 native 召回 | compact 判定 224.08 ms，先检查 129 个 Generation 的快照，全部过滤；native 召回 117.51 ms，先过 129 行后才按 resolved Session 过滤至 44 条 | Kiro 当前数据量较小，但计划同样会先碰归档 Generation。应让精确 resolved Session 和窄 compact 元数据驱动计划 |
| C1 共读摘要 / C6 Kiro 编辑戳 | 9.60 ms 的摘要查询返回零条，跨消息表过滤。C6 编辑戳 0.49 ms 扫同会话 258 条消息 | 存在次要累计开销。先修快照扫描。聊天编辑戳须保持对有效历史、保留基底和删除语义的覆盖 |

实现与边界如下。链接指向线上 SHA。

- **轮换和历史候选。** 轮换发布保存 `boundary_user_seq`、`basis_generation_ids`、`basis_message_ids` 后切换 `current_epoch_id`，并按条件失效 Kiro binding。 `ContextAssembler` 先用 `epochTriggerIds` 跑 SQL，后用 `filterEpochHistory` 复核。有 epoch 记录时仍需兼顾旧基底、边界之后的触发、无真实 trigger link 的唤醒和共享共读、共读摘要。普通轮次还受候选采纳、编辑、软删除及较新生成等规则影响。 [rotation/service.ts:185](https://github.com/maocomet/yanlan/blob/cf6ec64/src/rotation/service.ts#L185) · [rotation/epoch.ts:6](https://github.com/maocomet/yanlan/blob/cf6ec64/src/rotation/epoch.ts#L6) · [context/assembler.ts:87](https://github.com/maocomet/yanlan/blob/cf6ec64/src/context/assembler.ts#L87) · [repository/generation.ts:151](https://github.com/maocomet/yanlan/blob/cf6ec64/src/repository/generation.ts#L151)
- **HistoryBuilder 与快照。** SQL 在符合条件的快照里投影 `context_messages` 子集，保留冻结的 sourceContent、时间、记忆引用及合成 trigger。HistoryBuilder 每 64 代批量读 trigger/output link、附件、顶层工具，仅对需要重建工具记录的旧代读事件。随后按因果顺序去重、重放工具结果、恢复合规附件引用、按现有预算裁剪。戳缺失时可写回时间上下文，审计未调用组装服务。正常创建仍冻结完整输入 JSON、输入 link 和附件快照。历史行数较多时，每个快照都持有一份历史输入，反复展开对当前上下文也有放大。 [repository/generation.ts:101](https://github.com/maocomet/yanlan/blob/cf6ec64/src/repository/generation.ts#L101) · [context/history.ts:145](https://github.com/maocomet/yanlan/blob/cf6ec64/src/context/history.ts#L145) · [context/assembler.ts:99](https://github.com/maocomet/yanlan/blob/cf6ec64/src/context/assembler.ts#L99) · [chat/generation-create.ts:775](https://github.com/maocomet/yanlan/blob/cf6ec64/src/chat/generation-create.ts#L775)
- **共读、唤醒、轮换协调。** 普通消息提交要求依次通过三个前置钩子。共读 SQL 的 JSON 检查和状态 OR 失去活跃 Generation 部分索引的作用。唤醒检查可完成或取消相关后台执行并等待原生释放，轮换也可能等待 fork 边界或让出容量。没有逐钩子历史耗时，无法量化真实发送里的等待贡献。轮换完成观察也复用 HistoryBuilder，可能重复扫描并争用 I/O。 [server/app.ts:1405](https://github.com/maocomet/yanlan/blob/cf6ec64/src/server/app.ts#L1405) · [reading/runner.ts:66](https://github.com/maocomet/yanlan/blob/cf6ec64/src/reading/runner.ts#L66) · [wakeup/runner.ts:60](https://github.com/maocomet/yanlan/blob/cf6ec64/src/wakeup/runner.ts#L60) · [rotation/runner.ts:36](https://github.com/maocomet/yanlan/blob/cf6ec64/src/rotation/runner.ts#L36) · [rotation/auto-trigger.ts:18](https://github.com/maocomet/yanlan/blob/cf6ec64/src/rotation/auto-trigger.ts#L18)
- **锁与落库。** 消息路由锁会话并分配序号。生成创建以 agent 行锁、conversation 行锁保护准备，历史、召回、快照和持久化在锁内。生产短时采样 96 次（0.5 秒间隔）看到 20 个 epoch legacy 活动采样点、1 个 Lock 等待点，采样点不是请求数；这一采样不足以逐条归因锁等待。PostgreSQL 无 `pg_stat_statements`、无慢 SQL 或锁等待日志，`track_io_timing` 关闭。普通聊天中的组装和 recall timer 未进入 202 DTO 或请求日志，锁耗时、Node 序列化、入库前 JSON 压缩、连接池等待等无法在历史发送里逐项分拆。 [routes/message.ts:119](https://github.com/maocomet/yanlan/blob/cf6ec64/src/routes/message.ts#L119) · [chat/generation-create.ts:356](https://github.com/maocomet/yanlan/blob/cf6ec64/src/chat/generation-create.ts#L356) · [chat/generation-create.ts:958](https://github.com/maocomet/yanlan/blob/cf6ec64/src/chat/generation-create.ts#L958) · [routes/generation.ts:43](https://github.com/maocomet/yanlan/blob/cf6ec64/src/routes/generation.ts#L43)
- **记忆召回和去重。** 实际的经典召回从助手记忆和 append epoch 取候选，与聊天归档规模是不同维度。发送在有 RECALL 候选时还会读 native evidence、当前 epoch 账本和 legacy 兜底，再按作用域、内容版本和来源合并。C1 最近 32 个已完成 Generation 的限量抽样里，28 个为普通发送，其中 23 个确实记录了去重，抽样无 active review 标记。active 模式的私有 Reviewer 在创建之后、模型 dispatch 前工作，最终化也用周期账本。历史指纹函数仍在文件里，当前 `prepare` 是空实现，部署代码无实际调用点，不能视为本轮全历史耗时的来源。 [managed-memory/service.ts:838](https://github.com/maocomet/yanlan/blob/cf6ec64/src/managed-memory/service.ts#L838) · [memory-retrieval/hybrid.ts:12](https://github.com/maocomet/yanlan/blob/cf6ec64/src/memory-retrieval/hybrid.ts#L12) · [chat/generation-create.ts:662](https://github.com/maocomet/yanlan/blob/cf6ec64/src/chat/generation-create.ts#L662) · [context/recall-epoch-ledger.ts:139](https://github.com/maocomet/yanlan/blob/cf6ec64/src/context/recall-epoch-ledger.ts#L139) · [context/native-recall.ts:8](https://github.com/maocomet/yanlan/blob/cf6ec64/src/context/native-recall.ts#L8) · [memory-retrieval/reviewer/active.ts:18](https://github.com/maocomet/yanlan/blob/cf6ec64/src/memory-retrieval/reviewer/active.ts#L18)
- **原生运行。** Claude resume/fork 正常只发新触发及应注入的共读摘要，完整快照保存在后端支持重试和合法重放。Worker 在 CLI 初始化前 flush 响应头，随后收到 CLI 协议 started 才报告。Kiro 的 binding 主键查找轻量；`max(edited_at)` 仍看会话，compact 检查依赖 `resolved_session_id` 和快照元数据，当前无 resolved Session 专用索引。ACP 可复用驻留进程，也能 load 或按规则 fallback 到 new；~20 秒的确认尾部发生在这些实际运行步骤之前。 [external/adapter.ts:157](https://github.com/maocomet/yanlan/blob/cf6ec64/src/external/adapter.ts#L157) · [cc-worker/server.ts:145](https://github.com/maocomet/yanlan/blob/fe28e6d/src/cc-worker/server.ts#L145) · [chat/generation-create.ts:595](https://github.com/maocomet/yanlan/blob/cf6ec64/src/chat/generation-create.ts#L595) · [kiro-acp/process-manager.ts:1168](https://github.com/maocomet/yanlan/blob/cf6ec64/src/kiro-acp/process-manager.ts#L1168)
- **客户端与 SSE。** Web 写 sessionStorage pending，Android 经桥接串行写本地 Vault。消息前及请求生成前都要持久化幂等身份，生成请求等 90 秒；202 后直接订阅 SSE，收到响应头后重置 20 秒静默计时，服务端 15 秒心跳，支持 Last-Event-ID 和 fallback polling。客户端未做真机计时。流端点在 flush 前还读 Generation 和执行授权检查，可独立改窄元数据。这个计时器与服务端 202 前约 20 秒没有因果关系。 [ui/diary/live.js:49](https://github.com/maocomet/yanlan/blob/cf6ec64/ui/diary/live.js#L49) · [apps/android-client/src/native.js:110](https://github.com/maocomet/yanlan/blob/cf6ec64/apps/android-client/src/native.js#L110) · [ui/diary/live.js:2147](https://github.com/maocomet/yanlan/blob/cf6ec64/ui/diary/live.js#L2147) · [ui/diary/live.js:2591](https://github.com/maocomet/yanlan/blob/cf6ec64/ui/diary/live.js#L2591) · [sse/routes.ts:259](https://github.com/maocomet/yanlan/blob/cf6ec64/src/sse/routes.ts#L259)

## 历次修复与回归判断

| 修复 | 原目标和验证 | 在当前生产的状态 |
| --- | --- | --- |
| 11-06 性能专项，`82e4747`，联合上线 `3ba4606` | 去掉发送路径串行历史分页，首屏 50 条，增量前置和滚动锚定，按帧批量流式更新，伙伴设置并行和目录复用。联合发布的回环浏览器模拟中旧版与候选首字 p50 为 1.85 秒和 0.69 秒（各 3 次） | 修复是祖先，正常发送路径保留。旧回环样本与公网首字时钟不可比。当前 20 秒集中在服务端确认前 |
| 11-23 发送确认 `30d16d3` | 生成回执改为 90 秒。回执不明时用已保存消息和幂等键找回原回复，保护下一条草稿 | 当前继续使用。90 秒是上限，未延迟正常 202 |
| 11-23 SSE 握手 `4c4d5a0` | 先订阅流，再按需核对快照。允许 20 秒静默，兼容心跳和 event ID 恢复。隔离浏览器验证 161 条历史及 4.5 秒握手 | 当前继续使用。少量接流长尾发生在生成确认之后 |
| 11-23 召回账本与 epoch `098c59d` | 在当前周期内去重，保留迁移前快照及原生 compaction 下的兼容兜底 | 账本有周期索引。旧兼容路径早于 `d89cb30` 已存在，仍以大型 JSON 扫描辨认周期 |
| 11-27 Preview 12 `bd72239` / #61 | 把公共资源访问隔离守卫改成按 ID 的 UNION 查找，优化聊天轮询、终态 footer 和 Clawd GIF。11-28 发布记录显示 14/14 浏览器断言通过 | `rotation/routes.ts` 的公共守卫保留了按 ID 的形状。`reading/runner.ts` 的共读前置检查来自 10-30 的 `5c11e6c`，未获得同类改写 |
| 12-01 `d89cb30` / #69 | 批量按代读取 link、附件、工具和必要旧事件，按 epoch 缩小输出，JSON 投影，批量写输入 link，跳过已有冻结输入时的重复读取，Claude resume/fork 只发当前需发送的内容 | 已进入 P1/P2，并保留在 `cf6ec64`。消除了多项 N+1 和传输开销。主索引条件仍只有 conversation，旧快照的 epoch 判定、共读 guard 和记忆 legacy 路径仍在 |
| 12-02 P2 `999d588` → 12-04 P3 `cf6ec64` | Kiro 轮换、记忆与 companion，补充原生 Session 可见性和编辑安全约束 | P2 线上 C1 已有 p50 12.12 秒。P3 窗口到 19.69 秒，累计历史明显增加。没有发现上述已修主路径被整体回退，也无法用两窗口数据把增幅归因到 P3 单一变更。已证实的是既有扫描的规模退化 |

依据 [11-06 性能诊断](../../docs/performance-audit-20261106.md) · [联合版本性能证据](../memory-perf-unified-20261106/performance.md) · [11-06 正式发布](../memory-perf-production-release-resume-20261106/postrelease.md) · [发送确认](../chat-send-confirmation-20261123/release.md) · [SSE 握手](../chat-stream-handshake-20261123/release.md) · [召回与周期修复](../recall-v1-epoch-call-fix-20261123/release.md) · [Preview 12 代码](https://github.com/maocomet/yanlan/commit/bd72239) · [Preview 13 发布记录](../yanlan-memory-edit-rotation-20261128/release-report.md) · [12-01 长会话代码](https://github.com/maocomet/yanlan/commit/d89cb30) · [Kiro P1 发布记录](../../docs/reports/kiro-p1-deploy-result-20261201.md)。

## 推荐修复与备选

### 1. 先修共读前置查询

将候选拆成 `generation_single_active_idx` 可定位的当前会话 active Generation，以及按 conversation 查到的 `planned/running` Claude run。合并去重后按 Generation 主键读取 sharedReading 标记。加 `cc_generation_run(conversation_id, generation_id)` 的活跃状态部分索引，回归检查 Kiro 在 generation 状态已完成前后的保护。验证 run / Generation 的权威归属和历史数据一致性，保留孤儿恢复、已落终态但 native 尚未释放、超时、取消和原有锁顺序。这个步骤可以独立发布及回滚。

### 2. 让历史和 legacy 召回按物理周期查找

1. 在 Generation 的窄元数据投影中，保存 `conversation_id`、nullable 本源 `context_epoch_id`、类别（普通、唤醒、共享共读、维护等）、时间排序键以及需要的召回/投递状态。采用窄表或普通 typed columns，读索引前禁止依赖大 JSON。为 `(conversation_id, context_epoch_id, created_at, id)` 建合适的索引，初始周期通过明确状态区分“已确认无 epoch”和“尚未回填”。保留基底成员表或以小 JSON 列表查主键，维护原来的轮换提交 CAS。旧快照继续作为原有权威审计与重放来源。
2. 在同一一致性边界中获取一份 epoch descriptor。SQL 候选分别来自：`boundary_user_seq` 之后的真实触发 link、基底保留轮的触发及原有特殊轮成员、当前周期的合成轮次，以及边界后的和保留的共读摘要。按主键合并、复核现有 `historyScope` / `filterEpochHistory` 语义后才展开冻结 payload。对 `is_trigger` 加 `(message_id, generation_id)` 及适用的反向部分索引。显式 message IDs、无 epoch、失败后的工具结果、已删除和隐藏消息、外部运行与选择索引各按旧规则处理。真实触发条件不能仅以 Generation 自身 epoch 代替。
3. 在当前周期、时点和 Session 作用域内选取确实缺投递证据的 legacy 候选。以薄投影或覆盖标记区分已投递、已核验无应投递记录、尚待核验，以及因 native compaction 或重放被替换的记录。保留版本、内容哈希和片段粒度、历史时间 cutoff、社交依赖、ALWAYS 初始化与 fork 来源。回填过程中校验新旧重建结果。从写入时双维护开始，批量限制回填并单独验证；切换经核验已覆盖的范围，未知旧数据保留精确兜底。为空的账本也需要覆盖证据。为 Claude requested resume 和 Kiro resolved Session 添加细粒度索引；compact 边界从小元数据选择。调整旧 Session 的范围前验证相同 Session 的真实重放证据。
4. 对本期内部的放大做第二阶段优化。直接读取和本轮有关的小型 per-generation 历史投影（冻结 trigger/output、工具轨迹、附件、时间与召回来源）。保留完整 Generation 快照供 retry、审计和合法归档阅读，避免为提取一个触发反复枚举历代 `context_messages`。先以等价的轮次元数据选择候选，保留当前 budget 算法及同一轮的原子性。原生 resume 可在一致性经过验证后跳过不需要的完整重建，前提是保留原来的冻结语义和新 Session/retry 重建。
5. 扩充阶段观测后再缩短锁内工作。记录三段 preflight、连接池等待、agent/会话锁获取和持有、候选/快照/附件批量查询、经典召回、native/epoch/legacy 去重、JSON 编码、插入和 commit，外加 SSE 响应头与首帧、CLI init/load、prompt dispatch 和首正文事件。只记录阶段名、耗时、运行时、候选及字节计数。可评估在锁外构建不可变候选，进锁时复核 epoch、触发/选择版本、runtime、记忆 CAS 和任务租约；快照仍需与 active slot 和幂等确认原子提交。

### 备选范围

- **小改动先行。** 共读拆活跃分支，同时拆 `epochTriggerIds` 和摘要 OR。可为现有 epoch JSON 提取表达式加索引，并把查询改成候选 UNION 后按主键投影。表达式索引要与 `coalesce/nullif/trim` 及状态谓词匹配。历史语义复杂处仍需基底和触发 link。索引建立要读取旧 TOAST，插入/更新也多做提取，先测构建负载、WAL 和写放大。
- **以时间范围作额外剪枝。** 仅在证明轮换时间戳与已冻结成员对应后叠加，并用明确基底、真实触发、合成轮次及历史补写分支补齐。继续以 epoch 为权威。上文 242 ms / 8 ms 是这种诊断对照的运行结果。
- **异步准备与先回 202。** 只有把持久化 job、幂等键、pending Generation、冻结边界和失败/取消状态机设计为可恢复事务，才考虑兼容扩展。它最多改善确认时钟，仍须修复历史扫描。旧客户端对 pending、重试与 SSE 恢复的语义不能静默改变。

## 兼容和回归验收设计

| 验证 | 设计与通过条件 |
| --- | --- |
| 累计归档独立变量 | 隔离 PostgreSQL，虚构数据和 mock Claude Worker / ACP / API Provider。固定当前 2、20、50 轮和同一个保留基底，归档分别 0 / 500 / 2,000 / 5,000 轮，重复约 100–500 KiB 物理快照以及现有 link 密度。逐档检查 planner 的 Index Cond、候选数、TOAST buffer 和业务发包；归档增长不能增加普通发送触碰的旧快照数。无活跃任务时 guard 不能读取归档快照 |
| 当前负荷独立变量 | 固定归档规模，改变当前轮、附件/工具/语音量、候选记忆与 native 会话状态。核对耗时、实际输入字节、查询批次数、Node CPU/内存、快照/WAL 和首字。对照同一数据及新旧版本，轮换试验顺序，冷热缓存分别跑。每档至少 30–50 个有效样本，公布 p50/p95/max 与样本缺失；可将固定当前周期下长短归档 p95 差值 ≤ 20% 且 ≤ 250 ms 作为初始验收目标，再按隔离环境校准 |
| 上下文等价 | 用相同数据比较选中 ID、因果顺序、冻结输入、预算裁决、附件能力、工具结果、时间、最后一轮编辑/CAS/选择、显式与自动 trigger、失败后重试和 abort。验证无 epoch、带保留基底、重叠触发、软删/隐藏项、共读摘要、后台唤醒、跨轮换历史阅读和授权边界。重放旧工具结果始终无副作用 |
| 召回和 Session 等价 | 保留相同 ALWAYS / RECALL、依赖、audit freeze 和投递处理。增加账本为空、部分回填、旧快照、更新/append、未确认 compaction、fresh/fork/reuse/load/fallback、版本或配置变更和 Session 过期案例。以 mock wire 对比同一版本的 outbound 内容，以及不能跨会话或模型误去重的断言 |
| 并发与后台 | 保留通话、共读、唤醒、轮换与用户发送的安全让出规则。在准备到提交之间注入轮换、编辑、网络断开和 worker 重启；检查单会话 active 唯一、重复幂等、取消/回退、原生租约、actor/会话锁顺序。观察查询与等待分开计时，后台观察也要通过固定当前周期归档增长试验 |
| 前端和 SSE | 复用发送确认、握手和 Preview 12 浏览器回归。给消息写入、202、SSE 头、首帧和首正文分别注入延迟；断线后按序去重，终态与历史/fallback 恢复正确。Web 和 Android Vault 兼容测试单列，确认两次 pending 写及下一条草稿保留，历史分页与发送仍可独立工作 |
| 发布与回退 | 后续发布前用合成数据做升级、双写一致性、索引负载与旧客户端回退试验。先比较 shadow 候选及去重结果再切换读路径，避免引入付费重复生成。优化完成后在授权窗口用自然发生的生产流量对比发布前后 cohort，无需发测试消息。旧历史、附件、审计快照、Session、功能与上下文策略全部保留 |

本报告只交付审计及设计。生产数据的自然增长、现有日志精度、当前 Kiro 小样本及未测真机限制了逐阶段归因。下一轮实施可先消除已复现的归档扫描，再用阶段遥测确认剩余端到端延迟。
