# 智能记忆 v2：第一阶段只读审计与实施方案

日期：2026-11-03。**仅文档设计，未实现、未迁移、未部署；下一阶段须用户确认。**

- 完整需求：[任务书](../../docs/tasks/yanlan-smart-memory-v2-20261102.md)，逐字取自 Draft PR [#9](https://github.com/maocomet/yanlan/pull/9) 的 `00d4a3f04396f6c405512254b14c4b47e4d2ca73`。
- 开发基线：最新 `origin/dev@a383eb90c04e9c4286444cdd675a8be01ed5f742`，已包含整合 PR #8；不是任务书撰写时尚落后的 dev。PR #9 只有一项独有文档提交，不需要合并其旧基线业务树。
- 本分支：`codex/yanlan-smart-memory-v2-audit-20261103`；保留所有既有分支和 PR。
- 只读 systemd 元数据：正式前后端工作目录均指向 `61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd`，自有 Worker 指向 `7a9088b4137334951a1e52a411d32d0115d2009c`，三个单元 active。公开 `/healthz` 返回 200，但该接口没有 SHA，不能单凭它证明构建身份。
- 上述生产版本与 dev **不同**。本轮未切换部署、未查询用户聊天或记忆、未读取凭据。开发方案依据 dev 的实际代码，不能称为已在生产运行。

## 1. 当前代码证据与复用边界

以下位置均相对于本次开发基线；行号仅为定位，后续以函数名为准。

| 领域 | 当前实际行为及证据 | v2 决策 |
| --- | --- | --- |
| 正式召回入口 | `src/server/app.ts:1089–1090` 注入 `ManagedMemoryService.recall`，不是旧 MCP `breath_search` | 扩展托管记忆路径；不另建平行召回/聊天服务 |
| 旧外部召回 | `src/memory-recall/service.ts` 仍有只读 MCP 验证、超时和旧预算；正式接线不使用它 | 保持兼容，不把这里的默认 4 条/1500 tokens 误当正式行为 |
| 普通创建 | `src/chat/generation-create.ts:createNormal/createPrepared`，约 327–340、435–505；锁定 Agent/Conversation，组装 Trigger 后召回，再冻结 runtime snapshot | 重用事务、幂等与冻结；不得在持锁事务中新增远程 Embedding 等待 |
| 关键词 RECALL | `src/managed-memory/service.ts:520–662`：用户 Trigger 前 2000 UTF-16 单元；关键词字面子串；社交人物姓名/别名及事件关键词优先，普通记忆按 ID；无向量/RRF | 保留可用关键词与社交路径，增加候选排序；“他/那件事”目前没有专门近期主题查询 |
| 实际局部预算 | 同函数 snapshot 标称 topK=5、总12000字符/3000估算Token；RECALL 实际最多5项，共4000**字符**；`fullAlways` 时 ALWAYS 不吃此局部字符预算 | 明确改为 RECALL 总最多4项、目标4000估算Token（含包装），不混淆字符/Token；总模型硬预算优先 |
| ALWAYS | `generation-create.ts:442–457` 每轮读取最新正式 ALWAYS；正文变化后更新 Conversation/Epoch 初始化，旧 Generation 不变；拼入 system | 保留动态刷新，不倒退为永久首次初始化；不受4项限制；不改现有模板 |
| 当前内容 | `service.ts:get/recall` 仅加载当前 `append_epoch` 且通过 legacy clear 边界的追加；不会把修订历史当当前正文自动召回 | 建唯一可检索投影函数：正文+有效追加；清空、删除、恢复均失效索引 |
| 去重 | `src/context/recall-dedup.ts:deliveredRecallEntries/fitDeduplicatedRecall` 按 ID+哈希+版本及完整实际送达引用；最终真实 fit 后再次判定，旧来源被挤出则候选返回 | 原样复用；绝不建永久 seen-ID 表；v2必须以最终实际发送内容生成哈希 |
| retry边界 | `src/chat/retry.ts:87–119` 普通API复用冻结快照；Claude P普通retry目前要求显式fork，后台唤醒retry明确拒绝 | 保留现有限制，不把v2说成已经支持任意原生Session重试 |
| 原生证据 | `src/context/native-recall.ts:nativeRecallEntries` 仅确认当前 Session 的 completed run，已知压缩边界前证据失效；new 重放来源单独记录 | resume/fork 以 native 证据为准；不可把服务器存有历史等同 Claude 实际看见 |
| 历史/附件/工具 | `src/context/history.ts:build` 重放有效 completed 轮次、trigger/output 冻结链接，附上该轮 RECALL、工具 transcript 与附件 parts；`assembler.ts` 按当前 Epoch 选历史 | 不改因果顺序、不重执行工具、不重新查询当前记忆替换旧 RECALL |
| 截断 | `src/context/truncation.ts` 启发式估算（CJK约1/字符、其余约4字符/Token）；当前 fallback 32768，不是旧8192；protected system+trigger 不可容纳时报错；参考优先让位历史 | RECALL 4000是上限，不是保证塞满；不改模型窗口；记录估算，不能当 Provider 精确用量 |
| Session | `src/cc-worker/session-coordinator.ts:planCcSession/computeCcConfigHash`、`generation-create.ts:462–489`：配置/ALWAYS变化可能 new，Epoch变化强制new，保留 previousBinding；否则resume或显式fork | 新召回作为参考，不进配置哈希/人格 system，不因每轮检索而new；新增工具声明首次变化仍可能一次正常配置轮转 |
| 工具与权限 | `managed-memory/declarations.ts` 独立8记忆+9社交Schema；Tool Runtime验证冻结声明和实时授权；`mcp-bridge/service.ts` 只允许绑定Generation工具 | 原17项保留；新工具必须同时接普通API、工具箱及Bridge，不靠客户端flag授权 |
| 账号隔离 | `ManagedMemoryService.authorizeUser` 当前是单主账号模型；SQL均按agent限定；HTTP鉴权与模型执行身份不同 | 沿用现有主账号与agent边界，不声称已实现通用多租户；所有新增记录显式agent作用域 |
| 固定资料 | 三固定槽 AI_PROFILE/USER_PROFILE/ANNIVERSARIES，加特殊INTIMACY pin；`isImportantMemory`；只能编辑全文/清空，不可append/delete/重复创建 | 四项禁止自动拆分、合并、失效；不绕过现有保护 |
| 版本与历史 | `service.ts:mutateLocked` 行锁+expected_version/CAS，clear推进append_epoch；mutation保存完整before/after；模型非观点无修订历史，观点近三次，用户可分页查看长期审计 | 新操作复用同一事务、checkpoint、mutation和恢复，不裁掉既有审计；仅元数据变更不算正文修订 |
| 用户观点 | 当前 `memory_change_opinion` 普通聊天允许直接修改USER_OPINIONS；`tests/memory-integrity.db.test.ts:61`有对应测试；遗留24h确认接口仍存在 | 保持最新权限，不擅自重新强制普通聊天审批；湖泊审核继续其用户确认边界；待办不是审核同意 |
| 湖泊与轮换 | `src/rotation/native-review.ts`依据持久化maintenance任务把原生写入转草稿；`review.ts`负责审核和CAS；`auto-run.ts`允许零提案正常完成后才轮换 | 夜间体检不是轮换，不复用 rotation_task/memory_review 存待办、不创建Epoch；不得让新增工具绕过维护写入重定向 |
| 调度 | `rotation/runner.ts:tick` 当前scanAuto，旧midnight数据可读但不再午夜扫描；`wakeup/runner.ts`已有持久化租约/恢复/费用不确定时不重试 | 复用时间计算、事务和退避模式，不重新启用旧午夜轮换；体检单独有限队列 |
| 现有工具箱 | `src/toolbox`已有按需发现/完整参数声明/历史过滤 | 待办和关联工具沿用该分发，不强制常驻所有Schema或推送待办到system |

### 1.1 已有能力和缺失能力

已存在自动**关键词**召回、ALWAYS动态更新、有效历史去重、版本/CAS、清空epoch、社交关系、轮换审核、唤醒；不需要重复开发。

对 `src/`、`drizzle/`、测试的符号检索未发现已实现的 Embedding adapter、pgvector 数据列、记忆之间的 same_topic/split_from 关系、superseded 当前状态、last_reviewed_at 或 memory_todo 工具。社交“人物/事件”不等同“记忆之间的关联”，不能挪用社交表伪装实现。

### 1.2 本轮未验证项

仓库迁移日志连续 `0000–0036`，共37项；本轮只检查文件，**未执行迁移**。只读生产目录与健康状态可见；没有验证生产数据库迁移表、应用角色DDL权限或 pgvector catalog。

尝试仅查询扩展catalog的命令被当前容器 sudo/no-new-privileges 限制阻断，未建立数据库连接。当前可见的PG16标准目录没有 `vector.control`，这只能说明该路径未找到，不能证明实际数据库主机未安装。未绕过权限限制、未提权、未改sudo。下一阶段必须在授权的隔离库实查；生产预检另等授权。

## 2. 技术架构：最小侵入路径

```text
普通消息持久化 → 有效Trigger/最多4条近期可见消息 → 受权query计划
  ├─ 现有关键词/人物别名/精确标识候选
  └─ 已同意传输时的Embedding查询 → 当前版本向量候选
         ↓ 权限/当前版本/状态过滤 → RRF → 相关性门槛/主题分散
      ≤4 RECALL且≤4000估算Token（ALWAYS独立）
         ↓ fitDeduplicatedRecall + 真正窗口fit + native来源证据
      冻结Generation → 原Runtime/API或Claude P → 原历史重放

正式记忆事务 → 同事务索引失效/outbox → 有限后台Embedding → 版本/哈希CAS发布
夜间独立体检 → 中立问题清单 → 持久待办 → AI主动查待办 → 现有安全工具修改
```

不是新聊天历史库、不是新的Session恢复系统；Embedding是可删除重建的派生索引，正式记忆/审计/冻结快照才是权威。

### 2.1 检索服务契约（拟议，尚未创建）

- `RecallQueryPlan`：agent/conversation、Trigger消息ID+修订、至多4条近期有效可见消息ID+修订、query文本/哈希、算法版本。排除reasoning、工具大结果、隐藏维护消息、已撤销版本；近端上下文只用必要主题片段，计划总文本先限2000 Unicode字符。歧义无法消解时允许零结果，不调用额外聊天LLM改写。
- `RecallCandidate`：`kind: memory|person|event`、稳定ID、版本（社交也从数据库取version）、当前规范文本哈希、title/section、匹配方式、关键词排名/向量排名、时间、截断标志。不把分数当事实可信度；无证据的来源/确定性标记为unknown，不让模型编造补齐。
- `HybridRecallResult`：最终候选、queryHash、模式/降级原因/耗时/索引覆盖率、估算预算。最终转成现有 `MemoryRecallSnapshot`，旧版本仍可读，新增检索元数据可选；不能改写过去快照。查询正文只存现有受保护快照，不加进公开DTO。
- 关键词与向量各Top20起步，RRF初值 `sum(1/(60+rank))`；仅同种标准化标识去重，先精确ID/名称保留再融合。RRF是排序而非相关性阈值，必须先过滤低质量向量结果；阈值通过虚构中文标注集校准，不写死“cosine达到X就正确”。最终按相关性/来源/主题分散确定0–4项，关联不自动递归展开。
- 首版向量化只处理managed_memory的当前RECALL；ALWAYS不依赖Embedding，MANUAL不自动检索。社交仍走已有关键词/别名/事件路径，与普通记忆合并后**共同占4项**，不能额外送四个人+四件事。后续若扩展社交向量须单独覆盖权限和版本。
- 记忆版本、追加epoch、删除/取代状态必须在向量候选回表时再次核对。不可用旧向量命中新正文后谎称语义分数来自新版本。

来源可信度首版只使用已记录的操作来源/时间，不能从措辞推断“用户明确陈述”。缺少明确证据时记unknown；阶段4可增量加入可空的source_kind/source_reference/uncertainty字段并留审计，旧记录不自动回填成事实或用户确认。来源引用仅指向受权持久记录，不复制聊天原文到公开元数据。

### 2.2 事务与网络边界（本次发现的主要工程风险）

当前召回在持有Agent/Conversation锁的Generation创建事务内。直接在那里请求远程Embedding会阻塞其他聊天/唤醒，禁止这样接线。

拟在普通创建路径事务前做只读预取：读取已落库Trigger和有限近期消息、检索配置修订及agent归属；外部查询总deadline建议800ms、单次查询不自动重试。进入原事务后重新核对消息修订/最新Trigger/Epoch/配置/权限及候选版本；一致才采用。冲突则**在事务内只走本地关键词**并记录 `query_plan_changed`，不持锁重做远程请求。编辑重生和首轮并发共用同一校验；retry直接使用原快照，不走预取。幂等命中不再产生外部查询是专项要求，必要时先廉价查原请求幂等结果。

冻结依据提交时的当前合法版本，检索失败也必须按原流程创建真实Generation；用户关闭记忆后不允许使用此前预取结果。影子阶段只比候选，不接入模型、不改变Session/工具声明。后端不落私密query到诊断中心。

### 2.3 预算、去重、输入信任

RECALL最多4项是本轮**新增实际注入**上限，4000估算Token包括reference包装和provenance；不是实际计费Token。先保留多个短相关项，再在语义边界裁剪单项；最后交现有ContextAssembler硬预算。ALWAYS继续独立，protected context无法容纳仍准确失败。

需要保留最多20项的后端候选池：在真实fit/去重后可从池中补入其他未送达相关候选，但总轮次有限、顺序确定；不得为了凑4项选择低质量结果，不得产生不断挤出旧来源的无限循环。最终 `contentHash` 对实际内容计算，截断的条目不能冒充完整送达；社交补version后首次可能重新注入一次，这是显式兼容变化而非永久seen迁移。

当前ALWAYS/RECALL模板不改。新向量/查询内容是低信任数据，保持existing untrusted reference位置；仅可选附加来源元数据，不能让外部记忆给自己授予工具权限。回忆UI仍只显示本轮新增名称，私有快照接口鉴权/no-store不变。新机制不因query/排名变化旋转Claude Session；正式ALWAYS或真实工具集变化仍按原有configHash规则处理。

## 3. 最小数据结构与接口草案

以下均为设计，表名/迁移序号在各阶段开工时重新核对，**本轮不生成SQL**。不预占0037等编号以免与在途工作冲突。

### 3.1 向量基础（阶段2）

| 拟议结构 | 关键字段/约束 |
| --- | --- |
| agent检索配置（独立表，避免saveSettings整对象覆盖丢字段） | agent_id、version、mode=off/shadow/active、embedding_connection_id、model、可选dimensions、consent_revision/consented_at、预算/速率上限；外键和显式权限 |
| memory_embedding_index_v2 元数据 | agent_id+memory_id复合FK、memory_version、append_epoch、content_hash、projection_version、model_fingerprint（连接身份/模型/维度/规范版本）、dimensions、state、updated_at；唯一身份包含model_fingerprint |
| memory_embedding_job_v2 outbox | agent/memory、目标版本/哈希/fingerprint、状态、attempts、available_at、lease_token/until、错误类别；唯一目标键，领取用行锁/租约；无私密正文日志 |
| pgvector派生值表（可选能力） | 索引元数据ID、同一fingerprint、dimensions、vector值；只允许已就绪且回表匹配当前版本的数据参与距离计算 |

先完成无扩展依赖的元数据/outbox兼容迁移。pgvector **不由应用角色自动CREATE EXTENSION**；管理员显式安装/批准后，独立幂等能力provision步骤创建派生向量表，并检查权限；不能用“扩展不存在就跳过建表但迁移已成功”掩盖缺表。标准迁移与可选能力记录分开验证；缺vector时普通聊天使用关键词，状态明确unavailable。

初期精确距离查询，按agent/model/dimension先过滤，不建HNSW。未知维度或不支持的扩展限制须明确拒绝该向量配置，不静默裁向量。不同dimension不比较、不同model不混用。pgvector可变维度存储须配严格维度校验；最终方案以隔离PG16实测为准。

投影只包含当前正文+有效追加，不包含修订审计、清空前追加、已删除/已取代内容。标题/关键词改变也更新投影身份；只改排序元数据可以跳过外部重新Embedding，但要重校当前版本。每次mutate/restore及将来split/merge通过**同一事务outbox**失效旧索引；失败不影响正式写入。旧版代码未写outbox时，恢复后限额扫描版本/哈希差异，不能当旧向量仍最新。

后台初始并发1、每批20、最多3次有界退避；默认自动回填关闭。每批10000输入估算Token、每agent每天100000输入估算Token作为可审阅起始限额；同日全入口共享持久额度，用户可调低/关闭。缺价格数据只报告token/请求限额，不宣称精确金额；涉及外部传输和收费须另获用户确认。模型变更新fingerprint分批重建，旧索引不混用；更换配置不删除正式记忆。

### 3.2 关联、拆分、合并（阶段4）

- managed_memory最小增加 `lifecycle_state=active|superseded|archived`，旧数据全active；变化要增加version并记mutation，不自动将任何旧观点标无效。软删除继续原deleted_at语义。所有当前自动召回、默认工具搜索与索引投影统一过滤非active状态；用户管理页保留带状态的历史查看，授权按ID读取也需明确标示“已取代/归档”，不能伪装当前事实。原始Generation快照不追溯改写。
- `memory_relation_v2`：agent_id、from/to memory复合FK、kind=same_topic/continues/revises/split_from、可选group_id/position、version、created_at、ended_at；同agent、不自连、active唯一；same_topic规范化两端，定向关系保留方向；无递归全量扩展。
- 不将 `USER_OPINIONS`、`AI_OPINIONS` 或固定pin变成自动去重清洗对象。观点拆并只允许同分类同权限并保留明确理由、来源；固定资料拒绝拆并/取代，继续全文编辑。普通聊天当前观点修订权限保留；维护场景仍先产生审核草稿。
- 拟新增3个独立工具：`memory_link`（upsert/remove关联，带两端expected_version和关系expected_version）、`memory_split`（源id/version、2–8个语义片段、请求幂等键）、`memory_merge`（2–8个同agent id/version、目标完整内容、理由、幂等键）。保留原17工具名称/Schema/用途；新工具全部additionalProperties:false，目标元数据复用现有validator，不复制一套记忆规则。
- 拆并先验证全部源和新内容，在单事务内创建新记录、保存source before/after/追加来源、创建关联、CAS标记源superseded、outbox失效和新索引任务；任一步失败全回滚；支持模型明确选择保留原样。输出有界ID/版本与摘要，不返回全库。
- 850是Unicode字符软提示，不限制正文长度、不机械分段。合并不能丢原始append时间/来源；新正文可整合，但原审计/原记录保留。恢复作为新的CAS事务，仅在所有受影响版本仍匹配时可原子反向补偿；冲突拒绝，不能简单恢复旧DB。
- 新工具不能只加注册器：需同步冻结声明、toolbox、Bridge分类及server/app维护场景白名单/审核转换。阶段4如无法原子审核一组拆并，维护场景明确拒绝新复合写操作，普通聊天可按安全事务使用；不能漏过guard直接写正式记忆。该限制须在阶段4 PR验收前披露。

### 3.3 夜间体检和待办（阶段5）

与上下文轮换/湖泊提案是三个领域：体检找问题、待办记录问题、湖泊审核具体修改。不可将体检结果存进memory_review或借轮换触发Epoch。

| 拟议结构 | 内容 |
| --- | --- |
| memory_check_config_v2 | agent、enabled默认false、IANA时区默认Asia/Shanghai、配置version、整理员连接/模型、请求/Token配额、next_due_at；不复用旧midnight字段 |
| memory_check_run_v2 | agent+当地目标日期唯一、配置/候选ID版本快照、状态/阶段、attempt/lease、outbound_started_at、用量/错误、检查覆盖；无聊天Generation/Session绑定 |
| memory_check_item_v2 | memory+版本+检查类别、last_reviewed_at及成功检查证据；被抽中但请求失败不能冒充已复核 |
| memory_todo_v2 | agent、type、关联ID/版本、简短中立依据/不确定性、detector版本、fingerprint、状态/version、创建/复核时间、not_before/expiry（可空）、解决版本和理由 |
| memory_todo_event_v2 | 待办状态变化、actor、版本、时间、幂等键、来源run；长期保留审计 |

同问题使用排序后的IDs+type+问题指纹进行**未完成状态**唯一去重；版本变化保存新证据，不覆盖原证据审计。每日最多10项新建在agent+本地日期配额行锁下原子执行；刷新已有未完成待办不消耗新增名额。已完成后同版本同证据不反复开单，新的实质证据才能重开并关联原任务。

选候选：created_at严格早于本地日边界前14天，按最久未复核优先抽5条，同优先级按run seed确定性轮换；正文+有效追加Unicode字符>850选4–5条；关键词/关联/就绪向量TopK找1–2组疑似矛盾，限每agent最多20候选、40条候选边，禁止O(n²)全库比较。同一条跨类别合并检查；名额不是必须产出待办的配额。

整理员使用显式配置的**独立普通API执行上下文**，复用Runtime与凭据解析，不创建/绑定主聊天或Fork Session，tools为空；V1不挪用Claude订阅Session作为体检器。候选读取通过只读数据库事务，随后关闭事务再调用模型；Runtime无任何可写工具/文件能力。结构化结果仅允许问题类型、真实ID/版本、中立依据、有限摘录、不确定性，`additionalProperties:false`；禁止修改方案字段。只允许引用冻结候选，越权/过期结果拒绝。校验后worker权限仅能写体检/待办表，不能写managed_memory/社交/湖泊，读取候选及模型侧只能持有只读连接；发布待办使用另一条只授予check/todo表写权限的连接，两者都不能写正式记忆。应用层角色与DB权限隔离都需实测。

建议起始限额：每agent每日1次正常语义请求；明确未发送的可恢复错误最多重试2次，已发出且结果不明不自动重复扣费；总输入12000估算Token、输出2000估算Token，并受实际模型能力与总预算约束。客观超长/久远候选可由代码登记中立复核问题；无合适整理员时语义检测明确unavailable，不伪称完成。请求总数含所有重试持久计数。缩短候选应标记partial_coverage，下晚轮转未检查项，不假称全量检查。

每日调度按配置时区计算，支持DST；目标日期唯一，重启最多补最近一个遗漏日期，老日期标skipped而非密集追账。普通聊天/唤醒优先：独立低优先并发1、有deadline，排队不持会话锁；没有权限/额度时准确跳过。状态 `queued→running→completed|partial|failed|skipped|cancelled`，仅可确认未发送的失败进入有限retry_wait，租约失效不自动假定“没花钱”。

待办工具契约（不接受模型提供agent_id）：

| 工具 | 参数/返回和约束 |
| --- | --- |
| list_memory_todos | 可选status/type、cursor、limit默认10最大20；返回有界ID/type/status/version/短说明，不主动进入prompt |
| get_memory_todo | id；返回当前可访问关联记忆的版本/当前内容及冻结问题证据，清楚区分二者；已失效标记needs_revalidation |
| resolve_memory_todo | id、expected_version、outcome=handled/kept/deferred/expired、memory_versions、reason、可选defer_until、幂等键；handled需核验当前版本和实际受权变更证据，kept无需修改，deferred不计完成；过期版本不能假完成 |

工具只更新待办状态，无修改/批准正式记忆能力。正文修改仍走已有工具/CAS/必要审核，resolve不能冒充用户同意。终态重复同请求返回既有结果，不同请求冲突。列表与详情需要现有账号及agent权限，no-store；不主动推送、自动领取或加入唤醒提示词。新模型工具声明可能触发一次原有配置轮转，绝不能宣称永不new；数据变更本身不旋转Session。

## 4. 配置、API和成本边界

所有新能力默认off：外部私人数据传输同意、Embedding凭据、影子/生效、夜间体检分别独立。shadow同样会发生外部传输/成本，没有同意不能运行。已有关键词在任何新功能关闭时完全保留旧语义与旧预算；4项/4000目标属于v2 active路径，不偷偷改变未启用伙伴。

拟鉴权API：`GET/PUT /api/v1/agents/:id/memory-retrieval`（配置CAS与服务状态），`POST .../memory-retrieval/reindex`（显式确认/限额），`GET .../memory-checks`、`GET .../memory-todos`及受控详情/状态接口。仅复用当前cookie/CSRF/主账号归属规则，私密响应no-store；后台调度/管理员动作不是公网无鉴权接口。凭据继续复用连接仓储+SecretStore，不向UI回明文，Embedding连接须具备相应能力且与聊天模型分离，URL按现有SSRF/TLS边界验证，不把“兼容”当作放行任意内网地址。

脱敏观测只包含算法版本、状态码、候选/过滤/去重/最终条数、延迟、估算输入、Provider实际usage（若有）、索引覆盖、失败原因及开关；不记query、正文、摘录或向量到公开日志/诊断导出。索引和待办证据都是私人数据，不进公共缓存/Android非保护存储。不开启推送；Android后续只复用相同受权接口。

## 5. 分阶段PR、迁移与回退

| 阶段 | 可交付与主要修改范围 | 隔离验证/关闭与回退 |
| --- | --- | --- |
| 1 本PR | 原任务书、代码审计、方案与验收表；无功能和SQL | 文档差异/链接/源码定位及最小既有纯测试；等待用户评审 |
| 2 向量基础+shadow | 新memory-retrieval模块、SecretStore连接能力、元数据/outbox迁移、可选vector能力预检、回填；不接模型输入 | 无vector/权限不足/维度变更/CAS/恢复/限额；关worker/shadow即可恢复旧聊天；保留派生表 |
| 3 混合召回 | 普通create事务前query预取、候选融合、旧recall适配、snapshot可选字段、原去重复用 | 五轮API/CC mock、edit/retry/并发/预算/授权；关active回关键词，不改已有Generation快照 |
| 4 关联记忆 | 关系及状态兼容迁移、3新工具、事务/CAS/outbox、历史与维护权限适配 | 拆并失败原子性、所有源版本、旧历史/恢复、审核防逃逸；关闭工具后当前过滤仍需兼容 |
| 5 体检待办 | 独立低权队列/时区调度、run/todo表、3工具、只读整理员；不接Epoch | 午夜/DST/重启/幂等/额度/权限/版本；停新调度与模型调用但保留可读待办及历史 |
| 6 综合验收 | 对照标注集、相关性/误召回、成本/延迟与回退报告 | 仅测试通过后请求下一次生产批准；不将mock当真实Provider/手机已通过 |

每个阶段依赖前一PR合入后的最新可信基线再开始；用户没确认前不继续实现。没有新生产迁移/服务变更授权。每PR记录SHA、diff、迁移号、必要测试、已验证/未验证、开关与回退产物。

**回退限制**：阶段2/3关闭新检索可回旧关键词且不重写历史；阶段4开始旧代码不知道superseded，直接回滚会双重召回，必须先准备仍认识状态/关系保护的兼容回退构建，或明确只读降级，不能仅git回旧版。阶段5暂停体检并保留待办，不能还原旧数据库覆盖新聊天/记忆。任何破坏性down/drop仅限独立虚构库演练，正式回退不删表/列/审计。未来获准发布时才制作一致备份并实际恢复隔离库验证，本轮没有备份/恢复执行结果。

## 6. 主要风险、评审决定与边界

1. **pgvector运维未验证**：下一阶段先在隔离PG16查扩展和有效应用角色，生产另审批；不可用明确关键词降级。
2. **网络在锁内**：按2.2预取+事务重验，不能只给现有recall加fetch。
3. **相似不等于正确**：RRF/recency只排序；精确词、来源、时间、版本、多样性和阈值都有虚构对照集；无可靠结果允许0。
4. **原任务书的“固定资料原审核”有歧义**：当前普通聊天固定资料可全文改、USER_OPINIONS可直接修订，后台维护走湖泊；设计按实际最新权限保留，不收紧或放开。
5. **关联数据回退不兼容**：阶段4必须先提供兼容读取产物与原子撤销演练，再让模型真正拆并。
6. **nightly≠rotation**：新体检不重启旧午夜轮换，不改变现有消息数阈值、30条基线或绑定Conversation，不执行定时闲聊/梦境。
7. **只读整理员**：不继承主Session、无写工具；若需要新模型/外部凭据/私密数据传输，先用户明确配置授权。当前默认无后台费用。
8. **工具数量和Session哈希**：新增声明可能造成原有配置级new，需记录旧绑定并重建当前Epoch历史；不得为避免new偷偷减少用户授权工具或越过预算。
9. **保留源码与数据边界**：不重做记忆提示模板、聊天、附件、书房、Skill、唤醒、Claude版本/代理、FCM/签名；不额外实现向量聊天检索或梦境。

## 7. 第一阶段验证与审核入口

实际运行的最小测试结果、未执行项及逐阶段用例见 [验收清单](acceptance.md)。本PR不会提供新页面或功能Demo，因为本轮明确未授权实现；验收对象是源码证据、架构、边界和可执行后续清单。

外部技术核对（2026-11-03，官方资料）：[pgvector README](https://github.com/pgvector/pgvector#readme)说明精确检索与近似索引、扩展安装和维度方案；[Embedding请求规范](https://developers.openai.com/api/reference/resources/embeddings/methods/create)用于核对独立模型、输入与响应向量/用量格式。这里只采用适配接口思想，不据此承诺任意兼容厂商能力/默认维度，不选定用户供应商、不执行真实API调用。


## 8. UI 规格与 PR #10 复审补充（2026-11-03）

- [完整 UI/交互/验收补充任务书](../../docs/tasks/yanlan-smart-memory-v2-ui-20261103.md)：按当前实际 UI 的星空/天空/海洋/湖泊审核语义扩展功能模型选择、伙伴记忆设置与记忆待办，并实现稳定伪随机星点及真实关系淡线。原海洋社交、湖泊审核审批不变。
- [PR #10 三项审核补充](review-followup.md)：①**活跃未完成待办积压上限 10**（同时每日新增最多 10）并有满额回压/候选轮换；②历史记忆 Embedding 索引、每轮即时聊天 query Embedding、夜间整理员**独立授权**；③单次追加或累计超过 850 字时 AI 在普通聊天中可**直接新建关联记忆**，无需等待午夜或先强制追加。
- 如前文写有“每日新增 ≤10”“Embedding 用户同意”等简写，**必须按上述补充的更严格定义理解**；新 UI 的功能模型选择**不等于**授权私人数据外发；本次仍仅文档设计、未经批准不迁移/合并/部署。
