# Yanlan · 记忆召回 V1 专项修复：通话来源 / 当轮写入 / Epoch 去重 / 实际四条 / 审核可用性（Gemini 自主实现与发布）

日期：2026-11-23  
发起：猫猫 / 小喵；依据 AGY《Yanlan V1 影子召回连续失败根因排查与限制过严分析报告》（2026-11-23）及用户的三项真实体验反馈。  
任务性质：**正式授权开发、修复、测试、集成、按现行发布流程自主部署生产 Web/PWA 与必要后端**。不是只读分析任务，不是要求用户逐项确认。

## 0. 基线、授权、边界：先读此节

- 本任务文档从当时最新的语音通话功能线 **feat/yanlan-call-v1-p1-p3-20261122 @ 327558940d05a109d96e2860a1cad73ae911b6b6（PR #43，编写时仍 open）** 派生。旧默认 dev 停留在 11 月初，**禁止直接从旧 dev 开工或合入旧 dev 覆盖新功能**。
- **开工时必须重新核对**远端所有相关功能线、生产前/后端真实 SHA、通话 V1 已上线代码、PR #43 与其他在途 PR 的祖先关系；以实际最新、包含通话及现有召回能力的可信完整功能线建立独立实施分支。上面的 SHA 是文档写作时快照，不是永久钉死基线。合并/集成时不得丢失表情包、语音输入、HTML Artifact、Call V1、其它已发布修复。
- 先读 **AGENTS.md** 与 **docs/development-and-release.md**。涉及「回忆」视图才读 **.agents/skills/yanlan-ui-design/SKILL.md**。依仓库的分级验证、最小切换和轻量备份策略实施。
- **猫猫授权：** Gemini 自己排查、设计细节、改代码、补测试、建 PR、解决 Git/文件/依赖/普通测试问题、通过真实门禁后合并并按流程直接发布；**中途不要反复让猫猫选择、上传、执行命令或充当 AI 传话员**。一般问题自主解决；真正超出授权的不可逆数据风险、权限缺失或客观无法通过的发布门禁才对该危险动作 NO-GO，明确写出具体阻碍并交付已完成部分，不假报已上线。
- **用户原则：** 单人长期陪伴软件，别堆新的前端开关、二次同意、每天次数、固定候选审核 Top K/轮数上限；保留真实权限、密钥/数据保护、CAS、幂等、上下文和 Session 因果完整性。不要改模型、Provider、API Key、代理出口。**本轮先修稳既有召回，不接 Callback_DLC 联想功能，不重构无关系统。**

## 1. 现象与已知线索（都要复核，不以报告代替重现）

AGY 2026-11-23 对正式库只读诊断：通话 V1 上线后最近 35 次影子审核约 26 次在第一步失败，集中为 **reviewer_source_changed / trigger_or_frozen_input_mismatch**；通话的已完成 Generation 也被来源过滤，通话结束后普通文字聊天会在同一 Epoch 持续连锁失败，轮换后短暂恢复。报告认为另有 300 次历史 **reviewer_rate_limit**、少量 reviewer_invalid_json / reviewer_invalid_ids。具体数字是该次只读诊断快照，不得当作发布后的实时指标，也不将上游 429 误当成所有本地故障。

用户另有 **三项实际体验**，必须作为独立可验收问题：
1. **当前 Generation 内刚新建/追加/修改的记忆，竟又被该 Generation 召回**，尤其 Shadow 在回复后审核时能读到事后写入。
2. **同一上下文轮换周期（Epoch）内，同一条 RECALL 记忆反复自动注入**。用户原先约定：**同一 Epoch 一条记忆最多自动召回并实际交付一次；换 Epoch 后重新具有资格**。
3. **实际看到了五条召回，产品约定最多四条**。须分清审核候选、审核选中、人物事件的依赖卡与真正注入、UI 展示的“条目”。

主要定位文件（依据已审代码，开工后重查最新）：
- src/memory-retrieval/reviewer/{source,active,service,worker,core,quality,scoring,vector,batches,policy}.ts
- src/memory-retrieval/{candidates,projection}.ts、src/memory-retrieval/scoring-experiment/{query,tokenizer,bm25}.ts
- src/context/{history,assembler,recall-dedup,native-recall,memory-reference}.ts
- src/chat/generation-create.ts、src/managed-memory/service.ts、src/call/service.ts
- Generation / Epoch / message / memory mutation / append / social events 的 repository、迁移和相应测试。

## 2. P0：根治 call_event_prefix 与 call_turn 触发的来源误判

### 2.1 区分「原始权威正文」与「实际发送给模型的合成输入」

- 当前 HistoryBuilder 可能把 call_event_prefix 加在旧 Trigger 前，再把冻结的 <memory_recall> 后缀拼入；ContextAssembler 在历史扁平化时遗漏已有 sourceContent；GenerationCreate 将 assembled.messages 内容写入 input links；Active 的最终冻结又用 context_messages 的合成内容覆写 input links。
- 结果是：**合法系统注入**（通话挂断/插话前缀、语气提示、Context budget notice、召回参考）被当成用户编辑原文；带前后缀的历史从此污染当前 Epoch。
- 修复应保留两种有明确职责的快照：**来源原文/可核验出处**与**实际提交模型的合成输入**，以及注入类型/版本/来源的机器可验证证据。可在现有 runtime_snapshot / link 协议上最小扩展，必要时做兼容迁移。**不能粗暴地把所有 generation_message_link.content_snapshot 改成纯原文**，因为该字段也承载历史和重试的冻结实际输入；更不能靠按字符串随意删除任意用户文本冒充验证。
- 统一改好 HistoryBuilder → ContextAssembler → GenerationCreate → Active 冻结 → reviewerSourceProof 的数据流。上下文拼装既保留实际模型输入，又能独立取得不包含系统前缀、引用、工具结果、派生语气的权威 prose；检查已冻结输入和真实原文版本，而不是拿注入后的内容与 message.content 直接字面比较。

### 2.2 Call Turn 是合法对话，不是内部事件垃圾

- src/memory-retrieval/reviewer/source.ts 当前存在 m.source_event IS NULL 过滤，导致 source_event.kind='call_turn' 的真实用户/助手消息被排除。本轮要按已授权的消息类型、role、可见性、完成状态 **显式允许合法 call_turn** 进入 Trigger / 有效近期上下文。
- 仍须排除 reading_summary、call_summary、user_send_cancelled、隐藏/取消/未完成的非对话事件以及工具内部/提示词文本；不把语气猜测/通话事件提示当成用户自己说过的话。
- 普通文字、纯语音、Call Turn、挂断后的第一条文字、插话打断、上下文轮换前后的连续聊天，都必须正确。

### 2.3 无需强制换 Epoch 即修复旧冻结数据

- 已存历史可能缺 sourceContent，或带有合法 call_event_prefix + renderedReference + 语气/预算合成片段。提供**可严格证明来源**的兼容读路径：使用同一 message/Generation 的真实冻结原文、runtime 注入元数据与原样组成关系核对；不能相信任意形似提示的用户输入。
- 对当前 Query 真正使用的 Trigger / 必要最近历史做严格证明；与本轮 Query 无关、已删除/已编辑的很久以前历史只移除其不合格证据或重建有效上下文，不要把一处无关旧消息变更扩大为本轮全失败。需要证明仍有参与检索的历史时必须验证；不可用就安全退化为仅当前句，显示 partial source evidence，不伪称完整成功。
- Shadow 对已完成 Generation 使用生成当时冻结的合法可见来源；Active 严守当轮 Epoch 归属与版本。真实权限、跨伙伴、删除/隐藏和重试/再生成机制不被绕开。

## 3. P0：本轮写入的记忆不得本轮再次召回

- **以 Generation 创建/冻结时刻为本轮候选的时间与因果上界**，而非 Shadow reviewer 真正开始的墙钟时间。必要时冻结 memory revision / append epoch / event 版本或读取可审计的 mutation 记录。
- 统一适用 managed_memory、合法 append、social_person、social_event、依赖人物卡、经典 fallback、V1 Active、Shadow、Embedding 命中与其他候选路径。**本轮之后才创建、追加、编辑产生的新版本/片段都不可作为本轮既有历史召回**。
- 既有记忆在本轮被编辑：如果无法从现存快照重建当时有权读取的旧版本，局部跳过该候选，**不得把新正文伪装成旧的已存在证据**；不因单条候选变动杀死整轮。删除、权限收回不得通过历史快照泄漏。
- 下一轮 Generation 可正常使用上一轮落盘的新记忆；当前用户主动通过工具查看/写入记忆不应被莫名禁止，限制的是**本轮自动回忆注入**。
- 不要为解决这个问题直接冻结整个常年记忆库、永久跳过新内容或要求重建全部 Embedding。

## 4. P0：严格按当前 Epoch 的「已实际交付」账本去重

- 用户硬性语义：**同一个 conversation / agent / 当前 Epoch 中，单条 RECALL 记忆只自动注入一次**，跨 Epoch 重新有资格；**不因内容 Hash、version、部分片段改变而视作新记忆**。人物事件和依赖人物卡必须有稳定 ID 的关联去重。
- 当前 recall-dedup.ts 的 remaining() 是**有效历史已送达片段去重**：当引用从当前可见窗口中消失、或文本只剩未送达部分，会重新放出同一 ID。这不能实现用户的 Epoch 级约定。应在保留有效历史验证的基础上，建立 **按 agent + conversation + epoch + memory kind/id 标识的已实际交付账本**（数据库原子性 / 幂等 / 唯一约束），而不是 JS 进程临时 Set。
- **只有正式聊天实际交付、完成且可以核验的 RECALL** 计入；ALWAYS、Shadow 预测、Reviewer 仅选中、候选、仅索引、未注入、取消/失败且未确认送达者不计。Claude 原生 Session 的可证实送达必须尊重 native-recall 边界；重试/同一 Generation 不能重复入账；并发和进程重启后结论一致。
- 当先前注入的片段因上下文窗口裁剪而不可见时，本 Epoch 的“已经自动召回过”仍生效。不要通过强制轮换/清空现有对话来消除重复。换 Epoch 后历史账本可保留作审计，但不能继续压制新 Epoch。
- 账本的写入时机/事务与 completed Generation 对齐，避免出现“记录已送达其实未发送”的假证据；同时确保取消、重试、并发生成、先写账本后崩溃时可幂等恢复。认真评估 Active 和 Claude P 特殊分支。
- **用户明确主动追问往事**可走现有手动记忆查询/工具读旧事，不受自动 RECALL 一次规则阻断；不要擅自改为所有历史永不可读。

## 5. P0：审核候选不限固定数量，但最终 RECALL 最多四条

- 明确区分三个不同计数：①检索候选 / 进入 Reviewer 的合格候选，②Reviewer 选中的相关记忆，③**最终真实交付给聊天模型的 RECALL 条目**。不能把 Reviewer 选中数当作实际注入数；允许审核 5 条甚至更多，按模型真实窗口分批，不新增候选 Top K/每日次数硬限。
- **最终单轮 RECALL ≤ 4 个用户可感知的记忆条目**，经典 fallback、V1 Active 均一致；ALWAYS 四张固定资料不计入此 4 条。不允许旧经典路径的 5 条上限、没传入 recallLimit 的 V1 Active fit、重试/追加路径绕过最终上限。
- 目前 reviewer/service.ts 会为 social_event 额外添加 social_person 依赖，导致“审核选中 4 → 最终 5”。人物卡是关联依赖，不应脱离事件错认或凭同名猜测。**把事件 + 人物以一个可解释的组合召回条目交付**（保留两个真实来源 ID、版本和正确证据），一个可感知条目算 1；若实现协议难以合并，必须保证 UI 与真实模型输入计数一致且从不虚标 4 实收 5。独立人物卡本身作为单独 RECALL 时正常计数。
- 最终选择应保留评分优先级与人物依赖、真实上下文预算、有效去重；如果只能交付 2/3 条，不补造内容，也不截断为虚假的全文。让诊断标出 reviewer_selected_count / effective_recall_units / actually_injected_count / included_dependencies / deduplicated / skipped_same_epoch / cutoff_excluded，Shadow 显示的是**模拟最终结果**，绝不能把五条候选冒充五条实际注入。
- 整理最终注入的 FrozenMemoryItem、回忆双栏与 renderedReference / deliveredRecallEntries 的来源一致，不能只把前端数字改成 4。

## 6. P1：把审核从「一碰就失败」调整到可用，但不丢事实校验

- **自然语言指代**：src/memory-retrieval/scoring-experiment/query.ts 目前只有约 17 个完全匹配的短语。扩展「那件事后来怎么处理的」「你刚刚提到的那个人」「为什么会这样呀」「那她现在还在那边吗」等，结合有效、同 Epoch、未污染的最近上下文消歧；不把所有“这/那/他”句无条件混入上一话题。
- **候选资格**：区分排序正分与送审资格，适当放行有实际罕见正文词的弱标题命中，让审核模型决定相关与否；对向量距离 ≤0.35 的硬阈值结合模型和虚构标注样本做校准，不得直接拍脑袋改成 0.48 或完全取消证据要求。避免纯寒暄扫库，也避免明确过去/旧约定只因短而无法回忆。保持原有真实 ID/版本/哈希、读策略和分批处理。
- **Reviewer JSON 解析**：允许前后空白、一个完整 Markdown json 围栏等可确定地还原成唯一合法 JSON 的情形；重复但合法的 ID 可稳定去重。**绝不默默接受未知 ID、伪造候选、额外指令、不可证明的混合结构**；未知 ID 应可定位为 invalid_ids，保留该批已确定无害结果/其它完成批次的审计，但不能把无效结果当成合法召回。合法空 selected_ids 是 empty，不是失败。
- **429/限流**：复核外部 Gemini Flash Lite 实际返回的 rate-limit 及 Retry-After；尽可能减少无意义批次并进行受控队列/并发协调。仅在**确定上游未接收或未收费**、符合 Provider 契约时安排有限退避；请求可能已送达而结果未知时维持 uncertain_no_retry，不盲重发付费调用。部分批次失败必须准确记录 completed/failed/uncertain 状态，正常聊天走可观测的经典回退或旧可用结果；不能把 429 包装成成功零条。
- 不新增“最多 30 候选、每轮 10 秒审核、每天 50 次、额外 Embedding 用户授权”等新门槛；模型输入窗口/真实资源边界仍可按实际处理。保留既有 JSON selected_ids 无工具调用与低信任记忆防提示注入边界。

## 7. 回归验证：每条用户反馈都要能被观察

使用**虚构数据、隔离 PostgreSQL / 必要 mock Provider**，禁止把真实聊天正文或记忆内容写进 CI、Git、测试 fixture 或日志。至少覆盖：

1. 普通文字 → Call Turn（真实 source_event）→ 插话 → 挂断 → 下一条普通文字 → 同 Epoch 后续十轮：Shadow、Active 均不再报 trigger_or_frozen_input_mismatch；跨 Epoch 前后同样正常。
2. 含 call_event_prefix + renderedReference + tone + Context budget notice 的旧冻结历史可验证；漏字段/历史兼容；用户真的编辑当前 Trigger、错会话/错伙伴、删除或隐藏实际来源时必须拒绝/局部降级，不能越权。
3. 同 Generation 的 managed_memory 新建/append/编辑以及 social_person/event 改写，Shadow 完成后评分也不出现；下一 Generation 可正常参加，旧版本不可用时局部跳过。
4. 同 Epoch 第一次召回 A → 第二次 A 被禁止自动注入 → 第三次仍禁止，即使发生窗口截断、正文追加、hash/version 变化、HistoryBuilder 只显示一小段；新 Epoch 恢复资格。真正取消/失败/未实际送达不误入账，重试/并发不会重复计数，手动查阅可用。
5. Reviewer 选 6、社交事件 + 人物依赖、经典 fallback、V1 Active、Shadow：**候选审核可以 >4，实际最多 4 个条目，依赖合并后计数/来源准确**；有效的 0 条不被伪造为异常；真实输入上下文不足时正确收缩。
6. 17 短句外的自然追问、稀有正文命中、长记忆后半段、中文语气词、模型 embedding 不可用、JSON 围栏/重复/未知 ID、429 / 失败 / 完成批次与不确定批次恢复。
7. 普通 API / Claude P new-resume-fork 与 compaction、记忆 Epoch 轮换、主动唤醒/共读、附件、语音输入/Call V1、有效历史/来源去重、ALWAYS、已有 UI、授权、CAS 不能回归。
8. 至少给出旧缺陷测试先红后绿、相关 TypeScript/Lint/专项数据库测试、必要联合 CI；若改回忆 UI，按 UI Skill 用真实应用和手机尺寸验收。**不自动为后端修复重新构建 APK**。不要使用测试跳过或 mock 数据冒充已在生产真实 Provider 验收。

验证“无重复”时务必检查**最终 RuntimeSnapshot + 实际模型输入 + Epoch ledger**，不是只看 Reviewer selected_ids 或一张截图。

## 8. 自主合并与生产发布（按风险分级，不折腾猫猫）

1. 开工核对原点、实际生产 SHA 和各在途 PR；从最新可信且完整的通话 + 召回功能线创建独立实现分支；审计改动、提交小而清楚的 commits，PR 指向**最新适合的功能集成线**，不是旧 dev。普通可处理冲突自行解决。
2. 完成上述 P0/P1 和回归后，检查正式发布前后端所需组件、实际运行 SHA、CI 及关联迁移。**用户已明确授权门禁满足后直接合并、部署并发布正式 PWA/必要后端**，不再询问是否部署、不只发布预览 Demo，也不强行切换用户当前的经典 / V1 / Shadow 配置。
3. 若引入 Epoch ledger 或必要 schema 增量迁移，按 docs/development-and-release.md 验证 PG 迁移、最小应用角色权限、兼容旧版与保留新数据的代码回退，做**与真实风险相符的必要目标备份 / 恢复验证**。不要无论任何改动都反复全量备份数据库、附件、Session；先确认磁盘余量与已有可信备份。不要用旧生产数据库覆盖用户发布后新聊天。
4. 如没有数据结构/重要写入语义变化，只跑合理专项与必要 CI，保留可回退旧构建；不顺手改 Android、Worker 身份、Cloudflare、Xray/GOST、防火墙、代理、SSH、其它 VPS 服务。注意 CC 上的共享 Xray 是正在使用的备用出口，**不许因本轮操作误伤**。
5. 尽量等待会话和相关 Worker 安全切换点，完成最小发布；发布后核对后端真实代码 SHA、PWA 静态版本/SW、健康/鉴权、召回诊断对照、Call V1 不回退，以及新建/重复/四条的端到端行为。正式私密内容不出现在发布报告；生产读核对只做必要脱敏聚合，不主动新增真实付费模型压力测试。
6. 发布记录：新增 **reports/recall-v1-epoch-call-fix-20261123/** 下 audit.md、validation.md、release.md（可按风险精简），分别写清旧根因、修复策略、测试与真实运行 SHA、迁移/备份影响、实际发布或明确未发布状态、回退和已知限制；区别已做代码、CI 成功、部署成功、真实手机/模型验证。
7. 结束时给猫猫**简短中文总结**：修好了哪些现象、是否已真正在生产发布、实际 SHA / PR 链接、PWA 验收要点和仅剩哪些问题。普通中间失败、路径、文件、依赖、冲突自行闭环；不要让猫猫重复传话。

## 9. 完成判定

**不是“已提交 PR”“已通过 mock”“已经写了计划”就算完成。** 最终应满足：通话不再连续触发来源误判；同轮新记忆不回召；同 Epoch 一条 RECALL 记忆自动注入一次、换 Epoch 可再次使用；实际 RECALL 单轮最多四条且人物依赖不虚增；有效中文追问能正常送审；报错与真实上游限流可识别；原有 Call/语音/文件/记忆/聊天能力保持。相关测试通过、生产运行 SHA 与发布记录一致。

> 长期记忆的目标是把真正相关的往事在正确时刻想起来，不是把每一次失败都包装成“严格校验通过”。