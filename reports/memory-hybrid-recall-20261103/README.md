# 智能记忆 v2 · 第三阶段：自动混合召回

状态：开发/隔离验收，**未合并、未部署、未修改生产库、未调用真实付费模型或外发真实私人记忆**。只做阶段3；关联、午夜体检、待办及湖泊改版均未开发。

## 基线与PR依赖

基线：PR #11 `1fe8f8c24132b0ec753b4f3ab2c06a779a438bc2`（复审修复CI成功）。本分支 `codex/yanlan-memory-hybrid-recall-v2`，从该快照建立独立worktree，未覆盖其他工作区。

开工时远端dev为 `a383eb9`，完全被基线继承（dev...1fe8f8c = 0/12）。PR #10、#11仍未合并，故本PR暂以 #11 的分支为base，只展示第三阶段差异；没有机械向旧dev合并。等上游获批合并后再按实际关系调整base，保留全部历史。本PR提交SHA与对应CI放在PR描述，不用旧绿灯证明新提交。

依据：[主任务书](../../docs/tasks/yanlan-smart-memory-v2-20261102.md)、[UI任务书](../../docs/tasks/yanlan-smart-memory-v2-ui-20261103.md)、[审计方案](../smart-memory-v2-20261103/README.md)。沿用Yanlan UI Skill的现有paper-fold/choice、开关与纸页布局。

## 实际实现

### 事务与网络

`src/memory-retrieval/hybrid.ts` 分成两个明确步骤，没有新聊天存储或后台工作流：

1. `prepare()`：仅普通聊天、active且伙伴记忆有效时执行，位于Generation/Agent/Conversation数据库锁之前。先检查是否已有active Generation。来源复用TriggerSelector、HistoryBuilder、Epoch过滤和ContextAssembler，只读取最近至多4个有效历史轮次，再取最多4条近期可用消息及本次Trigger；查询最多2000 Unicode字符。不读取附件原文、推理、工具结果或合成事件作为query，不新增LLM查询改写。
2. 复用阶段2独立授权、已验证模型、指纹、SecretStore、SSRF/TLS、日额度和持久并发租约。总预取deadline 800ms（包括来源准备），单次不自动重试。出站前再次核对来源修订、当前Trigger、Epoch和历史/配置元数据；没有同意或向量库不发请求。
3. 普通创建事务内再次校验来源、实际保留消息、配置版本/指纹/授权、候选version/append_epoch/hash。候选行/追加短锁仅用于本地一致性；**不在事务内请求外部Embedding**。不一致只用最新合法关键词，不带着旧向量冻结新正文。编辑重新生成在事务外针对用户明确的新文本预取，事务内验证实际修订；失败/重试不重用错误Trigger。
4. API retry继续复制原冻结快照，幂等重放在既有preHandler返回原结果，均不重新Embedding。SSE恢复不创建Generation。Claude原地retry仍按原规则409，不能借本功能绕过Fork要求。

查询预取的历史源使用原仓储有效版本条件，新增一个可信内部 `recentLimit` 参数只用于源读取；默认完整HistoryBuilder行为不变。提交时用仅包含ID/状态/修订的元数据指纹及源版本重验，不为二次检查重新扫描完整历史正文。

不可消除边界：最后一次数据库检查与真正HTTP出站之间仍有窗口（含受控DNS校验）；已经发送的内容不能撤回。超时立即降级，但不宣称第三方一定没有计费；迟到结果被观察而不再采用/自动重发，持久额度保守记账。

### 候选、预算与冻结

- 保留旧关键词路径；v2 active补充标题、精确ID、人物别名/事件标题匹配，社交证据带真实版本。仅本伙伴未删除的RECALL，正式历史/旧append_epoch不混成当前事实；重要固定资料独立ALWAYS。
- 关键词和就绪向量各至多20候选，复用阶段2精确cosine和`.35`初始阈值，按RRF确定性融合为最多20条后端候选池。分数只用于相关性，不宣称相似=正确。没有可靠来源证据时不编造“用户明确表达”或置信度。
- 复用 `fitDeduplicatedRecall`，先依据**实际有效历史/原生Session的已送达证据**去重，再从池里补位，最终每轮新增RECALL最多4条。预算不够导致历史证据被挤出时，原有有界重算机制会让该候选返回；没有永久seen-ID表。
- RECALL约4000**估算**Token上限，包含现有包装和来源provenance。按候选数分配单条 allowance，Unicode安全截取，优先在可用换行边界结束；短候选可能使预算不满。局部截取重新计算实际内容hash、保存truncated，并在来源元数据标明truncated，不冒充完整正文。
- ALWAYS不占4条，不使用RECALL预算；仍遵守原正式ALWAYS动态更新和模型总物理窗口。最后由原ContextAssembler保持系统/Trigger和工具因果组的硬预算，不能靠本功能放大模型窗口。
- 最终ID、版本、文本、hash、是否截断、实际参考及query/hash沿用Generation私有 `memory_recall` 冻结。后续轮次、Epoch、原生new/resume/fork/compact依据原证据去重；不重新执行历史工具。
- v2 query可能包含近期消息，公开Generation DTO只返回安全计数/状态，不返回query、normalizedQuery、正文、候选池或向量；原私有回忆详情仍只展示本轮实际新增名称。

### 普通API与Claude P

普通API仍重放当前有效历史＋单份正式ALWAYS＋本轮新增RECALL＋当前Trigger。Claude P仍由原planner决定new/resume/fork/重建；本轮不新增工具声明，不因检索配置/排名改变configHash，不读取或修改原生JSONL。

模型输入例（全为虚构）：

```text
第一轮用户：担心以后见不到
旧关键词：无匹配
active：语义候选“害怕重要对象离开”通过version/hash重验
system：原人格 + 正式ALWAYS（7条也允许）
user：真实用户文字 + 原memory_recall低信任参考/版本

第二轮：然后呢？
查询：本轮文字 + 少量有效近期主题；没有LLM改写
已有相同版本在真实上下文 → 本轮新增0条，不重复灌入
API仍看见原冻结历史；Claude正常resume，不额外new

记忆更新为v2 → 下一轮允许注入v2；v1历史快照保留
Epoch移出该来源 → 可重新召回；Claude按既有Epoch机制new
```

普通唤醒、共读及后台维护入口继续原召回方式，本轮不替它们新增付费查询或改变调度。阶段2shadow仍在普通回复完成后作对照，不注入模型；增加与实际冻结RECALL的数量/交集对照字段。active不会再排同轮shadow调用，避免一轮重复付费。

### UI、状态与主要文件

伙伴→记忆→记忆设置：原手风琴新增「自动混合召回」，关闭/影子仍可选；三项独立外发同意不变。显示4条/约4000 Token与独立ALWAYS、模型验证/向量状态、最近自动召回真实原因及新增数量；超时、配置/上下文变化、未授权、缺索引等准确标注关键词降级。保存、CAS恢复、离线与清理边界沿用原实现。

| 文件 | 改动 |
| --- | --- |
| `src/memory-retrieval/hybrid.ts` | 事务外查询预取、来源冻结与两次重验、向量候选授权过滤、本地融合 |
| `src/chat/generation-create.ts`, `src/server/app.ts` | 普通create/编辑的预取接线，原事务/生命周期/唤醒入口不改结构 |
| `src/managed-memory/service.ts` | 可选v2候选池；不传选项时保留旧关键词预算/工具语义 |
| `src/context/recall-dedup.ts` | 可选4项/4000预算、去重后补位、实际部分文本hash和来源标记 |
| `src/repository/generation.ts` | 原有效版本查询的可选最近轮次数量限制，默认历史重建不变 |
| `src/memory-recall/types.ts`, `src/routes/generation.ts` | 安全统计字段及v2 query公开脱敏 |
| `src/memory-retrieval/{service,projection,routes}.ts` | active能力、已有索引/授权、就绪状态与shadow对照；排除重要ALWAYS索引 |
| `ui/diary/resources.js` | 现有纸页设置的模式/预算/真实降级状态 |
| `0038`及ops脚本/迁移校验 | active约束/失效兼容，保留0037原子授权激活 |
| 新专项/原相关回归/浏览器/独立CI | 虚构数据与模拟Provider闭环 |

截图：[390px自动模式与降级状态](screenshots/settings-active-390.png)。这是Chromium移动视口，非真实Android安装验收；本机少量回退字形有限，不宣称全部真机字体已验证。没有改Android签名或构建APK；PWA/Android后续沿用同一资源来源。

## 迁移、权限与安全降级

新增 `0038_memory_hybrid_recall.sql`（journal第39项）：仅把检索配置CHECK拓宽为off/shadow/active，替换原invoker失效函数使active索引排队，并排除ALWAYS/重要资料与失效目标；不新增表/列、转移记忆、重写快照、默认开启任何伙伴或授予新权限。

保留0037“迁移先禁用触发器→权限与激活同事务”的保护。0038不擅自启用触发器或安装扩展。新的派生任务也只由明确同意后的RECALL写入触发，删除/改ALWAYS会失效旧索引并取消旧派生任务，不动正式历史。

推荐降级：用**当前兼容代码**把mode保存off，即恢复原关键词路径，仍认识v2私有DTO/append_epoch/version；保留0037/0038、权限和所有新聊天/记忆。不用旧数据库覆盖新增数据，不drop列/表/历史。若未来要切回更早二进制，需先关闭active、停止新执行器，并保留v2私有query脱敏补丁；不是无条件git回退。生产上线与任何生产角色授权/扩展安装仍须另获批准。

## 验证结果与边界

验证只连接显式指定的本机独立PG16/pgvector虚构库；Embedding与聊天/Worker均mock，未读取生产用户内容或凭据。

| 检查 | 结果 |
| --- | --- |
| TypeScript / Lint / build / build:scripts | 通过 |
| 初次相关完整回归 | 9文件86项通过；新增空结果与真实消息API用例后的最终CI应为87项，以PR当前HEAD结果为准 |
| 最终混合召回DB＋去重专项 | 12＋14通过；其后有限来源读取等最终提交由当前HEAD CI再核对 |
| 浏览器 | 25项通过：真实登录/API/PG、模型切换恢复、独立同意、active保存、预算说明、无向量降级、离线/CAS、360/390/430/1024无溢出 |
| 39项迁移 | 空库/重复、v0.1/0010/0012升级、哨兵保留通过 |
| 最小旧角色升级/并发激活 | 6项通过；原表最小权限、GRANT前写入、事务回滚、并发写入等待提交、重复激活、off/再升级 |
| 实际虚构库备份恢复 | pg_dump→另库pg_restore→记忆指纹一致→off旧CAS写入→再升级保留新version，通过 |
| 真实Provider/真实Claude订阅/手机/PWA正式入口 | 未执行，不把mock通过当真实语义相关性或手机验收通过 |

专项覆盖：语义-only、关键词ID/别名、无相关结果0条、其他伙伴相同向量不混入、429/800ms超时、独立同意/撤回、缺向量/缺索引、预取后修改/出站前编辑、无会话锁网络、5轮普通API和Claude生命周期、7条ALWAYS、不重复注入、版本更新、Epoch移出后重回、API重试冻结/幂等零追加查询、编辑重新生成、Claude原地重试拒绝及合法Fork隔离。既有回归覆盖工具因果、大结果、HTML连续修改、SSE/非流式兼容、取消/中断历史、Claude压缩边界和固定资料/版本保护。

调试期间发现并修正了元数据查询列名、旧ALWAYS排队干扰fixture和测试误用Claude原地retry；没有放开Session边界或删断言制造绿灯。最终CI必须匹配本PR提交，不能拿PR #11旧绿灯代替；CI链接/最终SHA记录在PR描述。

### 已知限制

- 只支持阶段2已验证的OpenAI-compatible Embedding协议；模型实际质量、阈值和费用需用户后续单独授权验收。
- 向量只索引普通RECALL；人物/事件保留关键词/别名/ID检索，社交向量及来源可信度新字段留后续评审，不编造旧记录来源。
- `.35`为阶段2沿用的初始距离阈值，不是实测准确率承诺；RRF保守融合，不主动建立关联、替换观点或删除历史。
- 长正文按实际送达Unicode片段范围去重：同版本且相同片段仍在有效上下文时不再注入，后续轮次可以继续未送达部分。新版本、Epoch移出、压缩或真实预算裁剪使证据失效后仍可重回；不是永久seen-ID。细节与新增验收见[复审补充](review-followup.md)。
- 硬模型窗口优先；即便RECALL独立预算有余量，真正输入太大仍会按原因果规则裁剪/明确失败。800ms截止后可能已发生外发/计费，绝不自动重试或再次生成。
- 本轮没有引入旧体系尚不存在的superseded/archived状态；不能擅自把旧观点标记无效，阶段4才能做有审计的兼容扩展。

## 复审与后续人工验收

本轮不部署验收入口，也不授权测试真实私人记忆外发。先看独立PR及其当前HEAD专项CI。

获准在隔离环境使用模拟Embedding/模型后：
1. 功能模型选择并显式校验虚构Embedding；伙伴记忆设active，分别确认index与query。
2. 分批建立几条虚构RECALL（含“害怕重要对象离开”）与7条ALWAYS；提问“担心以后见不到”，回忆只显示该轮新增名称。
3. 连续5轮，原版本在有效上下文中不重复新增；修改记忆后新版本可出现，旧Generation仍读原快照。
4. 在原Epoch规则移出来源后再次提问，允许重回；Claude正常resume，合法Fork保持不同Session，Epoch变化才按旧规则new。
5. 关闭query或让模拟接口429/超时，聊天仍走关键词；观察设置页真实降级原因，不触发额外模型重试。
6. 编辑最后一条API消息并重新生成，检查新query与新快照；retry复用原快照；刷新/重连不再次Embedding。
7. 关闭模式后恢复原关键词行为，原记忆/历史、Skill、附件、唤醒及共读保持可用。真实模型/手机和生产发布等待下一次明确授权。
